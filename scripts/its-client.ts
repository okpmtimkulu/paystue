/**
 * Reference client for the University side. Shows ICT what the unattended ITS job has to do:
 * build, encrypt and sign, send, read the acknowledgement, collect return files.
 *
 *   npm run its -- key [--cidr 10.0.0.0/8]     register a test API key (test environments)
 *   npm run its -- send instructions.csv --ref PAY-202702-MEAL --date 2027-02-02 [--sftp]
 *   npm run its -- collect [folder]
 *
 * CSV columns: ref,category,funder,student,payee,period,amount,branch,account
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { config } from '../server/config.ts';
import { buildFile } from '../server/h2h/format.ts';
import { open, seal } from '../server/h2h/pgp.ts';
import { sha256, token } from '../server/lib/crypto.ts';
import { parseAmount, parseCsv, plainAmount } from '../server/lib/util.ts';

const { positionals: [cmd, arg], values: o } = parseArgs({ allowPositionals: true, options: { ref: { type: 'string' }, date: { type: 'string' }, desc: { type: 'string', default: 'Allowance payments' }, sftp: { type: 'boolean' }, cidr: { type: 'string', default: '127.0.0.1/32' }, url: { type: 'string', default: process.env.PAYSTUE_URL ?? `http://127.0.0.1:${config.port}` } } });
const die = (m: string): never => { console.error(m); process.exit(1); };
const keyFile = join(config.dataDir, 'its-api.key');
const auth = () => ({ authorization: `Bearer ${process.env.PAYSTUE_API_KEY ?? readFileSync(keyFile, 'utf8').trim()}` });

if (cmd === 'key') {
  if (config.appEnv === 'production') die('In production an administrator issues API keys under Settings.');
  const { openDb } = await import('../server/db/index.ts'), db = await openDb(), id = `its_${token(6)}`, key = `${id}.${token()}`;
  await db.query('insert into api_clients (id, name, key_hash, scope, allowed_ips) values ($1,$2,$3,$4,$5)', [id, 'ITS test client', sha256(key), 'ITS', [o.cidr]]);
  writeFileSync(keyFile, key, { mode: 0o600 }); await db.close();
  console.log(`API key saved to ${keyFile}, accepted from ${o.cidr}`);
} else if (cmd === 'send') {
  if (!arg || !o.ref || !o.date) die('Usage: npm run its -- send file.csv --ref REFERENCE --date YYYY-MM-DD');
  const [head, ...body] = parseCsv(readFileSync(arg, 'utf8')), rows = body.map((r) => Object.fromEntries(head.map((h, i) => [h.trim().toLowerCase(), (r[i] ?? '').trim()])));
  let total = 0;
  const records = rows.map((r, i) => {
    const cents = parseAmount(r.amount) ?? die(`Row ${i + 1}: amount "${r.amount}" is not valid`); total += cents;
    return { tag: 'P', fields: [r.ref, r.category, r.funder, r.student, r.payee || r.student, r.period, plainAmount(cents), r.branch ?? '', r.account ?? ''] };
  });
  const text = buildFile({ type: 'PAYINS', sender: 'UNIVEN', ref: o.ref!, created: new Date(), paymentDate: o.date!, description: o.desc! }, records, total);
  const sealed = await seal(text, 'university', 'paystue'), name = `${o.ref}.pgp`;
  console.log(`${records.length} payments, R ${plainAmount(total)}, SHA-256 ${sha256(text)}`);
  if (o.sftp) { // write under a temporary name, then rename: PayStue never reads a half-written file
    mkdirSync(config.h2h.inDir, { recursive: true }); writeFileSync(join(config.h2h.inDir, `${name}.part`), sealed); renameSync(join(config.h2h.inDir, `${name}.part`), join(config.h2h.inDir, name));
    console.log(`Placed in ${config.h2h.inDir}. The acknowledgement arrives in the out folder.`);
  } else {
    const r = await fetch(`${o.url}/h2h/v1/files`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/pgp-encrypted', 'x-file-name': name }, body: sealed });
    const out: any = await r.json(); console.log(r.status === 202 ? 'ACCEPTED' : 'NOT ACCEPTED', out);
    if (r.status !== 202) process.exitCode = 1;
  }
} else if (cmd === 'collect') {
  const dir = arg ?? join(config.dataDir, 'its-received'); mkdirSync(dir, { recursive: true });
  const list: any = await (await fetch(`${o.url}/h2h/v1/files`, { headers: auth() })).json();
  if (!Array.isArray(list)) die(list.message ?? 'Could not list files');
  for (const f of list) {
    const body = Buffer.from(await (await fetch(`${o.url}/h2h/v1/files/${f.id}`, { headers: auth() })).arrayBuffer());
    const text = await open(body, 'university', 'paystue');
    if (sha256(text) !== f.sha256) die(`${f.file_name}: checksum differs, do not import`);
    writeFileSync(join(dir, basename(f.file_name).replace(/\.pgp$/, '')), text); console.log(`${f.type.padEnd(7)}${f.file_name}  ${f.record_count} records, signature and checksum verified`);
  }
  console.log(`${list.length} files in ${dir}`);
} else die('Commands: key, send, collect');
