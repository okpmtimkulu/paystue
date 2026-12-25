import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actorOf, need, parse } from '../app.ts';
import { confirmCode } from '../domain/access.ts';
import { audit } from '../domain/audit.ts';
import { decideInvoice, FEE_ITEMS, issueInvoices } from '../domain/billing.ts';
import { balances } from '../domain/ledger.ts';
import { prepareRecon, reperform, signOff, type Figures } from '../domain/recon.ts';
import { REPORTS, reportById, type Column } from '../domain/reports.ts';
import { adviseDeposit, decideRefund, matchDeposits, requestRefund } from '../domain/settlement.ts';
import { emitReconFile } from '../h2h/gateway.ts';
import type { Services } from '../jobs.ts';
import { bad, clock, isDate, missing, parseAmount, parseCsv, plainAmount, toCsv, zaDate } from '../lib/util.ts';
import { balancePdf, invoicePdf, reconPdf } from '../render/pdf.ts';
import { workbook, type Sheet } from '../render/xlsx.ts';
import { Amount, Day, Period } from './payments.ts';

const Id = z.object({ id: z.uuid() }), Code = z.string().regex(/^\d{6}$/, 'must be 6 digits');
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const col = (key: string, label: string, type: Column['type'], about: string): Column => ({ key, label, type, about });

export function reconSheets(f: Figures): Sheet[] {
  const s = f.summary, move = [col('opening', 'Opening', 'money', 'Trust balance at the start'), col('deposits', 'Received', 'money', 'University deposits'), col('interest', 'Interest', 'money', 'Interest credited to the University'), col('disbursed', 'Disbursed', 'money', 'Settled to beneficiaries'),
    col('returned', 'Returned', 'money', 'Returned and reversed payments'), col('charges', 'Approved charges', 'money', 'Service charges approved by the University'), col('refunds', 'Refunds', 'money', 'Returned to the University'), col('closing', 'Closing', 'money', 'Trust balance at the end')];
  const out: Sheet[] = [
    { name: 'Summary', columns: [col('line', 'Line', 'text', 'Reconciliation line'), col('amount', 'Rand', 'money', 'Amount in rand')], notes: [`University of Venda student funds, ${f.kind.toLowerCase()} reconciliation ${f.period}`], rows: [
      { line: 'Opening balance', amount: s.opening }, { line: 'Funds received', amount: s.deposits }, { line: 'Interest credited', amount: s.interest }, { line: 'Funds disbursed', amount: -s.disbursed }, { line: 'Returned and reversed', amount: s.returned }, { line: 'Approved charges', amount: -s.charges }, { line: 'Refunds to the University', amount: -s.refunds }, { line: 'Funds remaining', amount: s.closing },
      { line: 'of which available', amount: f.closingMadeUpOf.available }, { line: 'of which in clearing', amount: f.closingMadeUpOf.clearing }, { line: 'of which uncollected vouchers', amount: f.closingMadeUpOf.vouchers }, { line: 'Bank statement balance', amount: f.bank.statementBalance }, { line: 'Difference', amount: f.bank.difference }] },
    { name: 'By funder', columns: [col('funder', 'Funder', 'text', 'Funder pool'), ...move], rows: f.byFunder },
    { name: 'By category', columns: [col('category', 'Category', 'text', 'Allowance category'), col('count', 'Payments', 'int', 'Payments settled'), col('amount', 'Disbursed', 'money', 'Value settled'), col('returnedCount', 'Returned', 'int', 'Payments returned or reversed'), col('returnedAmount', 'Value returned', 'money', 'Value returned or reversed')], rows: f.byCategory },
    { name: 'Checks', columns: [col('name', 'Check', 'text', 'Control check'), col('ok', 'Passed', 'bool', 'Result'), col('detail', 'Basis', 'text', 'What was compared')], rows: f.checks },
    { name: 'Unmatched items', columns: [col('side', 'Found on', 'text', 'Ledger or bank statement'), col('date', 'Date', 'date', 'Date'), col('reference', 'Reference', 'text', 'Bank reference'), col('description', 'Description', 'text', 'Description'), col('amount', 'Rand', 'money', 'Amount')], rows: [...f.bank.unmatchedLedger.map((u) => ({ side: 'Ledger only', ...u })), ...f.bank.unmatchedBank.map((u) => ({ side: 'Statement only', ...u }))] },
  ];
  if (f.byMonth.length) out.splice(1, 0, { name: 'By month', columns: [col('month', 'Month', 'text', 'Calendar month'), ...move], rows: f.byMonth });
  return out;
}

export default function (app: FastifyInstance, s: Services) {
  const { db } = s;

  /* ---------- funding ---------- */
  app.get('/api/funding', need('read'), async () => {
    const [byFunder, deposits, refunds, lines, names] = await Promise.all([balances(db), db.all('select * from deposits order by value_date desc, advised_at desc limit 60'), db.all('select * from refunds order by requested_at desc limit 60'),
      db.all('select * from bank_statement_lines order by line_date desc, id desc limit 60'), db.all('select code, name, accommodation_recipient from funders order by code')]);
    return { byFunder, deposits, refunds, lines, names, statementBalance: (await db.one('select coalesce(sum(amount), 0)::bigint as b from bank_statement_lines')).b };
  });
  app.post('/api/funding/deposits', need('deposit.advise'), async (r) => {
    const b = parse(z.object({ funder: z.string(), amount: Amount, valueDate: Day, bankReference: z.string().trim().min(4).max(60), kind: z.enum(['DEPOSIT', 'INTEREST']).default('DEPOSIT') }), r.body);
    const id = await adviseDeposit(db, actorOf(r), b);
    await matchDeposits(db);
    return { id, status: (await db.one('select status from deposits where id = $1', [id])).status };
  });
  /** Trust account statement: date, reference, description, signed amount in rand. */
  app.post('/api/funding/statement', need('statement.import'), async (r) => {
    const rows = parseCsv((r.body as Buffer).toString('utf8')), body = /date/i.test(rows[0]?.[0] ?? '') ? rows.slice(1) : rows;
    const lines = body.map((c, i) => {
      const neg = c[3]?.trim().startsWith('-'), amount = parseAmount((c[3] ?? '').trim().replace(/^[-+]/, '').replace(/\s/g, ''));
      if (!isDate(c[0]) || !c[1]?.trim() || !amount) throw bad(`Row ${i + 1}: expected date, reference, description, amount`);
      return { date: c[0], ref: c[1].trim(), text: (c[2] ?? '').trim(), amount: neg ? -amount : amount };
    });
    const added = await db.tx(async (q) => {
      const x = await q.query(`insert into bank_statement_lines (line_date, reference, description, amount, source, imported_at) select l.date, l.ref, l.text, l.amount, 'Imported', $2 from jsonb_to_recordset($1::jsonb) as l(date date, ref text, text text, amount bigint) on conflict do nothing returning id`, [JSON.stringify(lines), clock.now()]);
      await audit(q, actorOf(r), 'statement.imported', null, null, { lines: lines.length, added: x.rows.length });
      return x.rows.length;
    });
    return { lines: lines.length, added, depositsConfirmed: await matchDeposits(db) };
  });
  app.post('/api/funding/refunds', need('refund.request'), async (r) => requestRefund(db, actorOf(r), parse(z.object({ funder: z.string(), amount: Amount.optional(), paymentIds: z.array(z.number().int()).optional(), reason: z.string().max(500) }), r.body)));
  app.post('/api/funding/refunds/:id/decide', need('refund.approve'), async (r) => {
    const b = parse(z.object({ approve: z.boolean(), code: Code }), r.body);
    await confirmCode(db, r.session!.id, b.code, r.ip);
    await decideRefund(db, actorOf(r), parse(Id, r.params).id, b.approve);
    return { ok: true };
  });
  app.get('/api/funding/confirmation', need('read'), async (r, reply) => {
    const { asOf } = parse(z.object({ asOf: Day.default(zaDate()) }), r.query), names = Object.fromEntries((await db.all('select code, name from funders')).map((f) => [f.code, f.name]));
    const statementBalance = (await db.one('select coalesce(sum(amount), 0)::bigint as b from bank_statement_lines where line_date <= $1', [asOf])).b;
    return reply.type('application/pdf').header('content-disposition', `attachment; filename="funds-held-${asOf}.pdf"`).send(await balancePdf({ asOf, byFunder: await balances(db, asOf), statementBalance, names }));
  });

  /* ---------- reconciliation ---------- */
  app.get('/api/recons', need('read'), async () => db.all(`select id, kind, period, status, prepared_by, prepared_at, reviewed_by, reviewed_at, figures -> 'summary' as summary, (select count(*) from jsonb_array_elements(figures -> 'checks') c where not (c ->> 'ok')::boolean) as failed from reconciliations order by period desc, kind`));
  app.post('/api/recons', need('recon.prepare'), async (r) => {
    const b = parse(z.object({ kind: z.enum(['MONTHLY', 'ANNUAL']), period: z.string() }), r.body);
    return { id: await prepareRecon(db, actorOf(r), b.kind, b.period) };
  });
  app.get('/api/recons/:id', need('read'), async (r) => { const { recon, ...rest } = await reperform(db, parse(Id, r.params).id); return { ...recon, reproducible: rest.reproducible, figuresNow: rest.figuresHash, entriesNow: rest.entriesHash }; });
  app.post('/api/recons/:id/sign-off', need('recon.review'), async (r) => {
    const { id } = parse(Id, r.params), b = parse(z.object({ note: z.string().max(1000).default(''), code: Code }), r.body);
    await confirmCode(db, r.session!.id, b.code, r.ip);
    const done = await signOff(db, actorOf(r), id, b.note);
    if (done.kind === 'MONTHLY') { const { figures } = await db.one('select figures from reconciliations where id = $1', [id]); await emitReconFile(db, done.period, figures.from, figures.to); }
    return { ok: true };
  });
  app.get('/api/recons/:id/export', need('read'), async (r, reply) => {
    const { format } = parse(z.object({ format: z.enum(['pdf', 'xlsx']) }), r.query), x = await db.first('select * from reconciliations where id = $1', [parse(Id, r.params).id]);
    if (!x) throw missing('Reconciliation');
    const name = `reconciliation-${x.period}.${format}`;
    return format === 'pdf' ? reply.type('application/pdf').header('content-disposition', `attachment; filename="${name}"`).send(await reconPdf(x.figures, x as any))
      : reply.type(XLSX).header('content-disposition', `attachment; filename="${name}"`).send(await workbook(reconSheets(x.figures)));
  });

  /* ---------- charges ---------- */
  app.get('/api/invoices', need('read'), async () => ({
    invoices: await db.all('select i.*, b.name as provider, b.external_no as provider_no from invoices i left join beneficiaries b on b.id = i.provider_id order by i.period desc, i.party desc, i.invoice_no limit 200'),
    rates: await db.all('select distinct on (item) item, rate, charged_to, effective_from, set_by from fee_rates where effective_from <= $1 order by item, effective_from desc', [zaDate()]),
    upcoming: await db.all('select item, rate, charged_to, effective_from, set_by from fee_rates where effective_from > $1 order by effective_from, item', [zaDate()]),
  }));
  const invoice = async (id: string) => {
    const i = await db.first('select i.*, b.name as provider from invoices i left join beneficiaries b on b.id = i.provider_id where i.id = $1', [id]);
    if (!i) throw missing('Invoice');
    return { ...i, lines: await db.all('select * from invoice_lines where invoice_id = $1 order by amount desc', [id]) } as any;
  };
  app.get('/api/invoices/:id', need('read'), async (r) => invoice(parse(Id, r.params).id));
  app.get('/api/invoices/:id/pdf', need('read'), async (r, reply) => { const i = await invoice(parse(Id, r.params).id); return reply.type('application/pdf').header('content-disposition', `attachment; filename="${i.invoice_no}.pdf"`).send(await invoicePdf(i, i.lines, (x) => FEE_ITEMS[x].schedule)); });
  app.post('/api/invoices/issue', need('invoice.issue'), async (r) => ({ issued: await issueInvoices(db, actorOf(r), parse(z.object({ period: Period }), r.body).period) }));
  app.post('/api/invoices/:id/decide', need('invoice.approve'), async (r) => {
    const b = parse(z.object({ action: z.enum(['APPROVE', 'DISPUTE']), fromPool: z.boolean().optional(), note: z.string().max(500).optional(), code: Code }), r.body);
    await confirmCode(db, r.session!.id, b.code, r.ip);
    await decideInvoice(db, actorOf(r), parse(Id, r.params).id, b.action, b);
    return { ok: true };
  });
  /** The party that receives the money confirms receipt. */
  app.post('/api/invoices/:id/paid', need('invoice.issue'), async (r) => {
    await decideInvoice(db, actorOf(r), parse(Id, r.params).id, 'MARK_PAID', parse(z.object({ note: z.string().trim().min(5).max(500) }), r.body));
    return { ok: true };
  });
  /** A rate change is dated in the future, so an issued month can never be repriced. */
  app.post('/api/rates', need('settings.write'), async (r) => {
    const b = parse(z.object({ item: z.enum(Object.keys(FEE_ITEMS) as [string, ...string[]]), rate: z.string(), chargedTo: z.enum(['UNIVERSITY', 'PROVIDER']), effectiveFrom: Day }), r.body);
    const rate = parseAmount(b.rate);
    if (rate === null) throw bad('Rate must be a rand amount. Percentages are not allowed.');
    if (b.effectiveFrom <= zaDate()) throw bad('A new rate must start in the future');
    await db.tx(async (q) => {
      await q.query('insert into fee_rates (item, rate, charged_to, effective_from, set_by) values ($1,$2,$3,$4,$5) on conflict (item, effective_from) do update set rate = excluded.rate, charged_to = excluded.charged_to, set_by = excluded.set_by', [b.item, rate, b.chargedTo, b.effectiveFrom, r.session!.name]);
      await audit(q, actorOf(r), 'rate.set', 'fee_rate', b.item, { ...b, rate });
    });
    return { ok: true };
  });
  app.post('/api/support-charges', need('invoice.issue'), async (r) => {
    const b = parse(z.object({ period: Period, description: z.string().trim().min(5).max(200), quantity: z.number().int().positive().max(500), requestedBy: z.string().trim().min(2) }), r.body);
    await db.tx(async (q) => { await q.query('insert into support_charges (period, description, quantity, requested_by, created_at) values ($1,$2,$3,$4,$5)', [b.period, b.description, b.quantity, b.requestedBy, clock.now()]); await audit(q, actorOf(r), 'support_charge.added', 'period', b.period, b); });
    return { ok: true };
  });

  /* ---------- reports ---------- */
  app.get('/api/reports', need('read'), async (r) => REPORTS.filter((x) => x.id !== 'audit' || ['univ_approver', 'univ_auditor', 'psp_admin'].includes(r.session!.role)).map(({ run: _run, ...x }) => x));
  app.get('/api/reports/:id', need('read'), async (r, reply) => {
    const rep = reportById((r.params as any).id);
    if (!rep) throw missing('Report');
    if (rep.id === 'audit') await need('audit.read').preHandler(r);
    const f = parse(z.object({ from: Day, to: Day, funder: z.string().optional(), category: z.string().optional(), status: z.string().optional(), q: z.string().max(60).optional(), format: z.enum(['json', 'csv', 'xlsx']).default('json') }).refine((v) => v.from <= v.to, 'Start date must be before end date'), r.query);
    const { format, ...raw } = f, p = { ...raw, funder: raw.funder || undefined, category: raw.category || undefined, status: raw.status || undefined, q: raw.q || undefined };
    const rows = await rep.run(db, p);
    const totals: Record<string, number> = Object.fromEntries(rep.columns.filter((c) => c.type === 'money' && c.key !== 'rate').map((c) => [c.key, rows.reduce((n, x) => n + (x[c.key] ?? 0), 0)]));
    if (format === 'json') return { rows: rows.slice(0, 500), total: rows.length, totals };
    await db.tx((q) => audit(q, actorOf(r), 'report.exported', 'report', rep.id, { ...p, format, rows: rows.length }));
    const name = `${rep.id}-${f.from}-to-${f.to}.${format}`;
    if (format === 'xlsx') return reply.type(XLSX).header('content-disposition', `attachment; filename="${name}"`).send(await workbook([{ name: rep.title, columns: rep.columns, rows, totals: Object.keys(totals).length ? totals : undefined, notes: [`${rep.title}, ${f.from} to ${f.to}`] }]));
    return reply.type('text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${name}"`).send(`\uFEFF${toCsv([rep.columns.map((c) => c.label), ...rows.map((x) => rep.columns.map((c) => csvValue(x[c.key], c.type)))])}`);
  });
}
export const csvValue = (v: any, type: Column['type']) => (v === null || v === undefined ? '' : type === 'money' ? plainAmount(v) : type === 'bool' ? (v ? 'Yes' : 'No') : v instanceof Date ? v.toISOString() : v);
