import type { FastifyInstance } from 'fastify';
import { Readable } from 'node:stream';
import { z } from 'zod';
import { actorOf, need, parse } from '../app.ts';
import { config } from '../config.ts';
import { countersign, inviteUser, ROLES, setUserStatus, type Role } from '../domain/access.ts';
import { audit, verifyAudit } from '../domain/audit.ts';
import { compareParallel, logIncident, openTicket, replyTicket, stepIncident, TOPICS, type IncidentStep } from '../domain/service.ts';
import { DEFAULTS, getSettings, putSetting, type Settings } from '../domain/settings.ts';
import { exportAll } from '../domain/export.ts';
import { fileText, receiveFile } from '../h2h/gateway.ts';
import { keysExist } from '../h2h/pgp.ts';
import type { Services } from '../jobs.ts';
import { idIndex, sha256, token } from '../lib/crypto.ts';
import { bad, clock, denied, missing, parseAmount, parseCsv, zaDate } from '../lib/util.ts';
import { Period } from './payments.ts';

const Id = z.object({ id: z.uuid() }), int = z.number().int();
const SettingSchemas: { [K in keyof Settings]: z.ZodType } = {
  fundingLeadDays: int.min(0).max(30), dualApprovalFrom: int.min(0), bankChangeHoldDays: int.min(0).max(60), voucherDays: int.min(1).max(180), allowPortalUpload: z.boolean(), chargesFunder: z.string().min(2),
  limits: z.object({ MEAL: int.positive(), ACCOMMODATION: int.positive(), TRANSPORT: int.positive(), BOOKS: int.positive(), TUITION: int.positive() }),
  sla: z.object({ ackMinutes: int.min(1).max(60), payHours: int.min(1).max(72), availabilityPct: z.number().min(90).max(100), breachNotifyHours: int.min(1).max(72), ticket: z.record(z.enum(['HIGH', 'NORMAL', 'LOW']), z.tuple([z.number().positive(), z.number().positive()])) }),
  contact: z.object({ name: z.string().min(2), title: z.string(), phone: z.string(), email: z.string(), hours: z.string() }),
};

export default function (app: FastifyInstance, s: Services) {
  const { db } = s;

  /* ---------- ITS files ---------- */
  app.get('/api/files', need('read'), async (r) => {
    const f = parse(z.object({ direction: z.enum(['IN', 'OUT']).optional() }), r.query);
    return {
      files: await db.all('select id, direction, type, file_ref, file_name, channel, sha256, size, status, reason, record_count, control_total, received_at, acknowledged_at, collected_at, batch_id, submitted_by from files where $1::text is null or direction = $1 order by received_at desc, direction desc limit 200', [f.direction ?? null]),
      link: { sealed: keysExist(), inbox: config.h2h.inDir, outbox: config.h2h.outDir, clients: await db.all('select id, name, scope, allowed_ips, active from api_clients order by id') },
      runs: await db.all('select id, name, period, compared, matched, created_by, created_at, result from parallel_runs order by created_at desc limit 20'),
    };
  });
  app.get('/api/files/:id', need('read'), async (r) => {
    const { id } = parse(Id, r.params), f = await fileText(db, id);
    if (!f) throw missing('File');
    const lines = f.text.split(/\r?\n/), mask = (l: string) => (l.startsWith('P|') ? l.replace(/\|(\d+)(\d{4})$/, (_m, a, b) => `|${'*'.repeat(a.length)}${b}`) : /^[SA]\|/.test(l) && !/^S\|\d+\|[^|]+\|(PAID|REJECTED|FAILED|REVERSED|REFUNDED)\|/.test(l) ? `${l.split('|').slice(0, 3).join('|')}|[personal details hidden]` : l);
    return { name: f.name, preview: lines.slice(0, 40).map(mask), more: Math.max(0, lines.length - 41), errors: await db.all('select line_no, reference, code, message from file_line_errors where file_id = $1 order by line_no limit 500', [id]) };
  });
  app.post('/api/files/upload', need('batch.create'), async (r) => {
    if (!(await getSettings(db)).allowPortalUpload) throw denied('Console upload is switched off. Files must come through the ITS link.');
    const name = z.string().max(120).default('upload.psv').parse((r.query as any).name);
    return receiveFile(db, s.avs, r.body as Buffer, { channel: 'PORTAL', fileName: name.replace(/[^\w.-]/g, '_'), actor: actorOf(r) });
  });
  app.post('/api/parallel', need('its.manage'), async (r) => {
    const f = parse(z.object({ name: z.string().trim().min(2).max(80), period: Period }), r.query), rows = parseCsv((r.body as Buffer).toString('utf8'));
    const body = (/ref/i.test(rows[0]?.[0] ?? '') ? rows.slice(1) : rows).map((c, i) => { const amount = parseAmount(c[1] ?? ''); if (!c[0] || !amount) throw bad(`Row ${i + 1}: expected reference, amount, status`); return { ref: c[0].trim(), amount, status: (c[2] ?? '').trim() }; });
    if (!body.length) throw bad('The file has no rows');
    const out = await compareParallel(db, body);
    await db.tx(async (q) => {
      await q.query('insert into parallel_runs (name, period, compared, matched, result, created_by, created_at) values ($1,$2,$3,$4,$5::jsonb,$6,$7)', [f.name, f.period, out.compared, out.matched, JSON.stringify(out.differences.slice(0, 1000)), r.session!.name, clock.now()]);
      await audit(q, actorOf(r), 'parallel.compared', 'period', f.period, { name: f.name, compared: out.compared, matched: out.matched });
    });
    return out;
  });

  /* ---------- service desk ---------- */
  app.get('/api/tickets', need('read'), async () => db.all(`select t.*, b.name as beneficiary, b.external_no, b.kind from tickets t left join beneficiaries b on b.id = t.beneficiary_id order by (t.status = 'RESOLVED'), t.resolve_by limit 200`));
  app.get('/api/tickets/:id', need('read'), async (r) => {
    const { id } = parse(Id, r.params), t = await db.first('select t.*, b.name as beneficiary, b.external_no, b.kind, p.instruction_ref from tickets t left join beneficiaries b on b.id = t.beneficiary_id left join payments p on p.id = t.payment_id where t.id = $1', [id]);
    if (!t) throw missing('Query');
    return { ...t, messages: await db.all('select author, from_staff, body, at from ticket_messages where ticket_id = $1 order by id', [id]) };
  });
  app.post('/api/tickets', need('read'), async (r) => openTicket(db, { name: r.session!.name, staff: true }, parse(z.object({ topic: z.enum(Object.keys(TOPICS) as [string, ...string[]]), subject: z.string().max(140).default(''), body: z.string().trim().min(5).max(4000) }), r.body)));
  app.post('/api/tickets/:id/reply', need('ticket.reply'), async (r) => { const b = parse(z.object({ body: z.string().max(4000).default(''), resolve: z.boolean().default(false) }), r.body); await replyTicket(db, { name: r.session!.name, staff: true }, parse(Id, r.params).id, b.body, b.resolve); return { ok: true }; });

  /* ---------- incidents ---------- */
  app.get('/api/incidents', need('read'), async () => db.all('select * from incidents order by detected_at desc limit 100'));
  app.post('/api/incidents', need('incident.write'), async (r) => logIncident(db, actorOf(r), parse(z.object({ type: z.enum(['FRAUD', 'DATA_BREACH', 'OUTAGE', 'PROCESSING_ERROR']), severity: z.enum(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']), title: z.string().trim().min(5).max(140), description: z.string().trim().min(10).max(4000), paymentsAffected: int.min(0).optional() }), r.body)));
  app.post('/api/incidents/:id/step', need('incident.write'), async (r) => { const b = parse(z.object({ step: z.enum(['university_notified', 'regulator_notified', 'contained', 'closed']), rootCause: z.string().max(2000).optional() }), r.body); await stepIncident(db, actorOf(r), parse(Id, r.params).id, b.step as IncidentStep, b.rootCause); return { ok: true }; });

  /* ---------- governance ---------- */
  app.get('/api/audit/verify', need('audit.read'), async () => verifyAudit(db));
  app.get('/api/settings', need('read'), async () => ({ settings: await getSettings(db), defaults: DEFAULTS, watchlist: (await db.one('select count(*) as n from watchlist')).n }));
  app.put('/api/settings/:key', need('settings.write'), async (r) => {
    const key = (r.params as any).key as keyof Settings, schema = SettingSchemas[key];
    if (!schema) throw missing('Setting');
    const value = schema.parse((r.body as any)?.value);
    await db.tx(async (q) => { const before = (await getSettings(q))[key]; await putSetting(q, key, value, r.session!.name); await audit(q, actorOf(r), 'setting.changed', 'setting', key, { from: before, to: value }); });
    return { ok: true };
  });
  app.post('/api/watchlist', need('settings.write'), async (r) => {
    const rows = parseCsv((r.body as Buffer).toString('utf8')).filter((c) => c[1] && !/id/i.test(c[1])).map((c) => ({ name: c[0], hash: idIndex(c[1].trim()), source: c[2]?.trim() || 'Imported list' }));
    if (!rows.length) throw bad('Expected rows of name, ID number, source');
    await db.tx(async (q) => { await q.query('insert into watchlist (name, id_number_hash, source) select l.name, l.hash, l.source from jsonb_to_recordset($1::jsonb) as l(name text, hash text, source text) on conflict (id_number_hash) do nothing', [JSON.stringify(rows)]); await audit(q, actorOf(r), 'watchlist.imported', null, null, { rows: rows.length }); });
    return { rows: rows.length };
  });

  app.get('/api/users', need('read'), async (r) => { if (!['psp_admin', 'univ_approver', 'univ_auditor'].includes(r.session!.role)) throw denied('Your role does not allow this'); return db.all('select id, email, name, role, status, sso_subject is not null as sso, totp_secret_enc is not null as mfa, last_login_at, created_by, created_at from users order by status, role, name'); });
  app.post('/api/users', need('users.write'), async (r) => inviteUser(db, actorOf(r), parse(z.object({ email: z.email(), name: z.string().trim().min(3).max(100), role: z.enum(Object.keys(ROLES) as [Role, ...Role[]]) }), r.body)));
  app.post('/api/users/:id/countersign', need('users.countersign'), async (r) => { await countersign(db, actorOf(r), parse(Id, r.params).id); return { ok: true }; });
  app.post('/api/users/:id/status', need('users.write'), async (r) => { await setUserStatus(db, actorOf(r), parse(Id, r.params).id, parse(z.object({ active: z.boolean() }), r.body).active); return { ok: true }; });
  app.post('/api/api-clients', need('settings.write'), async (r) => {
    const b = parse(z.object({ id: z.string().regex(/^[a-z0-9-]{3,30}$/), name: z.string().min(3), scope: z.enum(['ITS', 'CASH_PARTNER']), allowedIps: z.array(z.string().regex(/^[0-9a-f.:]+(\/\d{1,3})?$/i, 'must be an address or range')).min(1) }), r.body), key = `${b.id}.${token()}`;
    await db.tx(async (q) => { await q.query('insert into api_clients (id, name, scope, key_hash, allowed_ips) values ($1,$2,$3,$4,$5::text[]) on conflict (id) do update set name = excluded.name, scope = excluded.scope, key_hash = excluded.key_hash, allowed_ips = excluded.allowed_ips, active = true', [b.id, b.name, b.scope, sha256(key), b.allowedIps]); await audit(q, actorOf(r), 'api_client.issued', 'api_client', b.id, { scope: b.scope, allowedIps: b.allowedIps }); });
    return { key };
  });
  app.get('/api/export', need('export.all'), async (r, reply) => {
    await db.tx((q) => audit(q, actorOf(r), 'data.exported', null, null, { scope: 'full' }));
    return reply.type('application/zip').header('content-disposition', `attachment; filename="paystue-export-${zaDate()}.zip"`).send(Readable.from(exportAll(db)));
  });
}
