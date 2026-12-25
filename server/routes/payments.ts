import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { actorOf, need, parse } from '../app.ts';
import { confirmCode } from '../domain/access.ts';
import { approvalBar, approvalsNeeded, CATEGORIES, contentHash, decideBatch, reissue, releaseDue, resolveException, splitBatch, submitToRail, urgentPayment } from '../domain/batches.ts';
import { changeBankDetails, saveBeneficiary } from '../domain/beneficiaries.ts';
import { audit } from '../domain/audit.ts';
import { recheckBeneficiaries } from '../domain/batches.ts';
import { balances } from '../domain/ledger.ts';
import { statement } from '../domain/reports.ts';
import { completeRecall, requestRecall } from '../domain/settlement.ts';
import { getSettings } from '../domain/settings.ts';
import type { Services } from '../jobs.ts';
import { decrypt } from '../lib/crypto.ts';
import { clock, isDate, isPeriod, missing, parseAmount, periodRange, zaDate } from '../lib/util.ts';
import { statementPdf } from '../render/pdf.ts';

const Id = z.object({ id: z.uuid() }), NumId = z.object({ id: z.coerce.number().int().positive() });
export const Amount = z.string().transform((v, c) => parseAmount(v.replace(/[\s,]/g, '')) || (c.addIssue({ code: 'custom', message: 'must be a positive amount such as 1500.00' }), z.NEVER));
export const Period = z.string().refine(isPeriod, 'must be YYYY-MM'), Day = z.string().refine(isDate, 'must be YYYY-MM-DD');
const Code = z.string().regex(/^\d{6}$/, 'must be 6 digits');

export default function (app: FastifyInstance, s: Services) {
  const { db } = s;

  app.get('/api/overview', need('read'), async (r) => {
    const { period } = parse(z.object({ period: Period }), r.query), { from, to } = periodRange(period), year = period.slice(0, 4);
    const [byFunder, monthly, status, waiting, open, month, tickets, sla] = await Promise.all([
      balances(db),
      db.all(`select to_char(settled_at, 'YYYY-MM') as month, category, count(*) as count, sum(amount)::bigint as amount from payments where status = 'PAID' and to_char(settled_at, 'YYYY') = $1 group by 1, 2 order by 1`, [year]),
      db.all(`select status, count(*) as count, sum(amount)::bigint as amount from payments where created_at >= $1::date and created_at < $2::date + 1 group by 1`, [from, to]),
      db.all(`select b.id, b.batch_no, b.description, b.status, b.status_note, b.urgent, b.payment_date, count(p.id) as count, coalesce(sum(p.amount), 0)::bigint as total from batches b left join payments p on p.batch_id = b.id and p.status in ('HELD','PENDING')
        where b.status in ('IN_REVIEW','AWAITING_APPROVAL','APPROVED') group by b.id order by b.urgent desc, b.payment_date limit 8`),
      db.all(`select rule, count(*) as count, coalesce(sum(p.amount), 0)::bigint as amount from exceptions e join payments p on p.id = e.payment_id where e.status = 'OPEN' group by 1 order by 2 desc`),
      db.one(`select coalesce(sum(e.amount) filter (where j.kind in ('DEPOSIT','INTEREST')), 0)::bigint as loaded, coalesce(-sum(e.amount) filter (where j.kind = 'SETTLEMENT'), 0)::bigint as paid, coalesce(sum(e.amount) filter (where j.kind in ('RETURN','REVERSAL')), 0)::bigint as back
        from ledger_entries e join journals j on j.id = e.journal_id where e.account = 'TRUST_BANK' and j.effective_date between $1 and $2`, [from, to]),
      db.one(`select count(*) filter (where status <> 'RESOLVED') as open, count(*) filter (where status <> 'RESOLVED' and resolve_by < now()) as late from tickets`),
      db.one(`select count(*) as n, count(*) filter (where settled_at <= released_at + interval '24 hours') as ok, percentile_cont(0.5) within group (order by extract(epoch from settled_at - released_at) / 3600) as median from payments where method = 'EFT' and settled_at >= $1::date and settled_at < $2::date + 1`, [from, to]),
    ]);
    return { period, byFunder, monthly, status, waiting, open, month, tickets, sla };
  });

  /* ---------- batches ---------- */
  app.get('/api/batches', need('read'), async (r) => {
    const f = parse(z.object({ status: z.string().optional(), page: z.coerce.number().int().min(0).default(0) }), r.query);
    const rows = await db.all(
      `select b.id, b.batch_no, b.origin, b.description, b.payment_date, b.status, b.status_note, b.urgent, b.created_at, b.created_by, count(p.id) as count, coalesce(sum(p.amount), 0)::bigint as total,
         count(p.id) filter (where p.status = 'HELD') as held, count(p.id) filter (where p.status = 'PAID') as paid, count(p.id) filter (where p.status in ('FAILED','REJECTED','REVERSED','REFUNDED')) as not_paid
       from (select * from batches where ($1::text is null or status = $1) order by created_at desc, batch_no desc limit 50 offset $2) b left join payments p on p.batch_id = b.id group by b.id, b.batch_no, b.origin, b.description, b.payment_date, b.status, b.status_note, b.urgent, b.created_at, b.created_by order by b.created_at desc, b.batch_no desc`,
      [f.status || null, f.page * 50]);
    return { rows, total: (await db.one('select count(*) as n from batches where $1::text is null or status = $1', [f.status || null])).n };
  });
  app.get('/api/batches/:id', need('read'), async (r) => {
    const { id } = parse(Id, r.params), b = await db.first('select b.*, f.file_ref, f.channel, f.sha256, f.received_at as file_received_at, pb.batch_no as parent_no from batches b left join files f on f.id = b.source_file_id left join batches pb on pb.id = b.parent_batch_id where b.id = $1', [id]);
    if (!b) throw missing('Batch');
    const [settings, content, statuses, split, approvals, categories, children, metrics] = await Promise.all([
      getSettings(db), contentHash(db, id),
      db.all('select status, count(*) as count, sum(amount)::bigint as amount from payments where batch_id = $1 group by 1', [id]),
      db.all(`select funder, sum(amount)::bigint as amount, count(*) as count from payments where batch_id = $1 and status = 'PENDING' group by 1 order by 1`, [id]),
      db.all('select a.decision, a.content_hash, a.comment, a.at, u.name, u.id as user_id from batch_approvals a join users u on u.id = a.user_id where a.batch_id = $1 order by a.at', [id]),
      db.all('select category, count(*) as count, sum(amount)::bigint as amount, max(amount) as largest from payments where batch_id = $1 group by 1 order by 1', [id]),
      db.all('select id, batch_no, status from batches where parent_batch_id = $1 order by batch_no', [id]),
      db.all('select stage, records, duration_ms, started_at from processing_metrics where batch_id = $1 order by id', [id]),
    ]);
    const total = statuses.reduce((n, x) => n + x.amount, 0), pool = await balances(db);
    return {
      ...b, statuses, categories, children, metrics, total, count: statuses.reduce((n, x) => n + x.count, 0), contentHash: content.hash, toRelease: content,
      funding: split.map((f) => ({ ...f, available: pool[f.funder]?.available ?? 0 })),
      approvals: approvals.map((a) => ({ ...a, current: a.content_hash === content.hash || !['AWAITING_APPROVAL', 'IN_REVIEW'].includes(b.status) })),
      approvalsNeeded: approvalsNeeded(content.total || total, b.urgent, settings.dualApprovalFrom), bar: await approvalBar(db, r.session!.id, b as any),
    };
  });
  app.post('/api/batches/:id/decide', need('batch.approve'), async (r) => {
    const { id } = parse(Id, r.params), b = parse(z.object({ decision: z.enum(['APPROVE', 'REJECT']), contentHash: z.string(), comment: z.string().max(500).default(''), code: Code }), r.body);
    await confirmCode(db, r.session!.id, b.code, r.ip);
    const out = await decideBatch(db, actorOf(r), id, b.decision, b.contentHash, b.comment);
    if (out.approved) { await releaseDue(db, id); await submitToRail(db, s.rail); }
    return { ...out, status: (await db.one('select status, status_note from batches where id = $1', [id])) };
  });
  app.post('/api/batches/:id/split', need('batch.create'), async (r) => ({ id: await splitBatch(db, actorOf(r), parse(Id, r.params).id) }));
  app.post('/api/batches/urgent', need('batch.create'), async (r) => {
    const b = parse(z.object({ studentNo: z.string().trim().min(3), payeeNo: z.string().trim().optional(), category: z.enum(CATEGORIES as [string, ...string[]]), funder: z.string(), period: Period, amount: Amount, reason: z.string().max(500) }), r.body);
    return urgentPayment(db, actorOf(r), b as any);
  });
  app.post('/api/batches/reissue', need('batch.create'), async (r) => {
    const b = parse(z.object({ paymentIds: z.array(z.number().int()).min(1).max(5000), paymentDate: Day }), r.body);
    return reissue(db, actorOf(r), b.paymentIds, b.paymentDate);
  });

  /* ---------- payments ---------- */
  app.get('/api/payments', need('read'), async (r) => {
    const f = parse(z.object({ q: z.string().trim().max(60).optional(), status: z.string().optional(), category: z.string().optional(), batch: z.uuid().optional(), page: z.coerce.number().int().min(0).default(0) }), r.query);
    const where = `($1::text is null or p.instruction_ref ilike '%' || $1 || '%' or s.external_no ilike $1 || '%' or s.name ilike '%' || $1 || '%' or y.name ilike '%' || $1 || '%' or p.rail_ref = upper($1)) and ($2::text is null or p.status = $2) and ($3::text is null or p.category = $3) and ($4::uuid is null or p.batch_id = $4)`;
    const from = 'from payments p join beneficiaries s on s.id = p.student_id join beneficiaries y on y.id = p.payee_id', args = [f.q || null, f.status || null, f.category || null, f.batch ?? null];
    const rows = await db.all(`select p.id, p.instruction_ref, p.category, p.funder, p.period, p.amount, p.status, p.status_reason, p.status_at, p.settled_at, p.method, s.external_no as student_no, s.name as student, y.name as payee, y.kind as payee_kind, y.external_no as payee_no ${from} where ${where} order by p.id desc limit 50 offset $5`, [...args, f.page * 50]);
    return { rows, ...(await db.one(`select count(*) as total, coalesce(sum(p.amount), 0)::bigint as amount ${from} where ${where}`, args)) };
  });
  /** The whole life of one payment, from instruction and funding to the beneficiary's bank. */
  app.get('/api/payments/:id', need('read'), async (r) => {
    const { id } = parse(NumId, r.params);
    const p = await db.first(
      `select p.*, s.external_no as student_no, s.name as student, y.external_no as payee_no, y.name as payee, y.kind as payee_kind, a.bank_name, a.last4, a.verified_at, b.batch_no, b.origin, b.payment_date, b.created_by, b.source_file_id, f.file_ref, f.channel, f.received_at as file_received_at, f.sha256, o.instruction_ref as reissue_ref,
         v.voucher_no, v.expires_at, v.redeemed_at, v.outlet
       from payments p join beneficiaries s on s.id = p.student_id join beneficiaries y on y.id = p.payee_id join batches b on b.id = p.batch_id left join bank_accounts a on a.id = p.bank_account_id left join files f on f.id = b.source_file_id left join payments o on o.id = p.reissue_of left join vouchers v on v.payment_id = p.id where p.id = $1`, [id]);
    if (!p) throw missing('Payment');
    const [events, exceptions, approvals, ledger, returnFiles, messages, reissues, deposits] = await Promise.all([
      db.all('select from_status, to_status, reason, actor, at from payment_events where payment_id = $1 order by id', [id]),
      db.all('select id, rule, severity, detail, status, raised_at, resolved_by, resolved_at, note from exceptions where payment_id = $1 order by id', [id]),
      db.all(`select u.name, a.decision, a.at from batch_approvals a join users u on u.id = a.user_id where a.batch_id = $1 order by a.at`, [p.batch_id]),
      db.all(`select j.id as journal, j.effective_date, j.posted_at, j.kind, j.bank_ref, e.account, e.amount from ledger_entries e join journals j on j.id = e.journal_id where e.payment_id = $1 order by e.id`, [id]),
      db.all(`select id, file_ref, received_at from files where direction = 'OUT' and type = 'STATUS' and batch_id = $1 order by received_at`, [p.batch_id]),
      db.all(`select template, status, created_at, sent_at from notifications where payment_id = $1 order by id`, [id]),
      db.all('select id, instruction_ref, status from payments where reissue_of = $1 order by id', [id]),
      p.released_at ? db.all(`select bank_reference, amount, value_date from deposits where funder = $1 and status = 'CONFIRMED' and value_date <= $2::timestamptz::date order by value_date desc limit 1`, [p.funder, p.released_at]) : [],
    ]);
    const { supplied_account_hash: _h, voucher_no, ...rest } = p;
    return { ...rest, voucher: voucher_no && { ending: voucher_no.slice(-4), expiresAt: p.expires_at, redeemedAt: p.redeemed_at, outlet: p.outlet }, events, exceptions, approvals, ledger, returnFiles, messages, reissues, deposit: deposits[0] ?? null };
  });
  app.post('/api/payments/:id/recall', need('payment.recall'), async (r) => {
    const b = parse(z.object({ reason: z.string().max(500), code: Code }), r.body);
    await confirmCode(db, r.session!.id, b.code, r.ip);
    return { result: await requestRecall(db, s.rail, actorOf(r), parse(NumId, r.params).id, b.reason) };
  });
  app.post('/api/payments/:id/recall-outcome', need('recall.complete'), async (r) => {
    const b = parse(z.object({ accepted: z.boolean(), bankRef: z.string().max(60).default('') }).refine((v) => !v.accepted || v.bankRef.trim(), 'Bank reference is required'), r.body);
    await completeRecall(db, actorOf(r), parse(NumId, r.params).id, b.accepted, b.bankRef.trim());
    return { ok: true };
  });

  /* ---------- exceptions ---------- */
  app.get('/api/exceptions', need('read'), async (r) => {
    const f = parse(z.object({ batch: z.uuid().optional(), rule: z.string().optional(), status: z.enum(['OPEN', 'RELEASED', 'REJECTED', 'FIXED']).default('OPEN') }), r.query);
    return db.all(
      `select e.*, p.instruction_ref, p.amount, p.category, p.period, p.funder, p.batch_id, b.batch_no, s.external_no as student_no, s.name as student, y.id as payee_id, y.name as payee, o.instruction_ref as related_ref
       from exceptions e join payments p on p.id = e.payment_id join batches b on b.id = p.batch_id join beneficiaries s on s.id = p.student_id join beneficiaries y on y.id = p.payee_id left join payments o on o.id = e.related_payment_id
       where e.status = $1 and ($2::uuid is null or p.batch_id = $2) and ($3::text is null or e.rule = $3) order by e.severity, e.id desc limit 300`, [f.status, f.batch ?? null, f.rule || null]);
  });
  app.post('/api/exceptions/:id/resolve', need('exception.resolve'), async (r) => {
    const b = parse(z.object({ action: z.enum(['RELEASE', 'REJECT']), note: z.string().max(500) }), r.body);
    await resolveException(db, actorOf(r), parse(NumId, r.params).id, b.action, b.note);
    return { ok: true };
  });

  /* ---------- students and providers ---------- */
  app.get('/api/beneficiaries', need('read'), async (r) => {
    const f = parse(z.object({ kind: z.enum(['STUDENT', 'PROVIDER', 'INSTITUTION']).default('STUDENT'), q: z.string().trim().max(60).optional(), unverified: z.enum(['1']).optional(), page: z.coerce.number().int().min(0).default(0) }), r.query);
    const where = `b.kind = $1 and ($2::text is null or b.external_no ilike $2 || '%' or b.name ilike '%' || $2 || '%') and ($3::text is null or (a.id is null and b.payout_method = 'EFT'))`, args = [f.kind, f.q || null, f.unverified ?? null];
    const from = 'from beneficiaries b left join bank_accounts a on a.beneficiary_id = b.id and a.is_current';
    const rows = await db.all(`select b.id, b.kind, b.external_no, b.name, b.active, b.registered, b.accredited, b.accredited_to, b.capacity, b.payout_method, a.bank_name, a.last4, a.verified_at,
      (select status from bank_accounts x where x.beneficiary_id = b.id order by captured_at desc limit 1) as latest_account_status ${from} where ${where} order by b.external_no limit 50 offset $4`, [...args, f.page * 50]);
    return { rows, total: (await db.one(`select count(*) as n ${from} where ${where}`, args)).n };
  });
  /** Students may ask who looked at their record (POPIA). One line an hour per person is enough. */
  const logView = (r: FastifyRequest, id: string, no: string) => db.tx(async (q) => {
    const who = actorOf(r);
    if (!(await q.first(`select 1 from audit_log where entity = 'beneficiary' and entity_id = $1 and action = 'beneficiary.viewed' and actor = $2 and role = $3 and at > $4`, [id, who.name, who.role, new Date(clock.now().getTime() - 3600_000)]))) await audit(q, who, 'beneficiary.viewed', 'beneficiary', id, { beneficiary: no });
  });
  app.get('/api/beneficiaries/:id', need('read'), async (r) => {
    const { id } = parse(Id, r.params), b = await db.first('select * from beneficiaries where id = $1', [id]);
    if (!b) throw missing('Beneficiary');
    await logView(r, id, b.external_no);
    const { id_number_enc, id_number_hash: _x, ...rest } = b, idNo = id_number_enc ? decrypt(id_number_enc) : null;
    const [accounts, payments, tickets] = await Promise.all([
      db.all(`select a.id, a.bank_name, a.branch_code, a.last4, a.account_type, a.holder_name, a.status, a.is_current, a.source, a.captured_by, a.captured_at, a.verified_at, v.outcome, v.reason, v.account_found, v.id_match, v.name_match, v.account_open, v.accepts_credits, v.provider_ref
        from bank_accounts a left join lateral (select * from account_verifications where bank_account_id = a.id order by id desc limit 1) v on true where a.beneficiary_id = $1 order by a.captured_at desc`, [id]),
      db.all(`select p.id, p.instruction_ref, p.category, p.period, p.amount, p.status, p.status_reason, p.settled_at, p.funder, s.name as student, s.external_no as student_no from payments p join beneficiaries s on s.id = p.student_id where p.payee_id = $1 or p.student_id = $1 order by p.id desc limit 100`, [id]),
      db.all('select id, ticket_no, subject, status, created_at from tickets where beneficiary_id = $1 order by created_at desc limit 20', [id]),
    ]);
    return { ...rest, idNumber: idNo && `${idNo.slice(0, 6)}*****${idNo.slice(-2)}`, accounts, payments, tickets };
  });
  app.post('/api/beneficiaries', need('beneficiary.write'), async (r) => {
    const b = parse(z.object({
      kind: z.enum(['STUDENT', 'PROVIDER']), no: z.string().trim(), name: z.string().trim().min(2).max(140), idNumber: z.string().trim().optional(), regNo: z.string().trim().optional(), cell: z.string().trim().optional(), email: z.union([z.literal(''), z.email()]).optional(),
      registered: z.boolean().optional(), accredited: z.boolean().optional(), accreditedTo: z.union([z.literal(''), Day]).optional(), capacity: z.coerce.number().int().positive().optional(), payout: z.enum(['EFT', 'CASH_VOUCHER']).optional(), active: z.boolean().optional(),
    }), r.body);
    const id = await db.tx(async (q) => {
      const existing = await q.first('select id_number_enc from beneficiaries where kind = $1 and external_no = $2', [b.kind, b.no]);
      const id = await saveBeneficiary(q, { ...b, idNumber: b.idNumber || (existing?.id_number_enc ? decrypt(existing.id_number_enc) : null) });
      await audit(q, actorOf(r), existing ? 'beneficiary.updated' : 'beneficiary.created', 'beneficiary', id, { kind: b.kind, no: b.no, registered: b.registered, accredited: b.accredited, accreditedTo: b.accreditedTo, payout: b.payout, active: b.active });
      return id;
    });
    await recheckBeneficiaries(db, [id]);
    return { id };
  });
  app.post('/api/beneficiaries/:id/bank', need('beneficiary.write'), async (r) => {
    const { id } = parse(Id, r.params), b = parse(BankInput, r.body), out = await changeBankDetails(db, s.avs, actorOf(r), id, b, 'CONSOLE');
    await recheckBeneficiaries(db, [id]);
    return out;
  });
  app.get('/api/beneficiaries/:id/statement', need('read'), async (r, reply) => {
    const { id } = parse(Id, r.params), f = parse(z.object({ from: Day.default(`${zaDate().slice(0, 4)}-01-01`), to: Day.default(zaDate()), format: z.enum(['json', 'pdf']).default('json') }), r.query), st = await statement(db, id, f.from, f.to);
    if (!st) throw missing('Beneficiary');
    await logView(r, id, st.who.external_no);
    if (f.format === 'json') return st;
    return reply.type('application/pdf').header('content-disposition', `attachment; filename="statement-${st.who.external_no}.pdf"`).send(await statementPdf(st));
  });
}
export const BankInput = z.object({ branch: z.string(), account: z.string().trim().max(20), type: z.enum(['TRANSACTION', 'SAVINGS']).default('TRANSACTION'), holder: z.string().trim().min(2).max(140) });
