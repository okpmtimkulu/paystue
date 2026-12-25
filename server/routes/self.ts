import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actorOf, needSelf, parse } from '../app.ts';
import { requestOtp, verifyOtp } from '../domain/access.ts';
import { recheckBeneficiaries } from '../domain/batches.ts';
import { changeBankDetails } from '../domain/beneficiaries.ts';
import { FEE_ITEMS } from '../domain/billing.ts';
import { statement } from '../domain/reports.ts';
import { openTicket, replyTicket, TOPICS } from '../domain/service.ts';
import type { Services } from '../jobs.ts';
import { decrypt } from '../lib/crypto.ts';
import { denied, maskPhone, missing, zaDate } from '../lib/util.ts';
import { invoicePdf, statementPdf } from '../render/pdf.ts';
import { BankInput, Day } from './payments.ts';

/** Student and accommodation provider self-service. Every query is limited to the signed-in beneficiary. */
export default function (app: FastifyInstance, s: Services) {
  const { db } = s, Id = z.object({ id: z.uuid() });

  app.get('/api/my', needSelf, async (r) => {
    const id = r.session!.id;
    const me = await db.one(`select b.kind, b.external_no, b.name, b.cell, b.payout_method, b.registered, b.accredited, b.accredited_to, b.capacity, a.bank_name, a.last4, a.verified_at, p.last4 as failed_last4, p.reason as failed_reason
      from beneficiaries b left join bank_accounts a on a.beneficiary_id = b.id and a.is_current
      left join lateral (select x.last4, v.reason from bank_accounts x join account_verifications v on v.bank_account_id = x.id where x.beneficiary_id = b.id and x.status = 'FAILED' and x.captured_at > coalesce(a.verified_at, '-infinity') order by v.id desc limit 1) p on true where b.id = $1`, [id]);
    const recent = await db.all(`select p.id, p.category, p.period, p.amount, p.status, p.status_reason, p.settled_at, p.status_at, p.rail_ref, p.method, p.funder, b.payment_date, y.name as payee, y.kind as payee_kind, s.name as student, a.last4, v.expires_at
      from payments p join batches b on b.id = p.batch_id join beneficiaries y on y.id = p.payee_id join beneficiaries s on s.id = p.student_id left join bank_accounts a on a.id = p.bank_account_id left join vouchers v on v.payment_id = p.id
      where (p.payee_id = $1 or p.student_id = $1) and p.status <> 'HELD' order by coalesce(p.settled_at, p.status_at) desc, p.id desc limit 60`, [id]);
    const held = await db.one(`select count(*) as n from payments where (payee_id = $1 or student_id = $1) and status = 'HELD'`, [id]);
    const year = await db.one(`select coalesce(sum(amount), 0)::bigint as total, count(*) as n from payments where payee_id = $1 and status = 'PAID' and settled_at >= date_trunc('year', $2::date)`, [id, zaDate()]);
    return { ...me, cell: me.cell && maskPhone(me.cell), recent, held: held.n, year, invoices: me.kind === 'PROVIDER' ? await db.all('select id, invoice_no, period, total, status from invoices where provider_id = $1 order by period desc', [id]) : [] };
  });
  app.get('/api/my/statement', needSelf, async (r, reply) => {
    const f = parse(z.object({ from: Day, to: Day }), r.query), st = await statement(db, r.session!.id, f.from, f.to);
    return reply.type('application/pdf').header('content-disposition', `attachment; filename="paystue-${st!.who.external_no}-${f.from}-${f.to}.pdf"`).send(await statementPdf(st));
  });
  app.get('/api/my/invoices/:id/pdf', needSelf, async (r, reply) => {
    const i = await db.first('select i.*, b.name as provider from invoices i join beneficiaries b on b.id = i.provider_id where i.id = $1 and i.provider_id = $2', [parse(Id, r.params).id, r.session!.id]);
    if (!i) throw missing('Invoice');
    return reply.type('application/pdf').header('content-disposition', `attachment; filename="${i.invoice_no}.pdf"`).send(await invoicePdf(i, await db.all('select * from invoice_lines where invoice_id = $1', [i.id]), (x) => FEE_ITEMS[x].schedule));
  });
  app.post('/api/my/bank/code', { ...needSelf, config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (r) => ({ id: await requestOtp(db, '', 'BANK_CHANGE', r.session!.id) }));
  app.post('/api/my/bank', needSelf, async (r) => {
    const b = parse(BankInput.extend({ otpId: z.uuid(), code: z.string().max(6) }), r.body);
    if ((await verifyOtp(db, b.otpId, b.code, 'BANK_CHANGE')) !== r.session!.id) throw denied('That code belongs to someone else');
    const out = await changeBankDetails(db, s.avs, actorOf(r), r.session!.id, b, 'SELF_SERVICE');
    await recheckBeneficiaries(db, [r.session!.id]);
    return out;
  });
  app.get('/api/my/tickets', needSelf, async (r) => {
    const rows = await db.all('select id, ticket_no, topic, subject, status, created_at, resolve_by from tickets where beneficiary_id = $1 order by created_at desc limit 30', [r.session!.id]);
    const msgs = rows.length ? await db.all('select ticket_id, author, from_staff, body, at from ticket_messages where ticket_id = any($1::uuid[]) order by id', [rows.map((t) => t.id)]) : [];
    return rows.map((t) => ({ ...t, messages: msgs.filter((m) => m.ticket_id === t.id) }));
  });
  app.post('/api/my/tickets', needSelf, async (r) => {
    const b = parse(z.object({ topic: z.enum(Object.keys(TOPICS) as [string, ...string[]]), body: z.string().trim().min(5, 'tell us a little more').max(2000), paymentId: z.number().int().optional() }), r.body);
    if (b.paymentId && !(await db.first('select 1 from payments where id = $1 and (payee_id = $2 or student_id = $2)', [b.paymentId, r.session!.id]))) throw missing('Payment');
    return openTicket(db, { beneficiaryId: r.session!.id, name: r.session!.name, staff: false }, { ...b, subject: '' });
  });
  app.post('/api/my/tickets/:id/reply', needSelf, async (r) => { await replyTicket(db, { name: r.session!.name, staff: false, beneficiaryId: r.session!.id }, parse(Id, r.params).id, parse(z.object({ body: z.string().trim().min(1).max(2000) }), r.body).body); return { ok: true }; });
  /** POPIA section 23: a person's own record, in full. */
  app.get('/api/my/data', needSelf, async (r, reply) => {
    const id = r.session!.id, me = await db.one('select kind, external_no, name, id_number_enc, reg_no, cell, email, registered, accredited, accredited_to, payout_method, created_at, updated_at from beneficiaries where id = $1', [id]);
    const { id_number_enc, ...rest } = me;
    const body = {
      record: { ...rest, id_number: id_number_enc && decrypt(id_number_enc) },
      bankAccounts: (await db.all('select bank_name, branch_code, account_enc, account_type, holder_name, status, is_current, captured_at, captured_by, verified_at from bank_accounts where beneficiary_id = $1 order by captured_at', [id])).map(({ account_enc, ...a }) => ({ ...a, account_number: decrypt(account_enc) })),
      payments: await db.all('select instruction_ref, category, funder, period, amount as amount_cents, status, status_reason, created_at, settled_at, rail_ref from payments where payee_id = $1 or student_id = $1 order by id', [id]),
      messages: await db.all('select channel, recipient, template, body, created_at from notifications where beneficiary_id = $1 order by id', [id]),
      accessedBy: await db.all(`select at, actor, action from audit_log where entity = 'beneficiary' and entity_id = $1 order by id`, [id]),
    };
    return reply.type('application/json').header('content-disposition', `attachment; filename="my-data-${me.external_no}.json"`).send(JSON.stringify(body, null, 2));
  });
}
