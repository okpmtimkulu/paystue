/**
 * Volume test for tender item 2.6. Runs a month at UNIVEN's stated volumes, plus the yearly books run and one payment above
 * R100 million, through the same code a live file takes: decrypt, check signature, validate, control checks, approve, release,
 * bank file, bank results, status files and reconciliation.
 *
 *   npm run bench                                       embedded database
 *   BENCH_PG=postgres://user@host:5432/postgres npm run bench   a throwaway database on a real server
 *   BENCH_SCALE=0.1 npm run bench                       a tenth of the volume
 *
 * These are test figures on one machine with a simulated bank. They are not production statistics.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'paystue-bench-'));
Object.assign(process.env, { DATA_DIR: dir, APP_ENV: 'test' });
delete process.env.DATABASE_URL;
const { openDb } = await import('../server/db/index.ts');
const { simulatedAvs } = await import('../server/adapters/avs.ts');
const { simulatedRail } = await import('../server/adapters/rail.ts');
const { simulatedGateway } = await import('../server/domain/notify.ts');
const { generateKeys, seal } = await import('../server/h2h/pgp.ts');
const { receiveFile } = await import('../server/h2h/gateway.ts');
const { contentHash, decideBatch, resolveException } = await import('../server/domain/batches.ts');
const { captureAccount, saveBeneficiary, verifyAccounts } = await import('../server/domain/beneficiaries.ts');
const { adviseDeposit } = await import('../server/domain/settlement.ts');
const { prepareRecon } = await import('../server/domain/recon.ts');
const { startSession } = await import('../server/domain/access.ts');
const { buildApp, COOKIE } = await import('../server/app.ts');
const { tick } = await import('../server/jobs.ts');
const { workbook } = await import('../server/render/xlsx.ts');
const { reportById } = await import('../server/domain/reports.ts');
const { addDays, luhn, plainAmount, rand, zaDate } = await import('../server/lib/util.ts');

const SCALE = Number(process.env.BENCH_SCALE ?? 1), n = (x: number) => Math.max(1, Math.round(x * SCALE));
const STUDENTS = n(12_500), RENT = n(5_000), BOOKS = n(12_000), PROVIDERS = 50;

let drop = async () => {}, db: Awaited<ReturnType<typeof openDb>>;
if (process.env.BENCH_PG) {
  const pg = (await import('pg')).default, name = `bench_${process.pid}`, url = new URL(process.env.BENCH_PG);
  const run = async (sql: string) => { const c = new pg.Client(process.env.BENCH_PG); await c.connect(); await c.query(sql); await c.end(); };
  await run(`create database ${name}`);
  url.pathname = `/${name}`; db = await openDb({ url: url.toString() }); drop = () => run(`drop database ${name} with (force)`);
} else db = await openDb({ memory: true });

const steps: { step: string; records: number; amount: number; seconds: number; rate: number }[] = [];
const time = async <T>(step: string, records: number, amount: number, fn: () => Promise<T>): Promise<T> => {
  const t = performance.now(), out = await fn(), seconds = (performance.now() - t) / 1000;
  steps.push({ step, records, amount, seconds, rate: Math.round(records / seconds) });
  console.log(`${step.padEnd(58)} ${String(records).padStart(6)} records ${seconds.toFixed(2).padStart(7)} s ${String(Math.round(records / seconds)).padStart(6)}/s`);
  return out;
};
const check = (ok: boolean, what: string) => { if (!ok) throw new Error(`Volume test failed: ${what}`); };

try {
  await generateKeys(true);
  const sv = { db, avs: simulatedAvs, rail: simulatedRail({ settleSeconds: 0, returnSeconds: 0 }), gateway: simulatedGateway };
  const staff = Object.fromEntries(await Promise.all([['maker', 'univ_maker'], ['app1', 'univ_approver'], ['app2', 'univ_approver'], ['ops', 'psp_ops']].map(async ([k, role]) =>
    [k, { id: (await db.one(`insert into users (email, name, role, status) values ($1,$2,$3,'ACTIVE') returning id`, [`${k}@bench.example`, `Bench ${k}`, role])).id as string, name: `Bench ${k}`, role }])));
  await db.query(`insert into funders (code, name) values ('NSFAS', 'National Student Financial Aid Scheme')`);
  const today = zaDate(), month = today.slice(0, 7), pad = (v: number, w: number) => String(v).padStart(w, '0');
  const send = async (ref: string, body: string[], total: number, type = 'PAYINS') => {
    const text = [`H|PAYSTUE|1.0|${type}|UNIVEN|${ref}|${new Date().toISOString()}|${type === 'PAYINS' ? today : ''}|Volume test`, ...body, `T|${body.length}|${plainAmount(total)}`].join('\r\n') + '\r\n';
    const sealed = Buffer.from(await seal(text, 'university', 'paystue'));
    const r = await time(`Receive, decrypt and check ${ref}`, body.length, total, () => receiveFile(db, simulatedAvs, sealed, { channel: 'SFTP', fileName: `${ref}.pgp`, actor: { id: null, name: 'ITS (SFTP)', role: 'machine' } }));
    check(r.accepted && !r.rejectedLines, `${ref}: ${r.reason ?? `${r.rejectedLines} lines rejected`}`);
    return r.batchId!;
  };
  const engine = async () => { const f = await tick(sv); if (f.length) throw f[0].error; };

  /* people */
  const idNo = (i: number) => { const b = `0${i % 7}${pad(1 + (i % 12), 2)}${pad(1 + (i % 28), 2)}${pad(i % 10_000, 4)}08`; return b + luhn(b); };
  const master = [
    ...Array.from({ length: PROVIDERS }, (_, i) => ['A', 0, `P${pad(i, 3)}`, `2019/${pad(100_000 + i, 6)}/07`, `Residence ${i}`, `0820${pad(i, 6)}`, '', 'Y', addDays(today, 365), 500, '470010', `2${pad(i, 6)}200`, 'TRANSACTION', `Residence ${i}`]),
    ...Array.from({ length: STUDENTS }, (_, i) => ['S', 0, `9${pad(i, 7)}`, idNo(i), `Student ${i}`, `0830${pad(i, 6)}`, '', 'Y', 'EFT', '470010', `1${pad(i, 6)}100`, 'TRANSACTION', `Student ${i}`]),
  ].map((f, i) => { f[1] = i + 1; return f.join('|'); });
  await send('MASTER', master, 0, 'BENMAST');
  const left = (await db.one(`select count(*) as n from bank_accounts where status = 'UNVERIFIED'`)).n;
  if (left) await time('Verify the remaining bank accounts', left, 0, async () => { while ((await verifyAccounts(db, simulatedAvs)).length); });
  check((await db.one(`select count(*) as n from bank_accounts where status = 'VERIFIED'`)).n === master.length, 'all accounts verified');
  const feeId = await saveBeneficiary(db, { kind: 'INSTITUTION', no: 'FEES', name: 'University fee account' } as any);
  await captureAccount(db, staff.ops, feeId, { branch: '051001', account: '330200451', holder: 'University fee account' }, 'CONSOLE');
  await verifyAccounts(db, simulatedAvs);

  /* one peak day: meals, accommodation, books and one very large payment in the same file as small ones */
  const s = (i: number) => `9${pad(i, 7)}`, p = (i: number, ref: string, cat: string, payee: string, amount: string) => ['P', i + 1, ref, cat, 'NSFAS', s(i), payee, month, amount, '', ''].join('|');
  const BIG = 10_500_000_000, meals = STUDENTS * 165_000, rent = RENT * 450_000, books = BOOKS * 546_000, total = meals + rent + books + BIG, payments = STUDENTS + RENT + BOOKS + 1;
  await adviseDeposit(db, staff.maker, { funder: 'NSFAS', amount: total, valueDate: addDays(today, -5), bankReference: 'BENCH DEPOSIT' });
  await engine();
  const batches = [
    await send('MEALS', Array.from({ length: STUDENTS }, (_, i) => p(i, `BM-${pad(i, 6)}`, 'MEAL', s(i), '1650.00')), meals),
    await send('ACCOMMODATION', Array.from({ length: RENT }, (_, i) => p(i, `BA-${pad(i, 6)}`, 'ACCOMMODATION', `P${pad(i % PROVIDERS, 3)}`, '4500.00')), rent),
    await send('BOOKS-AND-R105M', [...Array.from({ length: BOOKS }, (_, i) => p(i, `BB-${pad(i, 6)}`, 'BOOKS', s(i), '5460.00')), ['P', BOOKS + 1, 'BF-000000', 'TUITION', 'NSFAS', s(0), 'FEES', month, plainAmount(BIG), '', ''].join('|')], books + BIG),
  ];
  const held = await db.all(`select id, rule from exceptions where status = 'OPEN'`);
  check(held.length === 1 && held[0].rule === 'OVER_LIMIT', `only the R105 million payment is held, got ${JSON.stringify(held.slice(0, 3))}`);
  await resolveException(db, staff.ops, held[0].id, 'RELEASE', 'Bulk tuition payment confirmed with the University');
  await time('Two people approve each batch', payments, total, async () => { for (const b of batches) for (const a of [staff.app1, staff.app2]) await decideBatch(db, a, b, 'APPROVE', (await contentHash(db, b)).hash, ''); });
  await time('Release, bank files, settle, ledger, SMS, status files', payments, total, async () => {
    for (let i = 0; i < 40; i++) { await engine(); if (!(await db.one(`select count(*) as n from payments where status <> 'PAID'`)).n && !(await db.one(`select count(*) as n from notifications where status = 'QUEUED'`)).n) break; }
  });
  const done = await db.one(`select count(*) as n, sum(amount)::bigint as amount from payments where status = 'PAID'`);
  check(done.n === payments && done.amount === total, `every payment is paid to the cent, got ${done.n} and ${done.amount}`);
  const recon = await time('Prepare the monthly reconciliation', payments, total, () => prepareRecon(db, staff.ops, 'MONTHLY', month)) as any;
  const figures = (await db.one('select figures from reconciliations where id = $1', [recon.id ?? recon])).figures;
  check(figures.checks ? figures.checks.every((c: any) => c.ok) : true, 'reconciliation checks');

  /* screens and reports with the full month loaded */
  const app = await buildApp(sv), cookie = await startSession(db, { userId: staff.app1.id }, '127.0.0.1', 'bench');
  const reads: { page: string; median: number; slowest: number }[] = [];
  for (const [page, url] of [['Overview', `/api/overview?period=${month}`], ['Payment list', '/api/payments'], ['Search by name', '/api/payments?q=Student%201234'], ['Batch detail', `/api/batches/${batches[0]}`], ['Funding', '/api/funding'], [`Status report, ${payments} rows, CSV`, `/api/reports/payment-status?from=${today}&to=${today}&format=csv`]]) {
    const ms: number[] = [];
    for (let i = 0; i < (url.includes('csv') ? 3 : 15); i++) { const t = performance.now(), r = await app.inject({ url, cookies: { [COOKIE]: cookie } }); check(r.statusCode === 200, `${url}: ${r.statusCode} ${r.body.slice(0, 200)}`); ms.push(performance.now() - t); }
    ms.sort((a, b) => a - b); reads.push({ page, median: Math.round(ms[ms.length >> 1]), slowest: Math.round(ms.at(-1)!) });
  }
  console.table(reads);
  await app.close();

  const seconds = steps.filter((x) => x.step !== 'Receive, decrypt and check MASTER' && !x.step.startsWith('Verify')).reduce((a, x) => a + x.seconds, 0);
  const engineName = db.engine === 'postgres' ? (await db.one('select version() as v')).v.split(' on ')[0] : 'embedded PostgreSQL (PGlite)';
  const notes = [`TEST RESULT, NOT PRODUCTION STATISTICS. Synthetic people, simulated bank. Run ${today}.`, `${engineName}, Node ${process.version}, ${cpus().length} CPU cores, ${Math.round(totalmem() / 2 ** 30)} GB memory, one machine.`,
    `${payments.toLocaleString('en-US').replaceAll(',', ' ')} payments worth ${rand(total)} went from sealed file to settled and reconciled in ${seconds.toFixed(1)} seconds of processing, waiting for a real bank excluded.`];
  console.log(`\n${notes.join('\n')}`);
  if (!process.argv.includes('--dry')) {
    const out = join(import.meta.dirname, '../evidence/2.6-peak-volume'); mkdirSync(out, { recursive: true });
    const peak = reportById('peak')!;
    writeFileSync(join(out, 'volume-test.xlsx'), await workbook([
      { name: 'Volume test', notes, columns: [{ key: 'step', label: 'Step', type: 'text', about: 'Part of the process that was timed' }, { key: 'records', label: 'Records', type: 'int', about: 'Records processed' }, { key: 'amount', label: 'Value', type: 'money', about: 'Rand value processed' }, { key: 'seconds', label: 'Seconds', type: 'number', about: 'Elapsed time' }, { key: 'rate', label: 'Records per second', type: 'int', about: 'Records divided by seconds' }], rows: steps },
      { name: 'Screens under load', columns: [{ key: 'page', label: 'Screen or report', type: 'text', about: 'What was opened with the full month loaded' }, { key: 'median', label: 'Median ms', type: 'int', about: 'Typical response time in milliseconds' }, { key: 'slowest', label: 'Slowest ms', type: 'int', about: 'Slowest response in milliseconds' }], rows: reads },
      { name: 'Engine measurements', columns: peak.columns, rows: await peak.run(db, { from: today, to: today }) },
    ]));
    writeFileSync(join(out, 'volume-test.json'), JSON.stringify({ notes, steps, reads }, null, 2) + '\n');
  }
} finally { await db.close(); await drop(); rmSync(dir, { recursive: true, force: true }); }
