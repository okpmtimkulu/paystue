/**
 * Writes the sample evidence the tender asks for (Quality, items 2.3 to 4.1) into evidence/, from a copy of the demo data.
 * Every file is fetched through the same routes the console uses, signed in as a University auditor. All of it is synthetic.
 *
 *   npm run evidence
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const source = resolve(process.env.DATA_DIR ?? '.data'), dir = mkdtempSync(join(tmpdir(), 'paystue-evidence-'));
if (existsSync(join(source, 'pg'))) cpSync(source, dir, { recursive: true });
Object.assign(process.env, { DATA_DIR: dir, APP_ENV: 'test' });
delete process.env.DATABASE_URL;
const { openDb } = await import('../server/db/index.ts');
const { simulatedAvs } = await import('../server/adapters/avs.ts');
const { simulatedRail } = await import('../server/adapters/rail.ts');
const { simulatedGateway } = await import('../server/domain/notify.ts');
const { buildApp, COOKIE } = await import('../server/app.ts');
const { startSession } = await import('../server/domain/access.ts');
const { prepareRecon } = await import('../server/domain/recon.ts');
const { fileText } = await import('../server/h2h/gateway.ts');
const { seed } = await import('./seed.ts');

const out = join(import.meta.dirname, '../evidence'), db = await openDb();
try {
  if (!(await db.first('select 1 from users'))) { console.log('No demo data yet, loading it first.'); await seed(db); }
  const app = await buildApp({ db, avs: simulatedAvs, rail: simulatedRail(), gateway: simulatedGateway });
  const user = (role: string) => db.one('select id, name, role from users where role = $1 order by email limit 1', [role]) as Promise<{ id: string; name: string; role: string }>;
  const cookie = await startSession(db, { userId: (await user('univ_auditor')).id }, '127.0.0.1', 'evidence');
  let files = 0;
  const write = (path: string, data: Buffer | string) => { const f = join(out, path); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, data); files++; };
  const save = async (path: string, url: string) => {
    const r = await app.inject({ url, cookies: { [COOKIE]: cookie } });
    if (r.statusCode !== 200) throw new Error(`${url}: ${r.statusCode} ${r.body.slice(0, 200)}`);
    write(path, r.rawPayload);
  };
  const report = async (path: string, id: string, from: string, to: string, formats = ['xlsx', 'csv']) => { for (const f of formats) await save(`${path}.${f}`, `/api/reports/${id}?from=${from}&to=${to}&format=${f}`); };

  await report('2.3-bank-verification/bank-verification-2026', 'verification', '2026-01-01', '2026-12-31');
  await report('2.4-duplicate-check/duplicate-check-2026', 'duplicates', '2026-01-01', '2026-12-31');
  await report('2.5-payment-status/payment-status-2026-09', 'payment-status', '2026-09-01', '2026-09-30');
  await report('2.5-payment-status/status-summary-2026', 'status-summary', '2026-01-01', '2026-12-31', ['xlsx']);
  await report('2.5-payment-status/exceptions-2026', 'exceptions', '2026-01-01', '2026-12-31', ['xlsx']);

  // Three students with different histories: accommodation too, a failed payment paid again, and cash vouchers.
  const pick = async (sql: string) => (await db.one(`select b.id, b.external_no from beneficiaries b where b.kind = 'STUDENT' and ${sql} order by b.external_no limit 1`)) as { id: string; external_no: string };
  const three: [string, string][] = [
    ['meals-and-accommodation', `b.payout_method = 'EFT' and exists (select 1 from payments p where p.student_id = b.id and p.category = 'ACCOMMODATION' and p.status = 'PAID') and not exists (select 1 from payments p where p.student_id = b.id and p.status in ('FAILED','HELD','REJECTED'))`],
    ['failed-then-paid-again', `exists (select 1 from payments p join payments r on r.reissue_of = p.id where p.student_id = b.id and r.status = 'PAID')`],
    ['cash-vouchers', `b.payout_method = 'CASH_VOUCHER' and exists (select 1 from payments p where p.student_id = b.id and p.status = 'PAID')`],
  ];
  for (const [name, sql] of three) { const s = await pick(sql); await save(`2.7-student-statements/statement-${name}.pdf`, `/api/beneficiaries/${s.id}/statement?from=2026-01-01&to=2026-12-31&format=pdf`); }

  const ops = await user('psp_ops');
  for (const m of ['2026-08', '2026-09', '2026-10']) {
    const { id } = await db.one(`select id from reconciliations where kind = 'MONTHLY' and period = $1`, [m]);
    for (const f of ['pdf', 'xlsx']) await save(`3.1-reconciliations/reconciliation-${m}.${f}`, `/api/recons/${id}/export?format=${f}`);
  }
  await prepareRecon(db, ops, 'ANNUAL', '2026');
  const { id: year } = await db.one(`select id from reconciliations where kind = 'ANNUAL' and period = '2026'`);
  for (const f of ['pdf', 'xlsx']) await save(`3.1-reconciliations/reconciliation-year-2026.${f}`, `/api/recons/${year}/export?format=${f}`);
  await report('3.2-drill-down/ledger-lines-2026-10', 'drilldown', '2026-10-01', '2026-10-31');
  await report('3.2-drill-down/audit-trail-2026-10', 'audit', '2026-10-01', '2026-10-31', ['csv']);
  await save('4.1-funds-held/funds-held-2026-10-31.pdf', '/api/funding/confirmation?asOf=2026-10-31');
  await report('4.1-funds-held/funds-by-funder-2026-10', 'funds', '2026-10-01', '2026-10-31', ['xlsx']);
  const inv = await db.one(`select id, invoice_no from invoices where period = '2026-10' and provider_id is null`);
  await save(`S201-invoice/${inv.invoice_no}.pdf`, `/api/invoices/${inv.id}/pdf`);
  await report('S201-invoice/charge-calculation-2026-10', 'charges', '2026-10-01', '2026-10-31', ['xlsx']);

  // One of each file exchanged with ITS, decrypted for reading.
  for (const [type, dirn] of [['BENMAST', 'IN'], ['PAYINS', 'IN'], ['ACK', 'OUT'], ['AVSRES', 'OUT'], ['STATUS', 'OUT'], ['RECON', 'OUT']]) {
    const f = await db.first(`select id, file_ref from files where type = $1 and direction = $2 and status not in ('REJECTED') order by record_count desc nulls last, received_at limit 1`, [type, dirn]);
    if (f) write(`S201-its-files/${type}.psv`, (await fileText(db, f.id))!.text);
  }
  await app.close();
  console.log(`${files} sample files written to evidence/`);
} finally { await db.close(); rmSync(dir, { recursive: true, force: true }); }
