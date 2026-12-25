import type { Db, Q } from '../db/index.ts';
import type { Rail } from '../adapters/rail.ts';
import { decrypt, sha256, token } from '../lib/crypto.ts';
import { randomInt } from 'node:crypto';
import { bad, clock, conflict, denied, missing, rand, zaDate } from '../lib/util.ts';
import { audit, SYSTEM, type Actor } from './audit.ts';
import { move, post, spendable } from './ledger.ts';
import { notify } from './notify.ts';
import { RULES, validateBatch, type Rule } from './rules.ts';
import { getSettings } from './settings.ts';

export type Category = 'MEAL' | 'ACCOMMODATION' | 'TRANSPORT' | 'BOOKS' | 'TUITION';
export const CATEGORIES: Category[] = ['MEAL', 'ACCOMMODATION', 'TRANSPORT', 'BOOKS', 'TUITION'];

export interface PaymentLine {
  ref: string; category: Category; funder: string; studentId: string; payeeId: string; period: string; amount: number;
  suppliedAccountHash?: string | null; reissueOf?: number;
}
export interface NewBatch {
  origin: 'H2H' | 'PORTAL' | 'URGENT' | 'REISSUE'; description: string; paymentDate: string; fileId?: string; urgentReason?: string; lines: PaymentLine[];
}

const nextBatchNo = async (q: Q) => {
  const { n } = await q.one<{ n: number }>(`select nextval('batch_seq') as n`);
  return `PB${zaDate().slice(2, 4)}-${String(n).padStart(6, '0')}`;
};

/** Create a batch, run every control, and leave it ready for approval or in review. */
export async function createBatch(q: Q, actor: Actor, b: NewBatch) {
  if (!b.lines.length) throw bad('The batch has no payments');
  const started = Date.now(), now = clock.now(), urgent = b.origin === 'URGENT';
  const batchNo = await nextBatchNo(q);
  const { id } = await q.one<{ id: string }>(
    `insert into batches (batch_no, origin, source_file_id, description, payment_date, status, urgent, urgent_reason, created_by, created_by_user, created_at)
     values ($1,$2,$3,$4,$5,'IN_REVIEW',$6,$7,$8,$9,$10) returning id`,
    [batchNo, b.origin, b.fileId ?? null, b.description, b.paymentDate, urgent, b.urgentReason ?? null, actor.name, actor.id, now]);
  await q.query(
    `insert into payments (batch_id, instruction_ref, category, funder, student_id, payee_id, period, amount, method, supplied_account_hash, urgent, status, status_reason, status_by, status_at, reissue_of, created_at)
     select $1, l.ref, l.category, l.funder, l."studentId", l."payeeId", l.period, l.amount, y.payout_method, l."suppliedAccountHash", $3, 'HELD', 'Received, checks running', $4, $5, l."reissueOf", $5
     from jsonb_to_recordset($2::jsonb) as l(n int, ref text, category text, funder text, "studentId" uuid, "payeeId" uuid, period text, amount bigint, "suppliedAccountHash" text, "reissueOf" bigint)
     join beneficiaries y on y.id = l."payeeId" order by l.n`, // file order decides which of two duplicates came first
    [id, JSON.stringify(b.lines.map((l, n) => ({ n, ...l }))), urgent, actor.name, now]);
  const result = await validateBatch(q, id);
  await q.query(`update batches set status = $2 where id = $1`, [id, result.held ? 'IN_REVIEW' : 'AWAITING_APPROVAL']);
  const total = b.lines.reduce((s, l) => s + l.amount, 0);
  await metric(q, id, 'Intake and checks', b.lines.length, total, started);
  await audit(q, actor, 'batch.created', 'batch', id, { batchNo, origin: b.origin, payments: b.lines.length, total, held: result.held, urgentReason: b.urgentReason });
  return { id, batchNo, count: b.lines.length, total, held: result.held };
}

export async function metric(q: Q, batchId: string | null, stage: string, records: number, amount: number, startedMs: number) {
  await q.query(`insert into processing_metrics (batch_id, stage, records, amount, started_at, duration_ms) values ($1,$2,$3,$4,$5,$6)`,
    [batchId, stage, records, amount, clock.now(), Math.max(1, Date.now() - startedMs)]);
}

const lockBatch = async (q: Q, id: string) => {
  const b = await q.first('select * from batches where id = $1 for update', [id]);
  if (!b) throw missing('Batch');
  return b;
};

/** Fingerprint of exactly what will be paid, to whom, into which account. Approvals are bound to it. */
export async function contentHash(q: Q, batchId: string): Promise<{ hash: string; count: number; total: number }> {
  const r = await q.one(
    `select count(*) as count, coalesce(sum(p.amount), 0)::bigint as total,
       string_agg(p.instruction_ref || '|' || y.external_no || '|' || p.amount || '|' || p.method || '|' || coalesce(a.account_hash, ''), chr(10) order by p.instruction_ref collate "C") as body
     from payments p join beneficiaries y on y.id = p.payee_id left join bank_accounts a on a.id = p.bank_account_id where p.batch_id = $1 and p.status = 'PENDING'`, [batchId]);
  return { hash: sha256(r.body ?? ''), count: r.count, total: r.total };
}

export const approvalsNeeded = (total: number, urgent: boolean, dualFrom: number) => (urgent || total >= dualFrom ? 2 : 1);

export async function settleReview(q: Q, batchId: string) {
  const b = await lockBatch(q, batchId);
  if (!['IN_REVIEW', 'AWAITING_APPROVAL'].includes(b.status)) return;
  if (b.status === 'AWAITING_APPROVAL') await q.query(`update batches set status = 'IN_REVIEW' where id = $1`, [batchId]);
  const { checked, held } = await validateBatch(q, batchId);
  await q.query(`update batches set status = $2, status_note = $3 where id = $1`,
    [batchId, held ? 'IN_REVIEW' : checked ? 'AWAITING_APPROVAL' : 'REJECTED', checked ? null : 'Every payment was rejected']);
}

/** Re-run checks on open batches that involve these beneficiaries, e.g. after their account was verified. */
export async function recheckBeneficiaries(db: Db, ids: string[]) {
  if (!ids.length) return;
  const batches = await db.all(
    `select distinct p.batch_id from payments p join batches b on b.id = p.batch_id where b.status in ('IN_REVIEW','AWAITING_APPROVAL') and p.status in ('HELD','PENDING') and (p.payee_id = any($1::uuid[]) or p.student_id = any($1::uuid[]))`, [ids]);
  for (const b of batches) await db.tx((q) => settleReview(q, b.batch_id));
}

export async function resolveException(db: Db, actor: Actor, exceptionId: number, action: 'RELEASE' | 'REJECT', note: string) {
  if (note.trim().length < 10) throw bad('Give a reason of at least 10 characters. It is kept in the audit trail.');
  return db.tx(async (q) => {
    const e = await q.first(`select e.*, p.batch_id, p.instruction_ref, p.status as payment_status, b.created_by_user from exceptions e join payments p on p.id = e.payment_id join batches b on b.id = p.batch_id where e.id = $1 for update of e, p`, [exceptionId]);
    if (!e) throw missing('Exception');
    if (e.status !== 'OPEN') throw conflict('This exception was already resolved');
    if (e.payment_status !== 'HELD') throw conflict('The payment is no longer held');
    if (action === 'RELEASE') {
      if (e.severity === 'BLOCK') throw denied(`"${RULES[e.rule as Rule]?.title ?? e.rule}" cannot be overridden. Fix the cause or reject the payment.`);
      if (actor.id && actor.id === e.created_by_user) throw denied('You created this batch, so someone else must release its exceptions');
      await q.query(`update exceptions set status = 'RELEASED', resolved_by = $2, resolved_by_user = $3, resolved_at = $4, note = $5 where id = $1`, [exceptionId, actor.name, actor.id, clock.now(), note]);
      if (e.rule === 'DUPLICATE_PAYMENT') await q.query('update payments set duplicate_cleared = true where id = $1', [e.payment_id]);
    } else {
      await rejectPayments(q, actor, [e.payment_id], note);
    }
    await settleReview(q, e.batch_id);
    await audit(q, actor, action === 'RELEASE' ? 'exception.released' : 'exception.rejected', 'payment', e.payment_id, { ref: e.instruction_ref, rule: e.rule, note });
  });
}

async function rejectPayments(q: Q, actor: Actor, ids: number[], reason: string) {
  await q.query(`update exceptions set status = 'REJECTED', resolved_by = $2, resolved_by_user = $3, resolved_at = $4, note = $5 where payment_id = any($1::bigint[]) and status = 'OPEN'`, [ids, actor.name, actor.id, clock.now(), reason]);
  await q.query(`update payments set status = 'REJECTED', status_reason = $2, status_by = $3, status_at = $4, fail_cause = 'UNIVERSITY' where id = any($1::bigint[]) and status in ('HELD','PENDING')`, [ids, reason, actor.name, clock.now()]);
}

/** Move held payments into their own batch so the clean ones are not delayed. */
export async function splitHeld(q: Q, actor: Actor, batchId: string): Promise<string | null> {
  const b = await lockBatch(q, batchId);
  const held = await q.one(`select count(*) as n, coalesce(sum(amount), 0)::bigint as total from payments where batch_id = $1 and status = 'HELD'`, [batchId]);
  if (!held.n) return null;
  const no = `${b.batch_no}-X${(await q.one('select count(*) as n from batches where parent_batch_id = $1', [batchId])).n + 1}`;
  const { id } = await q.one(
    `insert into batches (batch_no, origin, parent_batch_id, source_file_id, description, payment_date, status, urgent, urgent_reason, created_by, created_by_user, created_at)
     values ($1,'SPLIT',$2,$3,$4,$5,'IN_REVIEW',$6,$7,$8,$9,$10) returning id`,
    [no, batchId, b.source_file_id, `Held from ${b.batch_no}: ${b.description}`, b.payment_date, b.urgent, b.urgent_reason, b.created_by, b.created_by_user, clock.now()]);
  await q.query(`update payments set batch_id = $2 where batch_id = $1 and status = 'HELD'`, [batchId, id]);
  await audit(q, actor, 'batch.split', 'batch', batchId, { from: b.batch_no, to: no, payments: held.n, total: held.total });
  return id;
}

export async function splitBatch(db: Db, actor: Actor, batchId: string) {
  return db.tx(async (q) => {
    const b = await lockBatch(q, batchId);
    if (b.status !== 'IN_REVIEW') throw conflict('Only a batch in review can be split');
    const clean = await q.one(`select count(*) as n from payments where batch_id = $1 and status = 'PENDING'`, [batchId]);
    if (!clean.n) throw conflict('Every payment in this batch is held, so there is nothing to split off');
    const child = await splitHeld(q, actor, batchId);
    if (!child) throw conflict('No payments are held in this batch');
    await settleReview(q, batchId);
    return child;
  });
}

/** Why this user may not approve this batch, or null. */
export async function approvalBar(q: Q, userId: string, b: { id: string; created_by_user: string | null }): Promise<string | null> {
  if (b.created_by_user === userId) return 'You created this batch';
  const involved = await q.first(`select 1 from exceptions e join payments p on p.id = e.payment_id where p.batch_id = $1 and e.resolved_by_user = $2 and e.status = 'RELEASED'`, [b.id, userId]);
  return involved ? 'You released an exception in this batch' : null;
}

export async function decideBatch(db: Db, actor: Actor & { id: string }, batchId: string, decision: 'APPROVE' | 'REJECT', seenHash: string, comment: string) {
  return db.tx(async (q) => {
    const b = await lockBatch(q, batchId);
    if (b.status !== 'AWAITING_APPROVAL') throw conflict('This batch is not awaiting approval');
    const { hash, count, total } = await contentHash(q, batchId);
    if (hash !== seenHash) throw conflict('The batch changed after you opened it. Review it again before deciding.', 'CONTENT_CHANGED');
    const s = await getSettings(q);
    if (decision === 'REJECT') {
      if (comment.trim().length < 10) throw bad('Give a reason of at least 10 characters');
      await q.query(`update payments set status = 'REJECTED', status_reason = $2, status_by = $3, status_at = $4, fail_cause = 'UNIVERSITY' where batch_id = $1 and status in ('HELD','PENDING')`, [batchId, `Batch rejected: ${comment}`, actor.name, clock.now()]);
      await q.query(`update batches set status = 'REJECTED', status_note = $2, completed_at = $3 where id = $1`, [batchId, comment, clock.now()]);
    } else {
      const bar = await approvalBar(q, actor.id, b as any);
      if (bar) throw denied(`${bar}, so someone else must approve it`, 'SEGREGATION');
      if (await q.first(`select 1 from batch_approvals where batch_id = $1 and user_id = $2 and decision = 'APPROVE' and content_hash = $3`, [batchId, actor.id, hash])) throw conflict('You already approved this batch');
    }
    await q.query(
      `insert into batch_approvals (batch_id, user_id, decision, content_hash, comment, at) values ($1,$2,$3,$4,$5,$6)
       on conflict (batch_id, user_id) do update set decision = excluded.decision, content_hash = excluded.content_hash, comment = excluded.comment, at = excluded.at`,
      [batchId, actor.id, decision, hash, comment || null, clock.now()]);
    const have = (await q.one(`select count(*) as n from batch_approvals where batch_id = $1 and decision = 'APPROVE' and content_hash = $2`, [batchId, hash])).n;
    const need = approvalsNeeded(total, b.urgent, s.dualApprovalFrom);
    const approved = decision === 'APPROVE' && have >= need;
    if (approved) await q.query(`update batches set status = 'APPROVED', approved_at = $2, status_note = null where id = $1`, [batchId, clock.now()]);
    await audit(q, actor, decision === 'APPROVE' ? 'batch.approved' : 'batch.rejected', 'batch', batchId, { batchNo: b.batch_no, payments: count, total, contentHash: hash, approvals: `${have}/${need}`, comment });
    return { approved, have, need };
  });
}

/** Release every approved batch whose date has come and whose money is in place. */
export async function releaseDue(db: Db, only?: string) {
  const due = await db.all(`select id from batches where status = 'APPROVED' and payment_date <= $1 and ($2::uuid is null or id = $2::uuid) order by urgent desc, approved_at`, [zaDate(), only ?? null]);
  for (const b of due) await db.tx((q) => release(q, b.id));
}

async function release(q: Q, batchId: string) {
  const started = Date.now();
  const b = await lockBatch(q, batchId);
  if (b.status !== 'APPROVED') return;
  const s = await getSettings(q);
  const approved = await contentHash(q, batchId);
  const have = (await q.one(`select count(*) as n from batch_approvals where batch_id = $1 and decision = 'APPROVE' and content_hash = $2`, [batchId, approved.hash])).n;
  if (have < approvalsNeeded(approved.total, b.urgent, s.dualApprovalFrom)) {
    await q.query(`update batches set status = 'AWAITING_APPROVAL', status_note = 'Content no longer matches what was approved' where id = $1`, [batchId]);
    await audit(q, SYSTEM, 'batch.approval_void', 'batch', batchId, { batchNo: b.batch_no });
    return;
  }
  // Conditions may have changed since approval. Anything that now fails leaves the batch and needs fresh approval.
  const { held, checked } = await validateBatch(q, batchId);
  if (held) await settleReview(q, (await splitHeld(q, SYSTEM, batchId))!);
  if (held === checked) {
    await q.query(`update batches set status = 'REJECTED', status_note = 'Every payment was held at release', completed_at = $2 where id = $1`, [batchId, clock.now()]);
    return;
  }
  const pools = await q.all(`select funder, sum(amount)::bigint as total from payments where batch_id = $1 and status = 'PENDING' group by 1 order by 1`, [batchId]);
  const short: string[] = [];
  for (const p of pools) {
    const { available, tooRecent } = await spendable(q, p.funder, b.payment_date, b.urgent ? 0 : s.fundingLeadDays);
    if (available - tooRecent < p.total) short.push(available >= p.total
      ? `${p.funder}: deposit received less than ${s.fundingLeadDays} days before the payment date`
      : `${p.funder}: short by ${rand(p.total - available)}`);
  }
  if (short.length) {
    const note = `Waiting for funds. ${short.join('; ')}`;
    if (note !== b.status_note) await q.query('update batches set status_note = $2 where id = $1', [batchId, note]);
    return;
  }
  const now = clock.now();
  const out = await q.all(
    `update payments set status = 'SUBMITTED', status_reason = case method when 'EFT' then 'Sent to the bank' else 'Cash voucher issued' end, status_by = 'PayStue engine', status_at = $2, released_at = $2,
       rail_ref = 'PS' || lpad(id::text, 10, '0') where batch_id = $1 and status = 'PENDING' returning id, funder, amount, method`, [batchId, now]);
  const eft = out.filter((p) => p.method === 'EFT'), cash = out.filter((p) => p.method !== 'EFT');
  await post(q, { kind: 'RELEASE', description: `Release ${b.batch_no}`, refType: 'batch', refId: batchId, by: SYSTEM.name },
    [...move(eft as any, 'UNIVERSITY_FUNDS', 'IN_CLEARING'), ...move(cash as any, 'UNIVERSITY_FUNDS', 'VOUCHERS_ISSUED')]);
  if (cash.length) await issueVouchers(q, cash.map((p) => p.id), s.voucherDays);
  await q.query(`update batches set status = 'SUBMITTED', released_at = $2, status_note = null where id = $1`, [batchId, now]);
  const total = out.reduce((n, p) => n + p.amount, 0);
  await metric(q, batchId, 'Release to bank', out.length, total, started);
  await audit(q, SYSTEM, 'batch.released', 'batch', batchId, { batchNo: b.batch_no, payments: out.length, total, vouchers: cash.length });
}

async function issueVouchers(q: Q, ids: number[], days: number) {
  const now = clock.now(), expires = new Date(now.getTime() + days * 86400_000);
  const rows = await q.all(`select p.id, p.amount, s.id as student, s.cell from payments p join beneficiaries s on s.id = p.payee_id where p.id = any($1::bigint[])`, [ids]);
  for (const r of rows) {
    const no = `${randomInt(1000, 9999)} ${randomInt(1000, 9999)} ${randomInt(1000, 9999)} ${String(r.id).slice(-4).padStart(4, '0')}`, pin = String(randomInt(0, 100_000)).padStart(5, '0');
    await q.query('insert into vouchers (payment_id, voucher_no, pin_hash, issued_at, expires_at) values ($1,$2,$3,$4,$5)', [r.id, no.replaceAll(' ', ''), sha256(`${r.id}:${pin}`), now, expires]);
    // Number and PIN travel separately so one intercepted message is not enough.
    await notify(q, { beneficiaryId: r.student, to: r.cell, template: 'VOUCHER', paymentId: r.id, chargeable: true, body: `PayStue: ${rand(r.amount)} is ready to collect. Voucher ${no}. PIN follows. Valid ${days} days. No fee is charged to you.` });
    await notify(q, { beneficiaryId: r.student, to: r.cell, template: 'VOUCHER_PIN', paymentId: r.id, body: 'PayStue voucher PIN: {{secret}}. Never share it.', secret: pin });
  }
}

/** Hand released batches to the bank after commit. Retried until acknowledged; the batch number makes it idempotent. */
export async function submitToRail(db: Db, rail: Rail) {
  for (const b of await db.all(`select * from batches where status = 'SUBMITTED' and rail_submitted_at is null order by released_at`)) {
    const rows = await db.all(
      `select p.rail_ref, p.amount, p.instruction_ref, p.category, p.period, a.branch_code, a.account_enc, a.account_type, a.holder_name, s.external_no
       from payments p join bank_accounts a on a.id = p.bank_account_id join beneficiaries s on s.id = p.student_id where p.batch_id = $1 and p.status = 'SUBMITTED' and p.method = 'EFT' order by p.id`, [b.id]);
    if (rows.length) await rail.submit({
      batchNo: b.batch_no, paymentDate: b.payment_date, urgent: b.urgent,
      payments: rows.map((r) => ({ railRef: r.rail_ref, amount: r.amount, branch: r.branch_code, account: decrypt(r.account_enc), accountType: r.account_type, name: r.holder_name, reference: `UNIVEN ${r.category.slice(0, 5)} ${r.period} ${r.external_no}`.slice(0, 35) })),
    });
    await db.query('update batches set rail_submitted_at = $2 where id = $1', [b.id, clock.now()]);
  }
}

/** New instructions for payments that failed or were reversed, linked to the originals and approved like any other batch. */
export async function reissue(db: Db, actor: Actor, paymentIds: number[], paymentDate: string) {
  return db.tx(async (q) => {
    const rows = await q.all(`select * from payments where id = any($1::bigint[]) order by id for update`, [paymentIds]);
    if (rows.length !== new Set(paymentIds).size) throw missing('Payment');
    for (const p of rows) {
      if (!['FAILED', 'REVERSED', 'REJECTED'].includes(p.status)) throw conflict(`${p.instruction_ref} is ${p.status.toLowerCase()} and cannot be reissued`);
      if (await q.first(`select 1 from payments where reissue_of = $1 and status not in ('REJECTED','FAILED','REVERSED','REFUNDED')`, [p.id])) throw conflict(`${p.instruction_ref} was already reissued`);
    }
    const lines: PaymentLine[] = [];
    for (const p of rows) {
      const root = p.instruction_ref.replace(/-R\d+$/, '');
      const n = (await q.one(`select count(*) as n from payments where instruction_ref like $1`, [`${root}-R%`])).n + 1;
      lines.push({ ref: `${root}-R${n}`, category: p.category, funder: p.funder, studentId: p.student_id, payeeId: p.payee_id, period: p.period, amount: p.amount, reissueOf: p.id });
    }
    return createBatch(q, actor, { origin: 'REISSUE', description: `Reissue of ${rows.length} payment${rows.length === 1 ? '' : 's'}`, paymentDate, lines });
  });
}

/** Off-cycle payment, for example an emergency release. Always needs two approvers. */
export async function urgentPayment(db: Db, actor: Actor, i: { studentNo: string; payeeNo?: string; category: Category; funder: string; period: string; amount: number; reason: string }) {
  if (i.reason.trim().length < 10) throw bad('Give a reason of at least 10 characters');
  return db.tx(async (q) => {
    const student = await q.first(`select id from beneficiaries where kind = 'STUDENT' and external_no = $1`, [i.studentNo]);
    if (!student) throw missing(`Student ${i.studentNo}`);
    const payee = i.payeeNo && i.payeeNo !== i.studentNo ? await q.first(`select id from beneficiaries where kind <> 'STUDENT' and external_no = $1`, [i.payeeNo]) : student;
    if (!payee) throw missing(`Payee ${i.payeeNo}`);
    if (!(await q.first('select 1 from funders where code = $1 and active', [i.funder]))) throw missing(`Funder ${i.funder}`);
    return createBatch(q, actor, {
      origin: 'URGENT', description: `Urgent ${i.category.toLowerCase()} payment for ${i.studentNo}`, paymentDate: zaDate(), urgentReason: i.reason.trim(),
      lines: [{ ref: `URG-${zaDate().replaceAll('-', '')}-${token(5).replace(/[^A-Za-z0-9]/g, 'x').toUpperCase()}`, category: i.category, funder: i.funder, studentId: student.id, payeeId: payee.id, period: i.period, amount: i.amount }],
    });
  });
}
