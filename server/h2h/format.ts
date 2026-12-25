import { CATEGORIES, type Category } from '../domain/batches.ts';
import { isDate, isPeriod, parseAmount, plainAmount } from '../lib/util.ts';

/** PayStue interchange format v1.0. Documented in docs/ITS-INTERFACE.md; keep the two in step. */
export const VERSION = '1.0';
export interface Header { type: string; sender: string; ref: string; created: string; paymentDate: string; description: string }
export interface PaymentRecord { line: number; ref: string; category: Category; funder: string; studentNo: string; payeeNo: string; period: string; amount: number; branch: string; account: string }
export interface MasterRecord {
  line: number; kind: 'STUDENT' | 'PROVIDER'; no: string; idOrReg: string; name: string; cell: string; email: string; flag: boolean;
  payout: 'EFT' | 'CASH_VOUCHER'; accreditedTo: string; capacity: number | null; branch: string; account: string; accountType: 'TRANSACTION' | 'SAVINGS'; holder: string;
}
export interface Parsed { header: Header; payments: PaymentRecord[]; master: MasterRecord[]; count: number; total: number }

/** Any structural problem rejects the whole file: a file that is wrong in one place cannot be trusted in another. */
export function parseFile(text: string): Parsed | { error: string; header?: Header } {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  while (lines.length && lines.at(-1) === '') lines.pop();
  if (lines.length < 3) return { error: 'File needs a header, at least one record and a trailer' };
  const h = lines[0].split('|');
  if (h[0] !== 'H' || h[1] !== 'PAYSTUE') return { error: 'Line 1: not a PAYSTUE header' };
  if (h[2] !== VERSION) return { error: `Line 1: version ${h[2]} is not supported` };
  if (h.length !== 9) return { error: `Line 1: header has ${h.length} fields, expected 9` };
  const header: Header = { type: h[3], sender: h[4], ref: h[5], created: h[6], paymentDate: h[7], description: h[8] };
  const fail = (error: string) => ({ error, header });
  if (!/^[A-Za-z0-9_.-]{4,40}$/.test(header.ref)) return { error: 'Line 1: file reference must be 4 to 40 letters, digits, "_", "." or "-"' };
  if (header.type !== 'PAYINS' && header.type !== 'BENMAST') return fail(`Line 1: file type ${header.type} is not accepted`);
  if (header.type === 'PAYINS' && !isDate(header.paymentDate)) return fail('Line 1: payment date must be YYYY-MM-DD');
  const t = lines.at(-1)!.split('|');
  if (t[0] !== 'T' || t.length !== 3) return fail('Last line is not a trailer. The file may be incomplete.');
  const payments: PaymentRecord[] = [], master: MasterRecord[] = [];
  let total = 0;
  for (let i = 1; i < lines.length - 1; i++) {
    const f = lines[i].split('|'), at = `Line ${i + 1}: `;
    if (header.type === 'PAYINS') {
      if (f[0] !== 'P' || f.length !== 11) return fail(`${at}expected a P record with 11 fields`);
      const amount = parseAmount(f[8]);
      if (Number(f[1]) !== i) return fail(`${at}sequence ${f[1]} should be ${i}. A record may be missing.`);
      if (!/^[A-Za-z0-9_./-]{4,40}$/.test(f[2])) return fail(`${at}instruction reference is not valid`);
      if (!CATEGORIES.includes(f[3] as Category)) return fail(`${at}category ${f[3]} is not known`);
      if (!isPeriod(f[7])) return fail(`${at}period must be YYYY-MM`);
      if (!amount) return fail(`${at}amount ${f[8]} is not a positive amount in rand and cents`);
      total += amount;
      payments.push({ line: i, ref: f[2], category: f[3] as Category, funder: f[4], studentNo: f[5], payeeNo: f[6] || f[5], period: f[7], amount, branch: f[9], account: f[10] });
    } else {
      if (Number(f[1]) !== i) return fail(`${at}sequence ${f[1]} should be ${i}. A record may be missing.`);
      const type = (v: string) => (v === 'SAVINGS' ? 'SAVINGS' : 'TRANSACTION') as 'SAVINGS' | 'TRANSACTION';
      if (f[0] === 'S' && f.length === 13) {
        master.push({ line: i, kind: 'STUDENT', no: f[2], idOrReg: f[3], name: f[4], cell: f[5], email: f[6], flag: f[7] === 'Y', payout: f[8] === 'CASH' ? 'CASH_VOUCHER' : 'EFT', branch: f[9], account: f[10], accountType: type(f[11]), holder: f[12], accreditedTo: '', capacity: null });
      } else if (f[0] === 'A' && f.length === 14) {
        master.push({ line: i, kind: 'PROVIDER', no: f[2], idOrReg: f[3], name: f[4], cell: f[5], email: f[6], flag: f[7] === 'Y', payout: 'EFT', accreditedTo: f[8], capacity: f[9] ? Number(f[9]) : null, branch: f[10], account: f[11], accountType: type(f[12]), holder: f[13] });
      } else return fail(`${at}expected an S record with 13 fields or an A record with 14`);
    }
  }
  const count = lines.length - 2;
  if (!Number.isSafeInteger(total)) return fail('File total is too large');
  if (Number(t[1]) !== count) return fail(`Trailer says ${t[1]} records, file has ${count}`);
  if (parseAmount(t[2]) !== total) return fail(`Trailer total ${t[2]} does not equal the sum of records ${plainAmount(total)}`);
  return { header, payments, master, count, total };
}

const clean = (v: unknown) => String(v ?? '').replace(/[|\r\n]/g, ' ').trim();
/** Build any file in the same envelope: header, sequenced records, trailer. */
export function buildFile(h: { type: string; sender: string; ref: string; created: Date; paymentDate?: string; description: string }, records: { tag: string; fields: unknown[] }[], total = 0): string {
  return [
    ['H', 'PAYSTUE', VERSION, h.type, h.sender, h.ref, h.created.toISOString(), h.paymentDate ?? '', clean(h.description)].join('|'),
    ...records.map((r, i) => [r.tag, i + 1, ...r.fields.map(clean)].join('|')),
    ['T', records.length, plainAmount(total)].join('|'),
  ].join('\r\n') + '\r\n';
}
