import type { Db, Q } from '../db/index.ts';
import type { Rail, RailResult } from '../adapters/rail.ts';
import { simulatedStatementLine } from '../adapters/rail.ts';
import { config } from '../config.ts';
import { sha256, safeEqual } from '../lib/crypto.ts';
import { bad, clock, conflict, denied, missing, rand, zaDate } from '../lib/util.ts';
import { audit, SYSTEM, type Actor } from './audit.ts';
import { metric } from './batches.ts';
import { move, post, spendable } from './ledger.ts';
import { notify } from './notify.ts';

type Pay = { id: number; batch_id: string; batch_no: string; status: string; funder: string; amount: number; rail_ref: string; category: string; period: string; payee_id: string; student_id: string; released_at: Date; instruction_ref: string };
const label = (c: string) => c.toLowerCase();

/** Apply bank results. Replaying the same result is harmless: only legal next states are touched. */
export async function applyResults(db: Db, results: RailResult[]) {
  const byRef = new Map(results.map((r) => [r.railRef, r]));
  const refs = [...byRef.keys()];
  if (!refs.length) return 0;
  let applied = 0;
  const batches = await db.all(`select distinct batch_id from payments where rail_ref = any($1::text[])`, [refs]);
  for (const { batch_id } of batches) await db.tx(async (q) => {
    const started = Date.now();
    await q.query('select 1 from batches where id = $1 for update', [batch_id]);
    const rows = await q.all<Pay>(`select p.*, b.batch_no from payments p join batches b on b.id = p.batch_id where p.batch_id = $1 and p.rail_ref = any($2::text[]) order by p.id`, [batch_id, refs]);
    const paid = rows.filter((p) => p.status === 'SUBMITTED' && byRef.get(p.rail_ref)!.outcome === 'PAID');
    const rejected = rows.filter((p) => p.status === 'SUBMITTED' && byRef.get(p.rail_ref)!.outcome === 'REJECTED');
    const early = rows.filter((p) => p.status === 'SUBMITTED' && byRef.get(p.rail_ref)!.outcome === 'RETURNED');
    const returned = rows.filter((p) => p.status === 'PAID' && byRef.get(p.rail_ref)!.outcome === 'RETURNED');
    const set = async (ps: Pay[], status: string) => {
      if (!ps.length) return;
      await q.query(
        `update payments p set status = $2, status_reason = r.reason, status_by = 'Bank', status_at = r.at, fail_cause = r.cause, settled_at = case when $2 = 'PAID' then r.at else p.settled_at end
         from jsonb_to_recordset($1::jsonb) as r(id bigint, reason text, cause text, at timestamptz) where p.id = r.id`,
        [JSON.stringify(ps.map((p) => { const r = byRef.get(p.rail_ref)!; return { id: p.id, reason: r.outcome === 'PAID' ? 'Settled to beneficiary bank' : `${r.code} ${r.reason}`, cause: r.outcome === 'PAID' ? null : r.cause ?? 'BANK', at: r.at }; })), status]);
      applied += ps.length;
    };
    if (paid.length) {
      await set(paid, 'PAID');
      for (const [bankRef, ps] of groupBy(paid, (p) => byRef.get(p.rail_ref)!.bankRef)) {
        await post(q, { kind: 'SETTLEMENT', description: `Settled ${ps[0].batch_no}, ${ps.length} payments`, bankRef, refType: 'batch', refId: batch_id, by: SYSTEM.name }, move(ps, 'IN_CLEARING', 'TRUST_BANK'));
      }
      await tellPaid(q, paid);
      await metric(q, batch_id, 'Settlement', paid.length, paid.reduce((n, p) => n + p.amount, 0), started);
    }
    for (const [ps, status] of [[rejected, 'REJECTED'], [early, 'FAILED']] as const) if (ps.length) {
      await set(ps as Pay[], status);
      await post(q, { kind: 'REJECTION', description: `Not paid ${ps[0].batch_no}, ${ps.length} payments`, refType: 'batch', refId: batch_id, by: SYSTEM.name }, move(ps as Pay[], 'IN_CLEARING', 'UNIVERSITY_FUNDS'));
      await tellFailed(q, ps as Pay[], byRef);
    }
    if (returned.length) {
      await set(returned, 'FAILED');
      for (const p of returned) await post(q, { kind: 'RETURN', description: `Returned ${p.rail_ref}`, bankRef: byRef.get(p.rail_ref)!.bankRef, refType: 'payment', refId: p.id, by: SYSTEM.name }, move([p], 'TRUST_BANK', 'UNIVERSITY_FUNDS'));
      await tellFailed(q, returned, byRef);
    }
    const done = await completeIfDone(q, batch_id);
    if (paid.length + rejected.length + early.length + returned.length) await audit(q, SYSTEM, 'bank.results', 'batch', batch_id, { batchNo: rows[0].batch_no, paid: paid.length, rejected: rejected.length, returned: returned.length + early.length, completed: done });
  });
  return applied;
}

/** Vouchers can stay uncollected for weeks, so they do not keep a batch open. */
async function completeIfDone(q: Q, batchId: string) {
  const r = await q.query(
    `update batches set status = 'COMPLETED', completed_at = $2 where id = $1 and status = 'SUBMITTED' and rail_submitted_at is not null
       and not exists (select 1 from payments where batch_id = $1 and status = 'SUBMITTED' and method = 'EFT') returning id`, [batchId, clock.now()]);
  return r.rows.length > 0;
}
export async function completeVoucherOnlyBatches(db: Db) {
  for (const b of await db.all(`select id from batches where status = 'SUBMITTED'`)) await db.tx((q) => completeIfDone(q, b.id));
}

function groupBy<T>(xs: T[], key: (x: T) => string) {
  const m = new Map<string, T[]>();
  for (const x of xs) { const k = key(x); const g = m.get(k); if (g) g.push(x); else m.set(k, [x]); }
  return m;
}

async function tellPaid(q: Q, ps: Pay[]) {
  // Students get one message per payment; a provider gets one remittance message per batch.
  await q.query(
    `insert into notifications (beneficiary_id, channel, recipient, template, body, payment_id, chargeable, created_at)
     select y.id, 'SMS', y.cell, case y.kind when 'STUDENT' then 'PAID' else 'REMITTANCE' end,
       case y.kind when 'STUDENT' then 'PayStue: your ' || lower(min(p.category)) || ' allowance of R ' || to_char(sum(p.amount) / 100.0, 'FM999999999990.00') || ' for ' || min(p.period) || ' was paid. Ref ' || min(p.rail_ref) || '. No fee was charged to you.'
         else 'PayStue: R ' || to_char(sum(p.amount) / 100.0, 'FM999999999990.00') || ' was paid for ' || count(*) || ' students, ' || min(p.period) || '. Sign in for your remittance advice.' end,
       case y.kind when 'STUDENT' then min(p.id) end, true, $2
     from payments p join beneficiaries y on y.id = p.payee_id where p.id = any($1::bigint[]) and y.cell is not null and y.kind <> 'INSTITUTION'
     group by y.id, y.cell, y.kind, case y.kind when 'STUDENT' then p.id end`, [ps.map((p) => p.id), clock.now()]);
}
async function tellFailed(q: Q, ps: Pay[], by: Map<string, RailResult>) {
  const cells = new Map((await q.all('select id, cell from beneficiaries where id = any($1::uuid[])', [ps.map((p) => p.payee_id)])).map((b) => [b.id, b.cell]));
  for (const p of ps) await notify(q, {
    beneficiaryId: p.payee_id, to: cells.get(p.payee_id), template: 'NOT_PAID', paymentId: p.id, chargeable: true,
    body: `PayStue: the ${label(p.category)} payment of ${rand(p.amount)} for ${p.period} did not go through. ${by.get(p.rail_ref)?.reason ?? 'It was returned'}. The money is safe. Please check your bank details.`,
  });
}

/** Recall on the University's instruction, before or after settlement. */
export async function requestRecall(db: Db, rail: Rail, actor: Actor, paymentId: number, reason: string) {
  if (reason.trim().length < 10) throw bad('Give a reason of at least 10 characters');
  const p = await db.first('select rail_ref, method, status, recall_requested_at from payments where id = $1', [paymentId]);
  if (!p) throw missing('Payment');
  if (!['SUBMITTED', 'PAID'].includes(p.status)) throw conflict(`A ${p.status.toLowerCase()} payment cannot be recalled`);
  if (p.method !== 'EFT' && p.status === 'PAID') throw conflict('The voucher was already collected');
  if (p.recall_requested_at) throw conflict('A recall is already in progress');
  await db.tx(async (q) => {
    await q.query('update payments set recall_reason = $2, recall_by = $3, recall_requested_at = $4 where id = $1', [paymentId, reason.trim(), actor.name, clock.now()]);
    await audit(q, actor, 'payment.recall_requested', 'payment', paymentId, { reason, status: p.status });
  });
  const answer = p.method === 'EFT' ? await rail.recall(p.rail_ref) : 'ACCEPTED';
  if (answer === 'ACCEPTED') await completeRecall(db, SYSTEM, paymentId, true, `REV-${p.rail_ref}`);
  return answer;
}

export async function completeRecall(db: Db, actor: Actor, paymentId: number, accepted: boolean, bankRef: string) {
  await db.tx(async (q) => {
    const p = await q.first(`select p.*, b.batch_no, y.cell from payments p join batches b on b.id = p.batch_id join beneficiaries y on y.id = p.payee_id where p.id = $1 for update of p`, [paymentId]);
    if (!p?.recall_requested_at) throw conflict('No recall is in progress for this payment');
    if (!accepted) {
      await q.query('update payments set recall_requested_at = null where id = $1', [paymentId]);
    } else {
      const wasPaid = p.status === 'PAID';
      if (!wasPaid && p.status !== 'SUBMITTED') throw conflict('The payment can no longer be reversed');
      await q.query(`update payments set status = 'REVERSED', status_reason = $2, status_by = $3, status_at = $4, fail_cause = 'UNIVERSITY', recall_requested_at = null where id = $1`,
        [paymentId, `${wasPaid ? 'Reversed after settlement' : 'Stopped before settlement'}: ${p.recall_reason}`, p.recall_by, clock.now()]);
      const from = p.method === 'EFT' ? 'IN_CLEARING' : 'VOUCHERS_ISSUED';
      await post(q, { kind: 'REVERSAL', description: `Reversal ${p.rail_ref}`, bankRef: wasPaid ? bankRef : null, refType: 'payment', refId: paymentId, by: actor.name }, move([p as Pay], wasPaid ? 'TRUST_BANK' : from, 'UNIVERSITY_FUNDS'));
      if (wasPaid && config.rail === 'simulator') await simulatedStatementLine(q, { reference: bankRef, description: 'Recall credit', amount: p.amount });
      await notify(q, { beneficiaryId: p.payee_id, to: p.cell, template: 'REVERSED', paymentId, body: `PayStue: the ${label(p.category)} payment of ${rand(p.amount)} for ${p.period} was reversed by the University. Contact Student Finance for details.` });
      await completeIfDone(q, p.batch_id);
    }
    await audit(q, actor, accepted ? 'payment.reversed' : 'payment.recall_declined', 'payment', paymentId, { railRef: p.rail_ref, amount: p.amount });
  });
}

export async function redeemVoucher(db: Db, i: { voucherNo: string; pin: string; outlet: string }) {
  const no = i.voucherNo.replace(/\s/g, '');
  const result = await db.tx(async (q) => {
    const v = await q.first(`select v.*, p.amount, p.funder, p.status, p.rail_ref, p.batch_id, p.id, p.category, p.period from vouchers v join payments p on p.id = v.payment_id where v.voucher_no = $1 for update of v, p`, [no]);
    if (!v) return { error: 'Voucher not recognised' };
    if (v.attempts >= 5) return { error: 'Voucher locked after too many wrong PINs. Contact the service desk.' };
    if (!safeEqual(v.pin_hash, sha256(`${v.payment_id}:${i.pin}`))) {
      await q.query('update vouchers set attempts = attempts + 1 where payment_id = $1', [v.payment_id]); // must commit, so no throw here
      return { error: 'Wrong PIN' };
    }
    if (v.status !== 'SUBMITTED') return { error: v.redeemed_at ? 'Voucher already collected' : 'Voucher is no longer valid' };
    const now = clock.now();
    if (v.expires_at <= now) return { error: 'Voucher expired' };
    const bankRef = `VCH-${v.rail_ref}`;
    await q.query('update vouchers set redeemed_at = $2, outlet = $3 where payment_id = $1', [v.payment_id, now, i.outlet]);
    await q.query(`update payments set status = 'PAID', status_reason = $2, status_by = 'Cash partner', status_at = $3, settled_at = $3 where id = $1`, [v.payment_id, `Collected at ${i.outlet}`, now]);
    await post(q, { kind: 'SETTLEMENT', description: `Voucher collected ${v.rail_ref}`, bankRef, refType: 'payment', refId: v.payment_id, by: SYSTEM.name }, move([v as any], 'VOUCHERS_ISSUED', 'TRUST_BANK'));
    if (config.rail === 'simulator') await simulatedStatementLine(q, { reference: bankRef, description: 'Cash voucher settlement', amount: -v.amount });
    await audit(q, SYSTEM, 'voucher.collected', 'payment', v.payment_id, { outlet: i.outlet, amount: v.amount });
    return { amount: v.amount as number, reference: v.rail_ref as string };
  });
  if ('error' in result) throw denied(result.error!, 'VOUCHER');
  return result;
}

export async function expireVouchers(db: Db) {
  const rows = await db.all(`select p.id from vouchers v join payments p on p.id = v.payment_id where p.status = 'SUBMITTED' and v.expires_at <= $1`, [clock.now()]);
  if (!rows.length) return;
  await db.tx(async (q) => {
    const ps = await q.all(`select p.*, b.batch_no from payments p join batches b on b.id = p.batch_id where p.id = any($1::bigint[]) and p.status = 'SUBMITTED' for update of p`, [rows.map((r) => r.id)]);
    if (!ps.length) return;
    await q.query(`update payments set status = 'FAILED', status_reason = 'Cash voucher expired before collection', status_by = 'PayStue engine', status_at = $2, fail_cause = 'BENEFICIARY' where id = any($1::bigint[])`, [ps.map((p) => p.id), clock.now()]);
    await post(q, { kind: 'VOUCHER_EXPIRY', description: `${ps.length} vouchers expired`, refType: 'voucher', by: SYSTEM.name }, move(ps as any, 'VOUCHERS_ISSUED', 'UNIVERSITY_FUNDS'));
    await audit(q, SYSTEM, 'voucher.expired', null, null, { payments: ps.map((p) => p.instruction_ref) });
  });
}

/* ---------- money in and money back ---------- */
export async function adviseDeposit(db: Db, actor: Actor, d: { funder: string; amount: number; valueDate: string; bankReference: string; kind?: 'DEPOSIT' | 'INTEREST' }) {
  return db.tx(async (q) => {
    if (!(await q.first('select 1 from funders where code = $1', [d.funder]))) throw missing(`Funder ${d.funder}`);
    if (await q.first('select 1 from deposits where bank_reference = $1', [d.bankReference])) throw conflict(`Reference ${d.bankReference} was already used`);
    const { id } = await q.one<{ id: string }>(`insert into deposits (funder, amount, kind, value_date, bank_reference, status, advised_by, advised_at) values ($1,$2,$3,$4,$5,'ADVISED',$6,$7) returning id`,
      [d.funder, d.amount, d.kind ?? 'DEPOSIT', d.valueDate, d.bankReference, actor.name, clock.now()]);
    await audit(q, actor, 'deposit.advised', 'deposit', id, d);
    return id;
  });
}

/** Money counts only once the bank statement shows it: same reference, same amount. */
export async function matchDeposits(db: Db) {
  if (config.rail === 'simulator') {
    for (const d of await db.all(`select * from deposits where status = 'ADVISED' and value_date <= $1`, [zaDate()])) {
      await simulatedStatementLine(db, { date: d.value_date, reference: d.bank_reference, description: d.kind === 'INTEREST' ? 'Interest on trust balance' : `University deposit ${d.funder}`, amount: d.amount });
    }
  }
  const rows = await db.all(`select d.id, l.line_date from deposits d join bank_statement_lines l on l.reference = d.bank_reference and l.amount = d.amount where d.status = 'ADVISED'`);
  for (const r of rows) await db.tx(async (q) => {
    const d = await q.first(`update deposits set status = 'CONFIRMED', value_date = $2, confirmed_by = 'Bank statement match', confirmed_at = $3 where id = $1 and status = 'ADVISED' returning *`, [r.id, r.line_date, clock.now()]);
    if (!d) return;
    await post(q, { kind: d.kind, description: d.kind === 'INTEREST' ? 'Interest credited to the University' : `Deposit ${d.bank_reference}`, bankRef: d.bank_reference, refType: 'deposit', refId: d.id, by: SYSTEM.name, date: r.line_date },
      [{ account: 'TRUST_BANK', funder: d.funder, amount: d.amount }, { account: 'UNIVERSITY_FUNDS', funder: d.funder, amount: -d.amount }]);
    await audit(q, SYSTEM, 'deposit.confirmed', 'deposit', d.id, { reference: d.bank_reference, amount: d.amount });
  });
  return rows.length;
}

export async function requestRefund(db: Db, actor: Actor, r: { funder: string; amount?: number; paymentIds?: number[]; reason: string }) {
  if (r.reason.trim().length < 10) throw bad('Give a reason of at least 10 characters');
  return db.tx(async (q) => {
    const { available } = await spendable(q, r.funder, zaDate(), 0);
    let amount = r.amount ?? 0;
    if (r.paymentIds?.length) {
      const ps = await q.all(`select id, amount, status, funder, instruction_ref from payments where id = any($1::bigint[]) for update`, [r.paymentIds]);
      for (const p of ps) {
        if (p.funder !== r.funder) throw bad(`${p.instruction_ref} belongs to ${p.funder}`);
        if (!['FAILED', 'REVERSED'].includes(p.status)) throw conflict(`${p.instruction_ref} is ${p.status.toLowerCase()} and has nothing to refund`);
        if (await q.first(`select 1 from payments where reissue_of = $1 and status not in ('REJECTED','FAILED','REVERSED')`, [p.id])) throw conflict(`${p.instruction_ref} was reissued, so its money is already in use`);
        if (await q.first(`select 1 from refunds where status = 'REQUESTED' and $1 = any(payment_ids)`, [p.id])) throw conflict(`${p.instruction_ref} is already in a refund request`);
      }
      amount = ps.reduce((n, p) => n + p.amount, 0);
    }
    if (amount <= 0) throw bad('Nothing to refund');
    if (amount > available) throw conflict(`Only ${rand(available)} is available in ${r.funder}`);
    const { id } = await q.one<{ id: string }>(`insert into refunds (funder, amount, reason, payment_ids, status, requested_by, requested_by_user, requested_at) values ($1,$2,$3,$4::bigint[],'REQUESTED',$5,$6,$7) returning id`,
      [r.funder, amount, r.reason.trim(), r.paymentIds ?? [], actor.name, actor.id, clock.now()]);
    await audit(q, actor, 'refund.requested', 'refund', id, { funder: r.funder, amount, payments: r.paymentIds?.length ?? 0, reason: r.reason });
    return { id, amount };
  });
}

export async function decideRefund(db: Db, actor: Actor, id: string, approve: boolean) {
  await db.tx(async (q) => {
    const r = await q.first('select * from refunds where id = $1 for update', [id]);
    if (!r) throw missing('Refund');
    if (r.status !== 'REQUESTED') throw conflict('This refund was already decided');
    if (r.requested_by_user && r.requested_by_user === actor.id) throw denied('You requested this refund, so someone else must approve it', 'SEGREGATION');
    const bankRef = `RFD-${id.slice(0, 8).toUpperCase()}`;
    if (approve) {
      const { available } = await spendable(q, r.funder, zaDate(), 0);
      if (r.amount > available) throw conflict(`Only ${rand(available)} is available in ${r.funder}`);
      if (r.payment_ids.length) {
        const u = await q.query(`update payments set status = 'REFUNDED', status_reason = $2, status_by = $3, status_at = $4 where id = any($1::bigint[]) and status in ('FAILED','REVERSED') returning id`, [r.payment_ids, `Refunded to the University, ${bankRef}`, actor.name, clock.now()]);
        if (u.rows.length !== r.payment_ids.length) throw conflict('A payment in this refund changed. Request it again.');
      }
      await post(q, { kind: 'REFUND', description: `Refund to the University: ${r.reason}`, bankRef, refType: 'refund', refId: id, by: actor.name },
        [{ account: 'UNIVERSITY_FUNDS', funder: r.funder, amount: r.amount }, { account: 'TRUST_BANK', funder: r.funder, amount: -r.amount }]);
      if (config.rail === 'simulator') await simulatedStatementLine(q, { reference: bankRef, description: 'Refund to University', amount: -r.amount });
    }
    await q.query(`update refunds set status = $2, decided_by = $3, decided_at = $4, bank_ref = $5 where id = $1`, [id, approve ? 'PAID' : 'DECLINED', actor.name, clock.now(), approve ? bankRef : null]);
    await audit(q, actor, approve ? 'refund.approved' : 'refund.declined', 'refund', id, { funder: r.funder, amount: r.amount });
  });
}
