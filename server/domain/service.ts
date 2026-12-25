import type { Db, Q } from '../db/index.ts';
import { bad, clock, conflict, missing } from '../lib/util.ts';
import { audit, type Actor } from './audit.ts';
import { getSettings } from './settings.ts';

export const TOPICS: Record<string, { label: string; priority: 'HIGH' | 'NORMAL' | 'LOW' }> = {
  PAYMENT_NOT_RECEIVED: { label: 'I did not receive a payment', priority: 'HIGH' }, VOUCHER: { label: 'Cash voucher problem', priority: 'HIGH' }, ACCOUNT_ACCESS: { label: 'I cannot use my account', priority: 'HIGH' },
  BANK_DETAILS: { label: 'Bank details', priority: 'NORMAL' }, AMOUNT_QUERY: { label: 'The amount looks wrong', priority: 'NORMAL' }, INTEGRATION: { label: 'ITS file or link', priority: 'HIGH' }, OTHER: { label: 'Something else', priority: 'LOW' },
};

export async function openTicket(db: Db, by: { beneficiaryId?: string; name: string; staff: boolean }, i: { topic: string; subject: string; body: string; paymentId?: number }) {
  const t = TOPICS[i.topic];
  if (!t) throw bad('Choose a topic');
  return db.tx(async (q) => {
    const [respond, resolve] = (await getSettings(q)).sla.ticket[t.priority], now = clock.now();
    const { n } = await q.one(`select nextval('ticket_seq') as n`);
    const row = await q.one<{ id: string; ticket_no: string }>(
      `insert into tickets (ticket_no, beneficiary_id, raised_by, topic, subject, priority, payment_id, created_at, respond_by, resolve_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id, ticket_no`,
      [`Q-${String(n).padStart(5, '0')}`, by.beneficiaryId ?? null, by.name, i.topic, i.subject.trim() || t.label, t.priority, i.paymentId ?? null, now, new Date(now.getTime() + respond * 3600_000), new Date(now.getTime() + resolve * 3600_000)]);
    await q.query('insert into ticket_messages (ticket_id, author, from_staff, body, at) values ($1,$2,$3,$4,$5)', [row.id, by.name, by.staff, i.body.trim(), now]);
    return row;
  });
}
export async function replyTicket(db: Db, by: { name: string; staff: boolean; beneficiaryId?: string }, id: string, body: string, resolve = false) {
  await db.tx(async (q) => {
    const t = await q.first('select * from tickets where id = $1 for update', [id]);
    if (!t || (!by.staff && t.beneficiary_id !== by.beneficiaryId)) throw missing('Query');
    if (body.trim()) await q.query('insert into ticket_messages (ticket_id, author, from_staff, body, at) values ($1,$2,$3,$4,$5)', [id, by.name, by.staff, body.trim(), clock.now()]);
    else if (!resolve) throw bad('Write a message');
    if (by.staff) await q.query(`update tickets set first_response_at = coalesce(first_response_at, $2), status = $3, resolved_at = case when $3 = 'RESOLVED' then $2::timestamptz end where id = $1`, [id, clock.now(), resolve ? 'RESOLVED' : 'WAITING']);
    else await q.query(`update tickets set status = 'OPEN', resolved_at = null where id = $1`, [id]);
  });
}

export async function logIncident(db: Db, actor: Actor, i: { type: string; severity: string; title: string; description: string; paymentsAffected?: number; valueAtRisk?: number; detectedAt?: string }) {
  return db.tx(async (q) => {
    const { sla } = await getSettings(q), at = i.detectedAt ? new Date(i.detectedAt) : clock.now(), { n } = await q.one(`select nextval('incident_seq') as n`);
    const row = await q.one(`insert into incidents (incident_no, type, severity, title, description, payments_affected, value_at_risk, detected_at, notify_by, logged_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id, incident_no`,
      [`INC-${String(n).padStart(4, '0')}`, i.type, i.severity, i.title, i.description, i.paymentsAffected ?? null, i.valueAtRisk ?? null, at, new Date(at.getTime() + sla.breachNotifyHours * 3600_000), actor.name]);
    await audit(q, actor, 'incident.logged', 'incident', row.id, { no: row.incident_no, type: i.type, severity: i.severity });
    return row;
  });
}
const STEPS = { university_notified: 'university_notified_at', regulator_notified: 'regulator_notified_at', contained: 'contained_at', closed: 'closed_at' } as const;
export type IncidentStep = keyof typeof STEPS;
export async function stepIncident(db: Db, actor: Actor, id: string, step: IncidentStep, rootCause?: string) {
  await db.tx(async (q) => {
    const r = await q.first('select * from incidents where id = $1 for update', [id]);
    if (!r) throw missing('Incident');
    if (r[STEPS[step]]) throw conflict('That step is already recorded');
    if (step === 'closed' && !(rootCause ?? '').trim()) throw bad('Record the root cause before closing');
    if (step === 'closed' && (!r.contained_at || !r.university_notified_at)) throw conflict('Contain the incident and notify the University before closing it');
    await q.query(`update incidents set ${STEPS[step]} = $2, root_cause = coalesce($3, root_cause) where id = $1`, [id, clock.now(), rootCause ?? null]);
    await audit(q, actor, `incident.${step}`, 'incident', id, { no: r.incident_no });
  });
}

/** Match a predecessor's results with ours, instruction by instruction, during a parallel run. */
export async function compareParallel(q: Q, rows: { ref: string; amount: number; status: string }[]) {
  const ours = new Map((await q.all(`select instruction_ref, amount, status from payments where instruction_ref = any($1::text[])`, [rows.map((r) => r.ref)])).map((p) => [p.instruction_ref, p]));
  const paid = (s: string) => /^(paid|success|settled)/i.test(s);
  const differences: { ref: string; issue: string; theirs: string; ours: string }[] = [];
  let matched = 0;
  for (const r of rows) {
    const o = ours.get(r.ref);
    if (!o) differences.push({ ref: r.ref, issue: 'Not in PayStue', theirs: r.status, ours: '' });
    else if (o.amount !== r.amount) differences.push({ ref: r.ref, issue: 'Amount differs', theirs: String(r.amount), ours: String(o.amount) });
    else if (paid(o.status) !== paid(r.status)) differences.push({ ref: r.ref, issue: 'Outcome differs', theirs: r.status, ours: o.status });
    else matched++;
  }
  return { compared: rows.length, matched, differences };
}
