import type { Db, Q } from '../db/index.ts';
import { sha256 } from '../lib/crypto.ts';
import { addMonths, clock, conflict, denied, isPeriod, missing, periodRange, zaDate } from '../lib/util.ts';
import { audit, type Actor } from './audit.ts';
import { balances } from './ledger.ts';

export interface Movement { opening: number; deposits: number; interest: number; disbursed: number; returned: number; charges: number; refunds: number; closing: number }
export interface Figures {
  kind: 'MONTHLY' | 'ANNUAL'; period: string; from: string; to: string; funder: string;
  summary: Movement;
  closingMadeUpOf: { available: number; clearing: number; vouchers: number };
  byFunder: (Movement & { funder: string; available: number; clearing: number; vouchers: number })[];
  byCategory: { category: string; count: number; amount: number; returnedCount: number; returnedAmount: number }[];
  byMonth: (Movement & { month: string })[];
  bank: { statementBalance: number; ledgerBalance: number; difference: number; unmatchedLedger: UnmatchedItem[]; unmatchedBank: UnmatchedItem[] };
  checks: { name: string; ok: boolean; detail: string }[];
}
interface UnmatchedItem { date: string; reference: string; description: string; amount: number }

const COL: Record<string, keyof Movement> = {
  DEPOSIT: 'deposits', INTEREST: 'interest', SETTLEMENT: 'disbursed', RETURN: 'returned', REVERSAL: 'returned', CHARGES: 'charges', REFUND: 'refunds',
};
const blank = (): Movement => ({ opening: 0, deposits: 0, interest: 0, disbursed: 0, returned: 0, charges: 0, refunds: 0, closing: 0 });
const close = (m: Movement) => { m.closing = m.opening + m.deposits + m.interest - m.disbursed + m.returned - m.charges - m.refunds; return m; };

/** Pure function of the ledger, the payment history and the bank statement. Run it twice, get the same answer. */
export async function computeFigures(q: Q, kind: 'MONTHLY' | 'ANNUAL', period: string, funder = 'ALL'): Promise<Figures> {
  const { from, to } = periodRange(period), f = funder === 'ALL' ? null : funder;
  const moves = await q.all(
    `select e.funder, j.kind, to_char(j.effective_date, 'YYYY-MM') as month, sum(e.amount)::bigint as amount from ledger_entries e join journals j on j.id = e.journal_id
     where e.account = 'TRUST_BANK' and j.effective_date between $1 and $2 and ($3::text is null or e.funder = $3) group by 1, 2, 3 order by 1, 2, 3`, [from, to, f]);
  const opening = await balances(q, addDay(from, -1)), closing = await balances(q, to);
  const codes = (await q.all('select code from funders order by code')).map((x) => x.code as string).filter((c) => (!f || c === f) && (opening[c] || closing[c]));
  const zero = { trust: 0, available: 0, clearing: 0, vouchers: 0 };
  const apply = (m: Movement, rows: any[]) => {
    for (const r of rows) m[COL[r.kind]] += ['SETTLEMENT', 'CHARGES', 'REFUND'].includes(r.kind) ? -r.amount : r.amount;
    return close(m);
  };
  const byFunder = codes.map((c) => ({
    funder: c, ...apply({ ...blank(), opening: (opening[c] ?? zero).trust }, moves.filter((m) => m.funder === c)),
    available: (closing[c] ?? zero).available, clearing: (closing[c] ?? zero).clearing, vouchers: (closing[c] ?? zero).vouchers,
  }));
  const add = (k: 'opening' | 'available' | 'clearing' | 'vouchers') => byFunder.reduce((n, x) => n + x[k], 0);
  const summary = apply({ ...blank(), opening: add('opening') }, moves);
  const byMonth: Figures['byMonth'] = [];
  if (kind === 'ANNUAL') {
    let open = summary.opening;
    for (let i = 0, m = `${period}-01`; i < 12; i++, m = addMonths(m, 1)) {
      const row = apply({ ...blank(), opening: open }, moves.filter((x) => x.month === m));
      byMonth.push({ month: m, ...row });
      open = row.closing;
    }
  }
  const byCategory = await q.all(
    `select p.category, count(*) filter (where e.to_status = 'PAID') as count, coalesce(sum(p.amount) filter (where e.to_status = 'PAID'), 0)::bigint as amount,
       count(*) filter (where e.to_status <> 'PAID') as "returnedCount", coalesce(sum(p.amount) filter (where e.to_status <> 'PAID'), 0)::bigint as "returnedAmount"
     from payment_events e join payments p on p.id = e.payment_id
     where (e.to_status = 'PAID' or (e.from_status = 'PAID' and e.to_status in ('FAILED','REVERSED'))) and e.at >= $1::date and e.at < $2::date + 1 and ($3::text is null or p.funder = $3)
     group by 1 order by 1`, [from, to, f]) as Figures['byCategory'];

  // Bank side. The statement covers the whole trust account, so it is compared across all funders.
  const ledgerBalance = Object.values(closing).reduce((n, b) => n + b.trust, 0);
  const statementBalance = (await q.one('select coalesce(sum(amount), 0)::bigint as b from bank_statement_lines where line_date <= $1', [to])).b as number;
  const ledgerSide = `select j.effective_date as date, j.bank_ref as reference, min(j.description) as description, sum(e.amount)::bigint as amount from journals j join ledger_entries e on e.journal_id = j.id and e.account = 'TRUST_BANK'
      where j.bank_ref is not null and j.effective_date <= $1 group by 1, 2`;
  const unmatchedLedger = await q.all(`select l.* from (${ledgerSide}) l where not exists (select 1 from bank_statement_lines b where b.reference = l.reference and b.amount = l.amount and b.line_date <= $1) order by 1, 2 limit 200`, [to]) as UnmatchedItem[];
  const unmatchedBank = await q.all(`select b.line_date as date, b.reference, b.description, b.amount from bank_statement_lines b where b.line_date <= $1 and not exists (select 1 from (${ledgerSide}) l where l.reference = b.reference and l.amount = b.amount) order by 1, 2 limit 200`, [to]) as UnmatchedItem[];

  const liabilities = add('available') + add('clearing') + add('vouchers');
  const closingTrust = byFunder.reduce((n, x) => n + (closing[x.funder] ?? zero).trust, 0);
  const paidOut = byCategory.reduce((n, c) => n + c.amount, 0);
  const check = (name: string, ok: boolean, detail: string) => ({ name, ok, detail });
  return {
    kind, period, from, to, funder, summary,
    closingMadeUpOf: { available: add('available'), clearing: add('clearing'), vouchers: add('vouchers') },
    byFunder, byCategory, byMonth,
    bank: { statementBalance, ledgerBalance, difference: statementBalance - ledgerBalance, unmatchedLedger, unmatchedBank },
    checks: [
      check('Opening balance plus movements equals closing balance', summary.closing === closingTrust, 'Trust account ledger'),
      check('Trust account equals University funds plus payments in clearing plus uncollected vouchers', closingTrust === liabilities, 'Safeguarding: no other money is in the account'),
      check('Payments marked paid equal ledger settlements', paidOut === summary.disbursed, 'Payment register against ledger'),
      check('Bank statement agrees with ledger', statementBalance === ledgerBalance && !unmatchedBank.length && !unmatchedLedger.length, `${unmatchedLedger.length + unmatchedBank.length} unmatched items`),
    ],
  };
}
const addDay = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);

/** Fingerprint of the underlying ledger rows, so a reviewer can prove the source has not moved since. */
export async function entriesHash(q: Q, from: string, to: string, funder = 'ALL') {
  const r = await q.one(
    `select string_agg(e.id || '|' || e.journal_id || '|' || e.account || '|' || e.funder || '|' || coalesce(e.payment_id, 0) || '|' || e.amount, chr(10) order by e.id) as body
     from ledger_entries e join journals j on j.id = e.journal_id where j.effective_date between $1 and $2 and ($3 = 'ALL' or e.funder = $3)`, [from, to, funder]);
  return sha256(r.body ?? '');
}

export async function prepareRecon(db: Db, actor: Actor, kind: 'MONTHLY' | 'ANNUAL', period: string) {
  if (kind === 'MONTHLY' ? !isPeriod(period) : !/^\d{4}$/.test(period)) throw conflict('Invalid period');
  return db.tx(async (q) => {
    const old = await q.first('select id, status from reconciliations where kind = $1 and period = $2 and funder = $3 for update', [kind, period, 'ALL']);
    if (old?.status === 'SIGNED_OFF') throw conflict('This reconciliation is signed off');
    const figures = await computeFigures(q, kind, period), body = JSON.stringify(figures);
    const { id } = await q.one<{ id: string }>(
      `insert into reconciliations (kind, period, figures, figures_hash, entries_hash, status, prepared_by, prepared_by_user, prepared_at) values ($1,$2,$3::jsonb,$4,$5,'PREPARED',$6,$7,$8)
       on conflict (kind, period, funder) do update set figures = excluded.figures, figures_hash = excluded.figures_hash, entries_hash = excluded.entries_hash,
         prepared_by = excluded.prepared_by, prepared_by_user = excluded.prepared_by_user, prepared_at = excluded.prepared_at returning id`,
      [kind, period, body, sha256(body), await entriesHash(q, figures.from, figures.to), actor.name, actor.id, clock.now()]);
    await audit(q, actor, 'recon.prepared', 'reconciliation', id, { kind, period, closing: figures.summary.closing, checksPassed: figures.checks.every((c) => c.ok) });
    return id;
  });
}

/** Recompute from source and compare with what was stored. */
export async function reperform(q: Q, id: string) {
  const r = await q.first('select * from reconciliations where id = $1', [id]);
  if (!r) throw missing('Reconciliation');
  const now = await computeFigures(q, r.kind, r.period, r.funder);
  const figuresHash = sha256(JSON.stringify(now)), eHash = await entriesHash(q, now.from, now.to, r.funder);
  return { recon: r, figures: now, reproducible: figuresHash === r.figures_hash && eHash === r.entries_hash, figuresHash, entriesHash: eHash };
}

export async function signOff(db: Db, actor: Actor, id: string, note: string) {
  return db.tx(async (q) => {
    const r = await q.first('select * from reconciliations where id = $1 for update', [id]);
    if (!r) throw missing('Reconciliation');
    if (r.status !== 'PREPARED') throw conflict('Already signed off');
    if (r.prepared_by_user && r.prepared_by_user === actor.id) throw denied('You prepared this reconciliation, so someone else must review it', 'SEGREGATION');
    if (zaDate() <= periodRange(r.period).to) throw conflict('The period has not ended yet');
    // Block new postings into the month first, then prove the figures still hold.
    if (r.kind === 'MONTHLY') {
      await q.query('lock table journals in share row exclusive mode');
      const gap = await q.first(`select to_char(min(effective_date), 'YYYY-MM') as first from journals where to_char(effective_date, 'YYYY-MM') < $1 and to_char(effective_date, 'YYYY-MM') not in (select period from period_closes)`, [r.period]);
      if (gap?.first) throw conflict(`Sign off ${gap.first} first`);
    }
    const again = await reperform(q, id);
    if (!again.reproducible) throw conflict('Figures changed since preparation. Prepare the reconciliation again.', 'STALE');
    const failed = again.figures.checks.filter((c) => !c.ok);
    if (failed.length && note.trim().length < 10) throw conflict(`${failed.length} check(s) failed: ${failed.map((c) => c.name).join('; ')}. Add a note explaining the difference.`, 'CHECKS_FAILED');
    await q.query(`update reconciliations set status = 'SIGNED_OFF', reviewed_by = $2, reviewed_at = $3, review_note = $4 where id = $1`, [id, actor.name, clock.now(), note || null]);
    if (r.kind === 'MONTHLY') await q.query('insert into period_closes (period, closed_at, closed_by) values ($1,$2,$3) on conflict do nothing', [r.period, clock.now(), actor.name]);
    await audit(q, actor, 'recon.signed_off', 'reconciliation', id, { kind: r.kind, period: r.period, figuresHash: r.figures_hash, note });
    return r as { kind: string; period: string };
  });
}
