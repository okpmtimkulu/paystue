import type { Q, Row } from '../db/index.ts';
import { RULES } from './rules.ts';
import { CHARGE_ROWS, FEE_ITEMS } from './billing.ts';
import { getSettings } from './settings.ts';

export type ColType = 'text' | 'money' | 'int' | 'date' | 'datetime' | 'bool' | 'number';
export interface Column { key: string; label: string; type: ColType; about: string }
export type ParamName = 'from' | 'to' | 'funder' | 'category' | 'status' | 'q';
export interface ReportParams { from: string; to: string; funder?: string; category?: string; status?: string; q?: string }
export interface Report {
  id: string; title: string; about: string; tender: string; params: ParamName[]; statuses?: string[];
  columns: Column[]; run(q: Q, p: ReportParams): Promise<Row[]>;
}
const c = (key: string, label: string, type: ColType, about: string): Column => ({ key, label, type, about });
const day = (col: string) => `${col} >= $1::date and ${col} < $2::date + 1`;
const PAY_STATUS = `case p.status when 'PAID' then 'Successful' when 'FAILED' then 'Failed' when 'REJECTED' then 'Rejected' when 'REVERSED' then 'Reversed' when 'REFUNDED' then 'Refunded' else 'Pending' end`;

/** Held payments carry control codes; reports show their names. */
export const reasonText = (r: string | null) => (r && r.split(', ').every((x) => x in RULES) ? r.split(', ').map((x) => RULES[x as keyof typeof RULES].title).join(', ') : r);

export const REPORTS: Report[] = [
  {
    id: 'funds', title: 'Funds loaded and used', about: 'Money received, paid out and left for each funder, live from the ledger.', tender: 'S201 live reports; 4.1', params: ['from', 'to', 'funder'],
    columns: [c('funder', 'Funder', 'text', 'Funder pool code'), c('opening', 'Opening', 'money', 'Trust balance at the start of the first day'), c('loaded', 'Loaded', 'money', 'Deposits and interest received'),
      c('used', 'Paid out', 'money', 'Settled to beneficiaries'), c('back', 'Returned', 'money', 'Returned by banks or reversed'), c('charges', 'Approved charges', 'money', 'Service charges the University approved'),
      c('refunded', 'Refunded', 'money', 'Sent back to the University'), c('closing', 'Closing', 'money', 'Trust balance at the end of the last day'), c('clearing', 'In clearing', 'money', 'Released but not yet settled, including uncollected vouchers'), c('available', 'Available', 'money', 'Free to allocate')],
    run: (q, p) => q.all(
      `with m as (select e.funder, e.account, j.kind, e.amount, j.effective_date as d from ledger_entries e join journals j on j.id = e.journal_id where j.effective_date <= $2::date)
       select funder, coalesce(sum(amount) filter (where account = 'TRUST_BANK' and d < $1::date), 0)::bigint as opening,
         coalesce(sum(amount) filter (where account = 'TRUST_BANK' and d >= $1::date and kind in ('DEPOSIT','INTEREST')), 0)::bigint as loaded,
         coalesce(-sum(amount) filter (where account = 'TRUST_BANK' and d >= $1::date and kind = 'SETTLEMENT'), 0)::bigint as used,
         coalesce(sum(amount) filter (where account = 'TRUST_BANK' and d >= $1::date and kind in ('RETURN','REVERSAL')), 0)::bigint as back,
         coalesce(-sum(amount) filter (where account = 'TRUST_BANK' and d >= $1::date and kind = 'CHARGES'), 0)::bigint as charges,
         coalesce(-sum(amount) filter (where account = 'TRUST_BANK' and d >= $1::date and kind = 'REFUND'), 0)::bigint as refunded,
         coalesce(sum(amount) filter (where account = 'TRUST_BANK'), 0)::bigint as closing,
         coalesce(-sum(amount) filter (where account in ('IN_CLEARING','VOUCHERS_ISSUED')), 0)::bigint as clearing,
         coalesce(-sum(amount) filter (where account = 'UNIVERSITY_FUNDS'), 0)::bigint as available
       from m where $3::text is null or funder = $3 group by 1 order by 1`, [p.from, p.to, p.funder ?? null]),
  },
  {
    id: 'payment-status', title: 'Payment status', about: 'Every payment with its current status: successful, failed, rejected, pending, reversed or refunded.', tender: '2.5', params: ['from', 'to', 'funder', 'category', 'status', 'q'],
    statuses: ['Successful', 'Pending', 'Failed', 'Rejected', 'Reversed', 'Refunded'],
    columns: [c('ref', 'Instruction', 'text', 'Unique instruction reference from the University'), c('batch', 'Batch', 'text', 'PayStue batch number'), c('student_no', 'Student', 'text', 'Student number'), c('student', 'Student name', 'text', 'Student full name'),
      c('payee', 'Paid to', 'text', 'Beneficiary that receives the money'), c('category', 'Category', 'text', 'Allowance category'), c('funder', 'Funder', 'text', 'Funder pool code'), c('period', 'Period', 'text', 'Month the allowance is for'),
      c('amount', 'Amount', 'money', 'Rand amount'), c('status', 'Status', 'text', 'Current status'), c('reason', 'Reason', 'text', 'Reason for the current status'), c('created', 'Received', 'datetime', 'When the instruction was received'),
      c('settled', 'Settled', 'datetime', 'When the money reached the beneficiary bank'), c('rail_ref', 'Bank reference', 'text', 'Reference on the beneficiary statement')],
    run: (q, p) => q.all(
      `select p.instruction_ref as ref, b.batch_no as batch, s.external_no as student_no, s.name as student, y.name as payee, p.category, p.funder, p.period, p.amount, ${PAY_STATUS} as status, p.status_reason as reason, p.created_at as created, p.settled_at as settled, p.rail_ref
       from payments p join batches b on b.id = p.batch_id join beneficiaries s on s.id = p.student_id join beneficiaries y on y.id = p.payee_id
       where ${day('p.created_at')} and ($3::text is null or p.funder = $3) and ($4::text is null or p.category = $4) and ($5::text is null or ${PAY_STATUS} = $5)
         and ($6::text is null or p.instruction_ref ilike '%' || $6 || '%' or s.external_no ilike $6 || '%' or s.name ilike '%' || $6 || '%' or y.name ilike '%' || $6 || '%') order by p.id desc`,
      [p.from, p.to, p.funder ?? null, p.category ?? null, p.status ?? null, p.q || null]).then((rows) => rows.map((r) => ({ ...r, reason: reasonText(r.reason) }))),
  },
  {
    id: 'status-summary', title: 'Payment status summary', about: 'Counts and values by status and category.', tender: '2.5', params: ['from', 'to', 'funder'],
    columns: [c('category', 'Category', 'text', 'Allowance category'), c('status', 'Status', 'text', 'Current status'), c('count', 'Payments', 'int', 'Number of payments'), c('amount', 'Amount', 'money', 'Total value')],
    run: (q, p) => q.all(`select p.category, ${PAY_STATUS} as status, count(*) as count, sum(p.amount)::bigint as amount from payments p where ${day('p.created_at')} and ($3::text is null or p.funder = $3) group by 1, 2 order by 1, 2`, [p.from, p.to, p.funder ?? null]),
  },
  {
    id: 'duplicates', title: 'Duplicate check', about: 'Duplicate files, reused instruction references and repeat payments to the same beneficiary, with what happened to each.', tender: '2.4', params: ['from', 'to'],
    columns: [c('at', 'Detected', 'datetime', 'When the control fired'), c('level', 'Level', 'text', 'File, instruction or payment'), c('reference', 'Reference', 'text', 'File or instruction stopped'), c('beneficiary', 'Student', 'text', 'Student number'),
      c('category', 'Category', 'text', 'Allowance category'), c('period', 'Period', 'text', 'Allowance month'), c('amount', 'Amount', 'money', 'Value stopped'), c('detail', 'What matched', 'text', 'The earlier item it duplicates'), c('outcome', 'Outcome', 'text', 'Current outcome'), c('decided_by', 'Decided by', 'text', 'Who resolved it'), c('note', 'Reason given', 'text', 'Reason recorded')],
    run: (q, p) => q.all(
      `select f.received_at as at, 'File' as level, f.file_ref as reference, null as beneficiary, null as category, null as period, f.control_total as amount, f.reason as detail, 'File refused' as outcome, 'PayStue engine' as decided_by, null as note
         from files f where f.reason like 'DUPLICATE_FILE%' and ${day('f.received_at')}
       union all select f.received_at, 'Instruction', e.reference, null, null, null, null, e.message || ' (file ' || f.file_ref || ')', 'Record refused', 'PayStue engine', null from file_line_errors e join files f on f.id = e.file_id where e.code = 'DUPLICATE_REF' and ${day('f.received_at')}
       union all select x.raised_at, 'Payment', p.instruction_ref, s.external_no, p.category, p.period, p.amount, x.detail, case x.status when 'OPEN' then 'Held, awaiting decision' when 'RELEASED' then 'Released with reason' when 'REJECTED' then 'Rejected' else 'Cleared' end, x.resolved_by, x.note
         from exceptions x join payments p on p.id = x.payment_id join beneficiaries s on s.id = p.student_id where x.rule in ('DUPLICATE_PAYMENT','DUPLICATE_PERSON') and ${day('x.raised_at')}
       order by 1 desc`, [p.from, p.to]),
  },
  {
    id: 'verification', title: 'Bank account verification', about: 'Every verification with each individual test and the outcome.', tender: '2.3', params: ['from', 'to', 'status', 'q'], statuses: ['VERIFIED', 'FAILED', 'UNAVAILABLE'],
    columns: [c('at', 'Checked', 'datetime', 'When the check completed'), c('type', 'Type', 'text', 'Student, provider or institution'), c('no', 'Number', 'text', 'Student or provider number'), c('name', 'Name', 'text', 'Beneficiary name'), c('bank', 'Bank', 'text', 'Bank name'), c('last4', 'Account ends', 'text', 'Last four digits of the account'),
      c('found', 'Found', 'bool', 'Account exists at the bank'), c('id_match', 'ID match', 'bool', 'Account belongs to the ID or registration number'), c('name_match', 'Name match', 'bool', 'Holder name agrees'), c('open', 'Open', 'bool', 'Account is open'), c('credits', 'Accepts credits', 'bool', 'Account can receive EFT credits'),
      c('outcome', 'Outcome', 'text', 'VERIFIED accounts can be paid'), c('reason', 'Reason', 'text', 'Why the check failed'), c('ref', 'Service reference', 'text', 'Reference from the verification service')],
    run: (q, p) => q.all(
      `select v.completed_at as at, initcap(b.kind) as type, b.external_no as no, b.name, a.bank_name as bank, a.last4, v.account_found as found, v.id_match, v.name_match, v.account_open as open, v.accepts_credits as credits, v.outcome, v.reason, v.provider_ref as ref
       from account_verifications v join bank_accounts a on a.id = v.bank_account_id join beneficiaries b on b.id = a.beneficiary_id
       where ${day('v.completed_at')} and ($3::text is null or v.outcome = $3) and ($4::text is null or b.external_no ilike $4 || '%' or b.name ilike '%' || $4 || '%') order by v.id desc`, [p.from, p.to, p.status ?? null, p.q || null]),
  },
  {
    id: 'exceptions', title: 'Exceptions', about: 'Payments stopped by a control, by rule, with resolution and time taken.', tender: '2.4, 2.5, 4.2', params: ['from', 'to', 'status'], statuses: ['OPEN', 'RELEASED', 'REJECTED', 'FIXED'],
    columns: [c('raised', 'Raised', 'datetime', 'When the control fired'), c('rule', 'Control', 'text', 'Which control stopped the payment'), c('severity', 'Type', 'text', 'BLOCK cannot be overridden, REVIEW can be released with a reason'), c('ref', 'Instruction', 'text', 'Instruction reference'), c('student_no', 'Student', 'text', 'Student number'), c('payee', 'Payee', 'text', 'Beneficiary'),
      c('category', 'Category', 'text', 'Allowance category'), c('amount', 'Amount', 'money', 'Rand amount'), c('detail', 'Detail', 'text', 'What was found'), c('status', 'Status', 'text', 'Current state'), c('by', 'Resolved by', 'text', 'Who resolved it'), c('hours', 'Hours open', 'number', 'Hours from raised to resolved'), c('note', 'Reason given', 'text', 'Reason recorded')],
    run: async (q, p) => (await q.all(
      `select x.raised_at as raised, x.rule, x.severity, p.instruction_ref as ref, s.external_no as student_no, y.name as payee, p.category, p.amount, x.detail, x.status, x.resolved_by as by, round((extract(epoch from x.resolved_at - x.raised_at) / 3600)::numeric, 1)::float8 as hours, x.note
       from exceptions x join payments p on p.id = x.payment_id join beneficiaries s on s.id = p.student_id join beneficiaries y on y.id = p.payee_id where ${day('x.raised_at')} and ($3::text is null or x.status = $3) order by x.id desc`, [p.from, p.to, p.status ?? null]))
      .map((r) => ({ ...r, rule: RULES[r.rule as keyof typeof RULES]?.title ?? r.rule })),
  },
  {
    id: 'drilldown', title: 'Ledger drill-down', about: 'Every ledger line behind a reconciliation total, traceable to a payment and a bank statement reference.', tender: '3.2', params: ['from', 'to', 'funder', 'q'],
    columns: [c('date', 'Date', 'date', 'Accounting date'), c('journal', 'Journal', 'int', 'Journal number'), c('kind', 'Type', 'text', 'Type of movement'), c('account', 'Account', 'text', 'Ledger account'), c('funder', 'Funder', 'text', 'Funder pool code'), c('debit', 'Debit', 'money', 'Debit amount'), c('credit', 'Credit', 'money', 'Credit amount'),
      c('instruction', 'Instruction', 'text', 'Instruction reference'), c('payee', 'Payee', 'text', 'Beneficiary'), c('bank_ref', 'Bank statement reference', 'text', 'Reference on the trust account statement'), c('by', 'Posted by', 'text', 'Who or what posted it')],
    run: (q, p) => q.all(
      `select j.effective_date as date, j.id as journal, j.kind, e.account, e.funder, nullif(greatest(e.amount, 0), 0)::bigint as debit, nullif(greatest(-e.amount, 0), 0)::bigint as credit, p.instruction_ref as instruction, y.name as payee, j.bank_ref, j.created_by as by
       from ledger_entries e join journals j on j.id = e.journal_id left join payments p on p.id = e.payment_id left join beneficiaries y on y.id = p.payee_id
       where j.effective_date between $1 and $2 and ($3::text is null or e.funder = $3) and ($4::text is null or p.instruction_ref ilike '%' || $4 || '%' or j.bank_ref ilike '%' || $4 || '%') order by e.id`, [p.from, p.to, p.funder ?? null, p.q || null]),
  },
  {
    id: 'peak', title: 'Processing volume and performance', about: 'Records, value and processing time for each batch and stage, measured by the engine.', tender: '2.6', params: ['from', 'to'],
    columns: [c('at', 'When', 'datetime', 'When the stage ran'), c('batch', 'Batch', 'text', 'Batch number'), c('stage', 'Stage', 'text', 'Processing stage'), c('records', 'Records', 'int', 'Records processed'), c('amount', 'Value', 'money', 'Value processed'), c('seconds', 'Seconds', 'number', 'Elapsed time'), c('rate', 'Records per second', 'int', 'Throughput')],
    run: (q, p) => q.all(`select m.started_at as at, b.batch_no as batch, m.stage, m.records, m.amount, round(m.duration_ms / 1000.0, 2)::float8 as seconds, round(m.records * 1000.0 / m.duration_ms)::int as rate from processing_metrics m left join batches b on b.id = m.batch_id where ${day('m.started_at')} order by m.records desc, m.id`, [p.from, p.to]),
  },
  {
    id: 'service-levels', title: 'Service levels', about: 'Measured performance against the agreed targets.', tender: 'S201 availability and support', params: ['from', 'to'],
    columns: [c('measure', 'Measure', 'text', 'Service level'), c('target', 'Target', 'text', 'Agreed target'), c('actual', 'Actual', 'text', 'Measured result'), c('events', 'Measured on', 'int', 'Number of events measured'), c('met', 'Met', 'bool', 'Target met')],
    run: serviceLevels,
  },
  {
    id: 'charges', title: 'Charge calculation', about: 'Every chargeable event behind the invoices, with the rate applied. Students are never charged.', tender: 'S201 invoices; C2.2', params: ['from', 'to'],
    columns: [c('at', 'Date', 'datetime', 'When the event happened'), c('schedule', 'Schedule', 'text', 'Pricing schedule line'), c('item', 'Item', 'text', 'Fee item'), c('reference', 'Reference', 'text', 'Payment, account or message charged for'), c('charged_to', 'Charged to', 'text', 'University or accommodation provider'), c('provider', 'Provider', 'text', 'Provider, when charged to a provider'), c('rate', 'Rate incl. VAT', 'money', 'Fixed rate per event')],
    run: async (q, p) => (await q.all(`select c.*, b.name as provider from (${CHARGE_ROWS}) c left join beneficiaries b on b.id = c.provider_id order by c.at`, [p.from, p.to]))
      .map((r) => ({ ...r, schedule: FEE_ITEMS[r.item].schedule, item: FEE_ITEMS[r.item].label, charged_to: r.provider_id ? 'Provider' : 'University' })),
  },
  {
    id: 'providers', title: 'Accommodation provider payments', about: 'Paid per provider and month, against accredited capacity.', tender: '2.7', params: ['from', 'to', 'funder'],
    columns: [c('no', 'Provider', 'text', 'Provider number'), c('name', 'Name', 'text', 'Provider name'), c('period', 'Period', 'text', 'Month'), c('students', 'Students', 'int', 'Students paid for'), c('capacity', 'Accredited beds', 'int', 'Accredited capacity'), c('amount', 'Paid', 'money', 'Amount settled')],
    run: (q, p) => q.all(`select y.external_no as no, y.name, p.period, count(distinct p.student_id) as students, y.capacity, sum(p.amount)::bigint as amount from payments p join beneficiaries y on y.id = p.payee_id
      where y.kind = 'PROVIDER' and p.status = 'PAID' and ${day('p.settled_at')} and ($3::text is null or p.funder = $3) group by 1, 2, 3, 5 order by 3 desc, 2`, [p.from, p.to, p.funder ?? null]),
  },
  {
    id: 'audit', title: 'Audit trail', about: 'Who did what and when. Each record is chained to the one before it.', tender: '3.2', params: ['from', 'to', 'q'],
    columns: [c('id', 'No.', 'int', 'Sequence number'), c('at', 'When', 'datetime', 'Time of the action'), c('actor', 'Who', 'text', 'User or system'), c('role', 'Role', 'text', 'Role at the time'), c('ip', 'IP address', 'text', 'Source address'), c('action', 'Action', 'text', 'What was done'), c('entity', 'Record type', 'text', 'Type of record'), c('entity_id', 'Record', 'text', 'Record identifier'), c('detail', 'Detail', 'text', 'Values recorded'), c('hash', 'Hash', 'text', 'SHA-256 chained to the previous record')],
    run: (q, p) => q.all(`select id, at, actor, role, ip, action, entity, entity_id, detail, hash from audit_log where ${day('at')} and ($3::text is null or actor ilike '%' || $3 || '%' or action ilike '%' || $3 || '%' or detail ilike '%' || $3 || '%' or entity_id = $3) order by id desc`, [p.from, p.to, p.q || null]),
  },
];
export const reportById = (id: string) => REPORTS.find((r) => r.id === id);

async function serviceLevels(q: Q, p: ReportParams): Promise<Row[]> {
  const { sla } = await getSettings(q), a = [p.from, p.to];
  const ack = await q.one(`select count(*) as n, count(*) filter (where acknowledged_at <= received_at + make_interval(mins => $3::int)) as ok, max(extract(epoch from acknowledged_at - received_at)) as worst from files where direction = 'IN' and ${day('received_at')}`, [...a, sla.ackMinutes]);
  const pay = await q.one(`select count(*) as n, count(*) filter (where settled_at <= released_at + make_interval(hours => $3::int)) as ok, percentile_cont(0.5) within group (order by extract(epoch from settled_at - released_at) / 3600) as median from payments where method = 'EFT' and settled_at is not null and ${day('settled_at')}`, [...a, sla.payHours]);
  const first = await q.one(`select count(*) as n, count(*) filter (where first_response_at <= respond_by) as ok from tickets where ${day('created_at')} and (first_response_at is not null or respond_by < now())`, a);
  const fix = await q.one(`select count(*) as n, count(*) filter (where resolved_at <= resolve_by) as ok from tickets where ${day('created_at')} and (resolved_at is not null or resolve_by < now())`, a);
  const up = await q.one(`select count(*) as seen, coalesce(extract(epoch from max(minute) - min(minute)) / 60 + 1, 0)::int as expected from uptime_minutes where ${day('minute')}`, a);
  const inc = await q.one(`select count(*) as n, count(*) filter (where university_notified_at <= notify_by) as ok from incidents where type in ('DATA_BREACH','FRAUD') and ${day('detected_at')} and (university_notified_at is not null or notify_by < now())`, a);
  const pct = (ok: number, n: number) => (n ? `${((ok / n) * 100).toFixed(ok === n ? 0 : 2)}%` : 'No events');
  const row = (measure: string, target: string, ok: number, n: number, extra = '') => ({ measure, target, actual: pct(ok, n) + (n && extra ? `, ${extra}` : ''), events: n, met: n ? ok === n : null });
  const avail = up.expected ? (up.seen / up.expected) * 100 : null;
  return [
    row('File acknowledged', `Within ${sla.ackMinutes} minutes`, ack.ok, ack.n, `slowest ${Number(ack.worst ?? 0).toFixed(1)} s`),
    row('Release to beneficiary bank', `Within ${sla.payHours} hours`, pay.ok, pay.n, `median ${Number(pay.median ?? 0).toFixed(1)} h`),
    row('First response to a query', 'By priority', first.ok, first.n),
    row('Query resolved', 'By priority', fix.ok, fix.n),
    row('Fraud and data incidents reported to the University', `Within ${sla.breachNotifyHours} hours`, inc.ok, inc.n),
    { measure: 'Engine availability', target: `${sla.availabilityPct}%`, actual: avail === null ? 'No events' : `${avail.toFixed(2)}%`, events: up.expected, met: avail === null ? null : avail >= sla.availabilityPct },
  ];
}

/** One beneficiary's payment history: a student's statement, or a provider's remittance advice. */
export async function statement(q: Q, beneficiaryId: string, from: string, to: string) {
  const who = await q.first(`select b.id, b.kind, b.external_no, b.name, b.cell, b.payout_method, a.bank_name, a.last4 from beneficiaries b left join bank_accounts a on a.beneficiary_id = b.id and a.is_current where b.id = $1`, [beneficiaryId]);
  if (!who) return null;
  const rows = await q.all(
    `select p.id, p.instruction_ref, p.category, p.funder, p.period, p.amount, p.status, p.status_reason, p.released_at, p.settled_at, p.rail_ref, p.created_at, p.method, y.name as payee, y.kind as payee_kind, s.external_no as student_no, s.name as student_name, a.bank_name, a.last4, b.batch_no
     from payments p join batches b on b.id = p.batch_id join beneficiaries y on y.id = p.payee_id join beneficiaries s on s.id = p.student_id left join bank_accounts a on a.id = p.bank_account_id
     where (p.student_id = $1 or p.payee_id = $1) and coalesce(p.settled_at, p.status_at)::date between $2 and $3 order by coalesce(p.settled_at, p.status_at) desc, p.id desc`, [beneficiaryId, from, to]);
  const paid = rows.filter((r) => r.status === 'PAID');
  return { who, from, to, rows, paidCount: paid.length, paidTotal: paid.reduce((n, r) => n + r.amount, 0) };
}
