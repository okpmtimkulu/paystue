import type { Q } from '../db/index.ts';
import { clock, zaDate } from '../lib/util.ts';

export type Account = 'TRUST_BANK' | 'UNIVERSITY_FUNDS' | 'IN_CLEARING' | 'VOUCHERS_ISSUED';
export interface Entry { account: Account; funder: string; payment_id?: number | null; amount: number }
export interface Journal {
  kind: 'DEPOSIT' | 'INTEREST' | 'RELEASE' | 'SETTLEMENT' | 'REJECTION' | 'RETURN' | 'REVERSAL' | 'VOUCHER_EXPIRY' | 'CHARGES' | 'REFUND';
  description: string; bankRef?: string | null; refType?: string; refId?: string | number; by: string; date?: string;
}

/** Post one balanced journal. Debits positive, credits negative; the database rejects anything unbalanced per funder. */
export async function post(q: Q, j: Journal, entries: Entry[]): Promise<number> {
  const { id } = await q.one<{ id: number }>(
    `insert into journals (effective_date, posted_at, kind, description, bank_ref, ref_type, ref_id, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
    [j.date ?? zaDate(), clock.now(), j.kind, j.description, j.bankRef ?? null, j.refType ?? null, j.refId === undefined ? null : String(j.refId), j.by]);
  await q.query(
    `insert into ledger_entries (journal_id, account, funder, payment_id, amount)
     select $1, e.account, e.funder, e.payment_id, e.amount
     from jsonb_to_recordset($2::jsonb) as e(account text, funder text, payment_id bigint, amount bigint)`,
    [id, JSON.stringify(entries)]);
  return id;
}

/** Move the same amount from one account to another for a set of payments. */
export const move = (rows: { id: number; funder: string; amount: number }[], debit: Account, credit: Account): Entry[] =>
  rows.flatMap((p) => [
    { account: debit, funder: p.funder, payment_id: p.id, amount: p.amount },
    { account: credit, funder: p.funder, payment_id: p.id, amount: -p.amount },
  ]);

export interface Balances { trust: number; available: number; clearing: number; vouchers: number }
/** Balances per funder in their natural sign. trust = available + clearing + vouchers, always. */
export async function balances(q: Q, asOf?: string): Promise<Record<string, Balances>> {
  const rows = await q.all(
    `select e.funder, e.account, sum(e.amount)::bigint as total from ledger_entries e join journals j on j.id = e.journal_id
     where $1::date is null or j.effective_date <= $1::date group by 1, 2 order by 1, 2`, [asOf ?? null]);
  const out: Record<string, Balances> = {};
  for (const r of rows) {
    const b = (out[r.funder] ??= { trust: 0, available: 0, clearing: 0, vouchers: 0 });
    if (r.account === 'TRUST_BANK') b.trust = r.total;
    if (r.account === 'UNIVERSITY_FUNDS') b.available = 0 - r.total;
    if (r.account === 'IN_CLEARING') b.clearing = 0 - r.total;
    if (r.account === 'VOUCHERS_ISSUED') b.vouchers = 0 - r.total;
  }
  return out;
}

/** Lock a funder pool and return what may be spent on `payDate` under the lead-time rule. */
export async function spendable(q: Q, funder: string, payDate: string, leadDays: number): Promise<{ available: number; tooRecent: number }> {
  await q.query('select 1 from funders where code = $1 for update', [funder]);
  const { available } = await q.one<{ available: number }>(
    `select coalesce(-sum(amount), 0)::bigint as available from ledger_entries where funder = $1 and account = 'UNIVERSITY_FUNDS'`, [funder]);
  const { recent } = await q.one<{ recent: number }>(
    `select coalesce(sum(amount), 0)::bigint as recent from deposits where funder = $1 and status = 'CONFIRMED' and kind = 'DEPOSIT' and value_date > ($2::date - $3::int)`,
    [funder, payDate, leadDays]);
  return { available, tooRecent: Math.min(recent, available) };
}
