import { Zip, ZipDeflate, strToU8 } from 'fflate';
import type { Db } from '../db/index.ts';
import { decrypt } from '../lib/crypto.ts';
import { clock, toCsv } from '../lib/util.ts';

/** Everything the University owns, as plain CSV, for exit or migration. Credentials and session data stay out. */
const TABLES: Record<string, string> = {
  funders: 'code', beneficiaries: 'id', bank_accounts: 'id', account_verifications: 'id', files: 'id', file_line_errors: 'file_id, line_no, code', batches: 'id', batch_approvals: 'batch_id, user_id',
  payments: 'id', payment_events: 'id', exceptions: 'id', vouchers: 'payment_id', journals: 'id', ledger_entries: 'id', deposits: 'id', refunds: 'id', bank_statement_lines: 'id', reconciliations: 'id',
  fee_rates: 'id', invoices: 'id', invoice_lines: 'invoice_id, item, rate', tickets: 'id', ticket_messages: 'id', incidents: 'id', audit_log: 'id',
};
const HIDE = new Set(['pin_hash', 'id_number_hash', 'account_hash', 'supplied_account_hash']);
const DECRYPT: Record<string, string> = { id_number_enc: 'id_number', account_enc: 'account_number', content_enc: 'content' };

export async function* exportAll(db: Db): AsyncGenerator<Buffer> {
  const queue: Buffer[] = [];
  const zip = new Zip((err, chunk) => { if (err) throw err; queue.push(Buffer.from(chunk)); });
  const cols = await db.all(`select table_name, column_name, data_type from information_schema.columns where table_schema = 'public' and table_name = any($1::text[]) order by table_name, ordinal_position`, [Object.keys(TABLES)]);
  const counts: [string, number][] = [];
  const add = (name: string) => { const f = new ZipDeflate(name, { level: 6 }); zip.add(f); return f; };
  for (const [table, key] of Object.entries(TABLES)) {
    const cs = cols.filter((c) => c.table_name === table && !HIDE.has(c.column_name)).map((c) => c.column_name as string);
    const f = add(`data/${table}.csv`);
    f.push(strToU8(toCsv([cs.map((c) => DECRYPT[c] ?? c)])));
    let n = 0;
    for (const size = table === 'files' ? 20 : 5000; ;) {
      const rows = await db.all(`select ${cs.join(', ')} from ${table} order by ${key} limit ${size} offset ${n}`);
      if (rows.length) f.push(strToU8(toCsv(rows.map((r) => cs.map((c) => {
        const v = r[c];
        if (v === null) return '';
        if (c in DECRYPT) return decrypt(v);
        return v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : v;
      })))));
      n += rows.length;
      while (queue.length) yield queue.shift()!;
      if (rows.length < size) break;
    }
    f.push(new Uint8Array(0), true);
    counts.push([table, n]);
  }
  add('dictionary.csv').push(strToU8(toCsv([['table', 'column', 'type'], ...cols.filter((c) => !HIDE.has(c.column_name)).map((c) => [c.table_name, DECRYPT[c.column_name] ?? c.column_name, c.data_type])])), true);
  add('manifest.csv').push(strToU8(toCsv([['table', 'rows'], ...counts, ['exported_at', clock.now().toISOString()], ['money', 'integer cents (ZAR)']])), true);
  zip.end();
  while (queue.length) yield queue.shift()!;
}
