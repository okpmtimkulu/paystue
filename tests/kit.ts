import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'paystue-'));
Object.assign(process.env, { DATA_DIR: dir, APP_ENV: 'test', DEMO: '1', JOBS: '0' });
delete process.env.DATABASE_URL;
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

const { openDb } = await import('../server/db/index.ts');
const { simulatedAvs } = await import('../server/adapters/avs.ts');
const { simulatedRail } = await import('../server/adapters/rail.ts');
const { simulatedGateway } = await import('../server/domain/notify.ts');
const { tick } = await import('../server/jobs.ts');
const { buildApp, COOKIE } = await import('../server/app.ts');
const { encrypt, hashPassword, newTotpSecret, totpAt, totpStep } = await import('../server/lib/crypto.ts');
const { saveBeneficiary, captureAccount, verifyAccounts } = await import('../server/domain/beneficiaries.ts');
const { SYSTEM } = await import('../server/domain/audit.ts');
const { luhn, clock, zaDate, addDays, addMonths, plainAmount } = await import('../server/lib/util.ts');
const { balances } = await import('../server/domain/ledger.ts');
type Services = import('../server/jobs.ts').Services;

export const PASSWORD = 'correct horse battery';
let passwordHash: string;

/** Embedded database by default; TEST_PG=postgres://... runs the same suite on a real server in a throwaway database. */
async function freshDb() {
  if (!process.env.TEST_PG) return { db: await openDb({ memory: true }), drop: async () => {} };
  const pg = (await import('pg')).default, name = `t_${process.pid}_${Math.random().toString(36).slice(2, 8)}`, url = new URL(process.env.TEST_PG);
  const run = async (sql: string) => { const c = new pg.Client(process.env.TEST_PG); await c.connect(); await c.query(sql); await c.end(); };
  await run(`create database ${name}`);
  url.pathname = `/${name}`;
  return { db: await openDb({ url: url.toString() }), drop: () => run(`drop database ${name} with (force)`) };
}

export async function world(opts: { fees?: boolean } = {}) {
  const { db, drop } = await freshDb();
  const services: Services = { db, avs: simulatedAvs, rail: simulatedRail({ settleSeconds: 0, returnSeconds: 0 }), gateway: simulatedGateway };
  const app = await buildApp(services);
  passwordHash ??= await hashPassword(PASSWORD);
  const secrets = new Map<string, string>(), ids = new Map<string, string>(), cookies = new Map<string, string>();
  await db.query(`insert into funders (code, name, accommodation_recipient) values ('NSFAS','National Student Financial Aid Scheme','PROVIDER'),('UNIVEN','University of Venda bursaries','PROVIDER'),('DIRECT','Funder that pays students for rent','STUDENT')`);
  const addUser = async (key: string, role: string) => {
    const secret = newTotpSecret();
    secrets.set(key, secret);
    ids.set(key, (await db.one(`insert into users (email, name, role, status, password_hash, totp_secret_enc) values ($1,$2,$3,'ACTIVE',$4,$5) returning id`, [`${key}@test.example`, `User ${key}`, role, passwordHash, encrypt(secret)])).id);
  };
  for (const [k, r] of [['maker', 'univ_maker'], ['app1', 'univ_approver'], ['app2', 'univ_approver'], ['auditor', 'univ_auditor'], ['ops', 'psp_ops'], ['admin', 'psp_admin']]) await addUser(k, r);
  if (opts.fees) for (const i of ['MEAL', 'ACCOMMODATION', 'TRANSPORT', 'BOOKS', 'TUITION', 'URGENT', 'NOTIFICATION', 'VERIFICATION', 'RETURNED', 'REVERSED_BEFORE', 'REVERSED_AFTER', 'CASH_ALTERNATIVE'])
    await db.query(`insert into fee_rates (item, rate, charged_to, effective_from, set_by) values ($1, 100, $2, '2020-01-01', 'test')`, [i, i === 'ACCOMMODATION' ? 'PROVIDER' : 'UNIVERSITY']);

  /** Codes are single-use, so tests wind the counter back to approve many times in one half-minute. */
  const code = async (key: string) => { await db.query('update users set totp_last_step = 0 where id = $1', [ids.get(key)]); return totpAt(secrets.get(key)!, totpStep()); };
  const send = async (key: string | null, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown, headers: Record<string, string> = {}, again = false): Promise<import('fastify').LightMyRequestResponse> => {
    if (key && !cookies.has(key)) {
      const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'x-paystue': '1' }, payload: { email: `${key}@test.example`, password: PASSWORD, code: await code(key) } });
      if (r.statusCode !== 200) throw new Error(`login ${key}: ${r.body}`);
      cookies.set(key, r.cookies.find((c) => c.name === COOKIE)!.value);
      await db.query('update users set totp_last_step = 0 where id = $1', [ids.get(key)]); // the caller may hold a code from this half-minute
    }
    const r = await app.inject({ method, url, payload: payload as any, headers: { 'x-paystue': '1', ...headers }, cookies: key ? { [COOKIE]: cookies.get(key)! } : {} });
    // Tests that move the clock expire sessions. Sign in again, once.
    if (r.statusCode === 401 && key && !again) { cookies.delete(key); return send(key, method, url, payload, headers, true); }
    return r;
  };
  const ok = async (key: string | null, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown, headers?: Record<string, string>) => {
    const r = await send(key, method, url, payload, headers);
    if (r.statusCode >= 300) throw new Error(`${method} ${url} as ${key}: ${r.statusCode} ${r.body}`);
    return r.json();
  };
  let seq = 0;
  const idNo = () => { const b = `0${1 + (seq % 5)}${String(1 + (seq % 12)).padStart(2, '0')}15${String(5000 + seq++).slice(-4)}08`; return b + luhn(b); };
  /** `tail` picks the simulated bank's behaviour, see docs/TESTING.md. */
  const person = async (kind: 'STUDENT' | 'PROVIDER', no: string, o: { tail?: string; account?: string; cash?: boolean; registered?: boolean; accredited?: boolean; accreditedTo?: string; capacity?: number; idNumber?: string } = {}) => {
    seq++;
    const id = await saveBeneficiary(db, { kind, no, name: `${kind === 'STUDENT' ? 'Student' : 'Residence'} ${no}`, idNumber: kind === 'STUDENT' ? o.idNumber ?? idNo() : null, regNo: '2019/123456/07', cell: `082${String(1000000 + seq).slice(-7)}`, registered: o.registered, accredited: o.accredited ?? true, accreditedTo: o.accreditedTo ?? '2099-12-31', capacity: o.capacity ?? 500, payout: o.cash ? 'CASH_VOUCHER' : 'EFT' });
    if (!o.cash) await captureAccount(db, SYSTEM, id, { branch: '470010', account: o.account ?? `1${String(20000 + seq).padStart(5, '0')}${o.tail ?? String(1000 + (seq % 8000))}`, holder: `Holder ${no}` }, 'ITS');
    await verifyAccounts(db, simulatedAvs);
    return id;
  };
  const fund = async (funder: string, rands: number, valueDate = addDays(zaDate(), -10)) => {
    const ref = `UNIVEN DEP ${seq++}`;
    await ok('maker', 'POST', '/api/funding/deposits', { funder, amount: String(rands), valueDate, bankReference: ref });
    return ref;
  };
  type Line = { ref?: string; cat?: string; funder?: string; student: string; payee?: string; period?: string; amount: number; branch?: string; account?: string };
  const payFile = (ref: string, lines: Line[], o: { date?: string } = {}) => {
    const total = lines.reduce((n, l) => n + Math.round(l.amount * 100), 0), p = zaDate().slice(0, 7);
    return [`H|PAYSTUE|1.0|PAYINS|UNIVEN|${ref}|2026-01-01T00:00:00Z|${o.date ?? zaDate()}|Test ${ref}`,
      ...lines.map((l, i) => ['P', i + 1, l.ref ?? `${ref}-${i + 1}`, l.cat ?? 'MEAL', l.funder ?? 'NSFAS', l.student, l.payee ?? l.student, l.period ?? p, plainAmount(Math.round(l.amount * 100)), l.branch ?? '', l.account ?? ''].join('|')),
      `T|${lines.length}|${plainAmount(total)}`].join('\r\n') + '\r\n';
  };
  const upload = async (text: string, name = 'f.psv') => (await send('maker', 'POST', `/api/files/upload?name=${name}`, Buffer.from(text), { 'content-type': 'text/plain' })).json();
  const approve = async (batchId: string, by = ['app1']) => {
    let out: any;
    for (const k of by) { const b = await ok(k, 'GET', `/api/batches/${batchId}`); out = await ok(k, 'POST', `/api/batches/${batchId}/decide`, { decision: 'APPROVE', contentHash: b.contentHash, code: await code(k) }); }
    return out;
  };
  const run = async () => { const f = await tick(services); if (f.length) throw f[0].error; };
  /** Upload, approve, release and settle in one go. */
  const pay = async (ref: string, lines: Line[], o: { date?: string; by?: string[] } = {}) => { const f = await upload(payFile(ref, lines, o)); await approve(f.batchId, o.by); await run(); return f.batchId as string; };
  const payment = (ref: string) => db.one('select * from payments where instruction_ref = $1', [ref]);
  /** The safeguarding equation, checked from raw balances. */
  const safe = async () => { for (const [f, b] of Object.entries(await balances(db))) if (b.trust !== b.available + b.clearing + b.vouchers) throw new Error(`Safeguarding broken for ${f}: ${JSON.stringify(b)}`); return balances(db); };
  return { db, app, services, send, ok, code, ids, person, fund, payFile, upload, approve, run, pay, payment, safe, idNo, close: async () => { await app.close(); await db.close(); await drop(); } };
}
export { clock, zaDate, addDays, addMonths };
