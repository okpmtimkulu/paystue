import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db, Q } from '../db/index.ts';
import type { AvsProvider } from '../adapters/avs.ts';
import { config } from '../config.ts';
import { audit, SYSTEM, type Actor } from '../domain/audit.ts';
import { createBatch, metric, recheckBeneficiaries, type PaymentLine } from '../domain/batches.ts';
import { captureAccount, saveBeneficiary, verifyAccounts } from '../domain/beneficiaries.ts';
import { accountIndex, decrypt, encrypt, sha256 } from '../lib/crypto.ts';
import { AppError, bad, clock, plainAmount } from '../lib/util.ts';
import { buildFile, parseFile, type Header, type MasterRecord, type Parsed } from './format.ts';
import { keysExist, open, seal } from './pgp.ts';

export type Channel = 'SFTP' | 'API' | 'PORTAL';
interface LineError { line: number; ref: string; code: string; message: string }
export interface FileOutcome { fileId: string; accepted: boolean; reason: string | null; batchId?: string; batchNo?: string; records: number; rejectedLines: number; ackRef: string }

/**
 * One door for every inbound file. Every attempt is stored with a new id, so nothing is ever overwritten,
 * and every attempt gets an acknowledgement file, including rejected ones.
 */
export async function receiveFile(db: Db, avs: AvsProvider, data: Buffer, meta: { channel: Channel; fileName: string; actor: Actor }): Promise<FileOutcome> {
  const receivedAt = clock.now(), started = Date.now();
  let text = '', problem: string | null = null, parsed: Parsed | null = null, header: Header | undefined;
  if (data.length > 50 * 1024 * 1024) throw bad('File is larger than 50 MB');
  try {
    text = meta.channel === 'PORTAL' ? data.toString('utf8') : await open(data);
  } catch { problem = 'File could not be decrypted, or it is not signed with the University key'; }
  if (!problem) {
    const r = parseFile(text);
    header = r.header;
    if ('error' in r) problem = r.error; else parsed = r;
  }
  const hash = sha256(problem && !text ? data : text), ref = header?.ref ?? `UNREADABLE-${hash.slice(0, 12)}`;
  const outcome = await db.tx(async (q) => {
    await q.query('select pg_advisory_xact_lock(7003)');
    if (!problem) {
      const dup = await q.first(`select file_ref, received_at, sha256 from files where direction = 'IN' and status <> 'REJECTED' and (file_ref = $1 or sha256 = $2) limit 1`, [ref, hash]);
      if (dup) problem = `DUPLICATE_FILE: ${dup.sha256 === hash ? 'this content' : 'this reference'} was already accepted as ${dup.file_ref} on ${dup.received_at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
    }
    const f = await q.one<{ id: string }>(
      `insert into files (direction, type, file_ref, file_name, channel, sha256, size, content_enc, status, reason, record_count, control_total, received_at, submitted_by)
       values ('IN',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning id`,
      [header && ['PAYINS', 'BENMAST'].includes(header.type) ? header.type : 'UNKNOWN', ref, meta.fileName, meta.channel, hash, data.length, encrypt(text || data.toString('base64')),
        problem ? 'REJECTED' : 'RECEIVED', problem, parsed?.count ?? null, parsed?.total ?? null, receivedAt, meta.actor.name]);
    let batch: Awaited<ReturnType<typeof createBatch>> | undefined, errors: LineError[] = [];
    if (parsed && !problem) { // a refused file must have no effect beyond being recorded
      if (parsed.header.type === 'PAYINS') {
        const m = await mapPayments(q, parsed);
        errors = m.errors;
        if (m.lines.length) batch = await createBatch(q, meta.actor, { origin: meta.channel === 'PORTAL' ? 'PORTAL' : 'H2H', description: parsed.header.description || `File ${ref}`, paymentDate: parsed.header.paymentDate, fileId: f.id, lines: m.lines });
      } else errors = await loadMaster(q, meta.actor, parsed.master);
      if (errors.length) await q.query(
        `insert into file_line_errors (file_id, line_no, reference, code, message) select $1, e.line, e.ref, e.code, e.message from jsonb_to_recordset($2::jsonb) as e(line int, ref text, code text, message text)`, [f.id, JSON.stringify(errors)]);
      if (errors.length === parsed.count) problem = 'Every record was rejected. See the record errors.';
    }
    await q.query('update files set status = $2, reason = $3, processed_at = $4, acknowledged_at = $4, batch_id = $5 where id = $1', [f.id, problem ? 'REJECTED' : 'ACCEPTED', problem, clock.now(), batch?.id ?? null]);
    const accepted = problem ? 0 : (parsed?.count ?? 0) - errors.length;
    const ack = await emit(q, {
      type: 'ACK', ref: `ACK-${ref}-${f.id.slice(0, 6)}`, description: `Acknowledgement of ${ref}`, sourceFileId: f.id, total: batch?.total ?? 0,
      records: [
        { tag: 'R', fields: [ref, problem ? 'REJECTED' : errors.length ? 'PARTIAL' : 'ACCEPTED', problem ?? '', parsed?.count ?? 0, accepted, errors.length, plainAmount(batch?.total ?? 0), batch?.batchNo ?? '', hash] },
        ...errors.map((e) => ({ tag: 'E', fields: [e.line, e.ref, e.code, e.message] })),
      ],
    });
    if (!batch && parsed && !problem) await metric(q, null, 'Beneficiary load', parsed.count, 0, started);
    await audit(q, meta.actor, problem ? 'file.rejected' : 'file.accepted', 'file', f.id, { ref, type: header?.type ?? 'UNKNOWN', channel: meta.channel, sha256: hash, reason: problem, records: parsed?.count, rejectedLines: errors.length });
    return { fileId: f.id, accepted: !problem, reason: problem, batchId: batch?.id, batchNo: batch?.batchNo, records: parsed?.count ?? 0, rejectedLines: errors.length, ackRef: ack.ref } satisfies FileOutcome;
  });
  if (outcome.accepted && parsed?.header.type === 'BENMAST') await verifyAndReport(db, avs, outcome.fileId, parsed);
  return outcome;
}

async function mapPayments(q: Q, p: Parsed): Promise<{ lines: PaymentLine[]; errors: LineError[] }> {
  const nos = [...new Set(p.payments.flatMap((x) => [x.studentNo, x.payeeNo]))];
  const people = await q.all(`select id, kind, external_no from beneficiaries where external_no = any($1::text[])`, [nos]);
  const students = new Map(people.filter((x) => x.kind === 'STUDENT').map((x) => [x.external_no, x.id])), others = new Map(people.filter((x) => x.kind !== 'STUDENT').map((x) => [x.external_no, x.id]));
  const funders = new Set((await q.all('select code from funders where active')).map((f) => f.code));
  const used = new Set((await q.all(`select instruction_ref from payments where instruction_ref = any($1::text[])`, [p.payments.map((x) => x.ref)])).map((r) => r.instruction_ref));
  const lines: PaymentLine[] = [], errors: LineError[] = [];
  for (const x of p.payments) {
    const err = (code: string, message: string) => { errors.push({ line: x.line, ref: x.ref, code, message }); };
    const student = students.get(x.studentNo), payee = x.payeeNo === x.studentNo ? student : others.get(x.payeeNo);
    if (used.has(x.ref)) err('DUPLICATE_REF', 'This instruction reference was already used');
    else if (!funders.has(x.funder)) err('UNKNOWN_FUNDER', `Funder ${x.funder} is not set up`);
    else if (!student) err('UNKNOWN_STUDENT', `Student ${x.studentNo} is not loaded`);
    else if (!payee) err('UNKNOWN_PAYEE', `Payee ${x.payeeNo} is not loaded`);
    else {
      used.add(x.ref);
      lines.push({ ref: x.ref, category: x.category, funder: x.funder, studentId: student, payeeId: payee, period: x.period, amount: x.amount, suppliedAccountHash: x.account ? accountIndex(x.branch, x.account) : null });
    }
  }
  return { lines, errors };
}

async function loadMaster(q: Q, actor: Actor, records: MasterRecord[]): Promise<LineError[]> {
  const errors: LineError[] = [];
  for (const r of records) {
    try {
      const id = await saveBeneficiary(q, {
        kind: r.kind, no: r.no, name: r.name, idNumber: r.kind === 'STUDENT' ? r.idOrReg : null, regNo: r.kind === 'PROVIDER' ? r.idOrReg : null, cell: r.cell, email: r.email,
        registered: r.flag, accredited: r.flag, accreditedTo: r.accreditedTo || null, capacity: r.capacity, payout: r.payout,
      });
      if (r.account) await captureAccount(q, actor, id, { branch: r.branch, account: r.account, type: r.accountType, holder: r.holder || r.name }, 'ITS');
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      errors.push({ line: r.line, ref: r.no, code: 'INVALID_RECORD', message: e.message });
    }
  }
  return errors;
}

/** Verify new accounts from a master file and return the results to ITS. */
async function verifyAndReport(db: Db, avs: AvsProvider, fileId: string, parsed: Parsed) {
  const changed = await verifyAccounts(db, avs);
  const rows = await db.all(
    `select distinct on (b.id) b.kind, b.external_no, a.last4, v.outcome, v.reason, v.account_found, v.id_match, v.name_match, v.account_open, v.accepts_credits, v.completed_at
     from beneficiaries b join bank_accounts a on a.beneficiary_id = b.id join account_verifications v on v.bank_account_id = a.id
     where b.external_no = any($1::text[]) order by b.id, v.id desc`, [parsed.master.map((m) => m.no)]);
  const yn = (v: boolean | null) => (v === null ? '' : v ? 'Y' : 'N');
  await db.tx((q) => emit(q, {
    type: 'AVSRES', ref: `AVS-${parsed.header.ref}`, description: `Bank verification results for ${parsed.header.ref}`, sourceFileId: fileId,
    records: rows.map((r) => ({ tag: 'V', fields: [r.external_no, r.last4, r.outcome, r.reason ?? '', yn(r.account_found), yn(r.id_match), yn(r.name_match), yn(r.account_open), yn(r.accepts_credits), r.completed_at.toISOString()] })),
  }));
  await recheckBeneficiaries(db, changed);
}

/** Queue a file for ITS. It is written to the outbound folder after commit by `deliver`. */
export async function emit(q: Q, f: { type: 'ACK' | 'STATUS' | 'RECON' | 'AVSRES'; ref: string; description: string; records: { tag: string; fields: unknown[] }[]; total?: number; sourceFileId?: string | null; batchId?: string }) {
  const body = buildFile({ type: f.type, sender: 'PAYSTUE', ref: f.ref, created: clock.now(), description: f.description }, f.records, f.total ?? 0);
  const { id } = await q.one<{ id: string }>(
    `insert into files (direction, type, file_ref, file_name, channel, sha256, size, content_enc, status, record_count, control_total, received_at, source_file_id, batch_id, submitted_by)
     values ('OUT',$1,$2,$3,'SYSTEM',$4,$5,$6,'AVAILABLE',$7,$8,$9,$10,$11,'PayStue engine') returning id`,
    [f.type, f.ref, `${f.type}_${f.ref}.psv.pgp`, sha256(body), Buffer.byteLength(body), encrypt(body), f.records.length, f.total ?? 0, clock.now(), f.sourceFileId ?? null, f.batchId ?? null]);
  return { id, ref: f.ref };
}

export async function fileText(q: Q, id: string) {
  const f = await q.first('select content_enc, file_name, type, direction from files where id = $1', [id]);
  return f ? { text: decrypt(f.content_enc), name: f.file_name as string } : null;
}

/** Write sealed copies to the SFTP outbound folder. Temporary name then rename, so ITS never picks up half a file. */
export async function deliver(db: Db) {
  if (!keysExist()) return;
  mkdirSync(config.h2h.outDir, { recursive: true });
  for (const f of await db.all(`select id, file_name, content_enc from files where direction = 'OUT' and processed_at is null order by received_at limit 200`)) {
    const path = join(config.h2h.outDir, f.file_name);
    if (!existsSync(path)) {
      writeFileSync(`${path}.tmp`, await seal(decrypt(f.content_enc)));
      renameSync(`${path}.tmp`, path);
    }
    await db.query('update files set processed_at = $2 where id = $1', [f.id, clock.now()]);
  }
}

/** Pick up finished files from the SFTP inbound folder and archive each under a unique name. */
export async function pollInbox(db: Db, avs: AvsProvider) {
  const dir = config.h2h.inDir, archive = join(dir, 'archive');
  mkdirSync(archive, { recursive: true });
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (!/\.(pgp|gpg|asc)$/i.test(name) || !statSync(path).isFile()) continue;
    const kept = join(archive, `${Date.now()}-${name}`);
    const data = readFileSync(path);
    await receiveFile(db, avs, data, { channel: 'SFTP', fileName: name, actor: { ...SYSTEM, name: 'ITS (SFTP)' } });
    renameSync(path, kept);
  }
}

/** Tell ITS about every payment whose final status it has not seen yet, one file per batch. */
export async function emitStatusFiles(db: Db) {
  const batches = await db.all(
    `select distinct p.batch_id from payments p join batches b on b.id = p.batch_id
     where p.status in ('PAID','REJECTED','FAILED','REVERSED','REFUNDED') and p.reported_status is distinct from p.status and (b.status in ('COMPLETED','REJECTED') or p.status <> 'PAID')`);
  for (const { batch_id } of batches) await db.tx(async (q) => {
    const b = await q.one('select * from batches where id = $1 for update', [batch_id]);
    const rows = await q.all(`update payments set reported_status = status where batch_id = $1 and status in ('PAID','REJECTED','FAILED','REVERSED','REFUNDED') and reported_status is distinct from status
      returning instruction_ref, status, status_reason, amount, rail_ref, status_at, category, funder`, [batch_id]);
    if (!rows.length) return;
    rows.sort((x, y) => (x.instruction_ref < y.instruction_ref ? -1 : 1));
    const n = (await q.one(`select count(*) as n from files where direction = 'OUT' and type = 'STATUS' and batch_id = $1`, [batch_id])).n + 1;
    await emit(q, {
      type: 'STATUS', ref: `STS-${b.batch_no}-${n}`, description: `Payment results ${b.batch_no}`, batchId: batch_id, sourceFileId: b.source_file_id, total: rows.reduce((s, r) => s + r.amount, 0),
      records: rows.map((r) => ({ tag: 'S', fields: [r.instruction_ref, r.status, r.status_reason ?? '', plainAmount(r.amount), r.category, r.funder, r.rail_ref ?? '', r.status_at.toISOString()] })),
    });
  });
}

/** Journal lines ITS can post automatically for a signed-off month. */
export async function emitReconFile(db: Db, period: string, from: string, to: string) {
  const rows = await db.all(
    `select j.effective_date, j.kind, e.account, e.funder, coalesce(p.category, '') as category, sum(greatest(e.amount, 0))::bigint as debit, sum(greatest(-e.amount, 0))::bigint as credit, count(distinct p.id) as payments
     from ledger_entries e join journals j on j.id = e.journal_id left join payments p on p.id = e.payment_id where j.effective_date between $1 and $2 group by 1, 2, 3, 4, 5 order by 1, 2, 4, 5, 3`, [from, to]);
  await db.tx((q) => emit(q, {
    type: 'RECON', ref: `REC-${period}`, description: `Reconciliation postings ${period}`, total: rows.reduce((s, r) => s + r.debit, 0),
    records: rows.map((r) => ({ tag: 'J', fields: [r.effective_date, r.kind, r.account, r.funder, r.category, plainAmount(r.debit), plainAmount(r.credit), r.payments] })),
  }));
}
