/** Errors the caller can act on. Anything else becomes a generic 500. */
export class AppError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export const bad = (message: string, code = 'INVALID') => new AppError(400, code, message);
export const denied = (message: string, code = 'FORBIDDEN') => new AppError(403, code, message);
export const missing = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (message: string, code = 'CONFLICT') => new AppError(409, code, message);

/** Business time. Domain code never calls new Date() directly, so history can be replayed. */
let frozen: Date | null = null;
export const clock = {
  now: () => (frozen ? new Date(frozen) : new Date()),
  set: (d: Date | string | null) => { frozen = d ? new Date(d) : null; },
};

const ZA = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg', year: 'numeric', month: '2-digit', day: '2-digit' });
/** Calendar date in South Africa, YYYY-MM-DD. */
export const zaDate = (d: Date = clock.now()) => ZA.format(d);
export const periodOf = (date: string) => date.slice(0, 7);
export const isPeriod = (s: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
export function isDate(s: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
export function addDays(date: string, days: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
export function addMonths(period: string, n: number) {
  const [y, m] = period.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}
/** First and last day of a month ('2026-03') or a year ('2026'). */
export function periodRange(period: string): { from: string; to: string } {
  if (/^\d{4}$/.test(period)) return { from: `${period}-01-01`, to: `${period}-12-31` };
  return { from: `${period}-01`, to: addDays(`${addMonths(period, 1)}-01`, -1) };
}

/** Cents to "R 1 234 567.89" (South African grouping). */
export function rand(cents: number, symbol = true) {
  const neg = cents < 0, abs = Math.abs(cents);
  const whole = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+$)/g, ' ');
  return `${neg ? '-' : ''}${symbol ? 'R ' : ''}${whole}.${String(abs % 100).padStart(2, '0')}`;
}
/** "1234.5" to cents, without floating point. Null when not a plain positive decimal amount. */
export function parseAmount(s: string): number | null {
  const m = /^(\d{1,13})(?:\.(\d{1,2}))?$/.exec(s.trim());
  if (!m) return null;
  const cents = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || 0);
  return Number.isSafeInteger(cents) ? cents : null;
}
export const plainAmount = (cents: number) => `${cents < 0 ? '-' : ''}${Math.floor(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;

/** South African ID number: 13 digits, valid birth date, Luhn check digit. */
export function validSaId(id: string) {
  if (!/^\d{13}$/.test(id)) return false;
  const mm = Number(id.slice(2, 4)), dd = Number(id.slice(4, 6));
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31 || !'012'.includes(id[10])) return false;
  return luhn(id.slice(0, 12)) === Number(id[12]);
}
export function luhn(digits: string) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let n = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 0) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return (10 - (sum % 10)) % 10;
}
export function normaliseMsisdn(s: string): string | null {
  const d = s.replace(/[\s()-]/g, '');
  const m = /^(?:\+27|27|0)([6-8]\d{8})$/.exec(d);
  return m ? `+27${m[1]}` : null;
}
export const maskPhone = (s: string) => (s.length > 5 ? `${s.slice(0, 5)} *** ${s.slice(-3)}` : '***');

/** Universal branch codes used for electronic credits. */
export const BANKS: Record<string, { name: string; min: number; max: number }> = {
  '632005': { name: 'Absa', min: 7, max: 11 },
  '430000': { name: 'African Bank', min: 9, max: 11 },
  '888000': { name: 'Bank Zero', min: 11, max: 11 },
  '462005': { name: 'Bidvest Bank', min: 9, max: 11 },
  '470010': { name: 'Capitec Bank', min: 10, max: 10 },
  '679000': { name: 'Discovery Bank', min: 10, max: 11 },
  '250655': { name: 'First National Bank', min: 9, max: 11 },
  '580105': { name: 'Investec', min: 10, max: 11 },
  '198765': { name: 'Nedbank', min: 10, max: 11 },
  '051001': { name: 'Standard Bank', min: 9, max: 11 },
  '678910': { name: 'TymeBank', min: 11, max: 11 },
};
export function checkAccountFormat(branch: string, account: string): string | null {
  const bank = BANKS[branch];
  if (!bank) return `Branch code ${branch} is not a supported universal branch code`;
  if (!/^\d+$/.test(account)) return 'Account number must contain digits only';
  if (account.length < bank.min || account.length > bank.max) return `${bank.name} account numbers have ${bank.min === bank.max ? bank.min : `${bank.min} to ${bank.max}`} digits`;
  return null;
}

/** CSV with spreadsheet formula injection neutralised. */
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s) && !/^[+-]?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}
export const toCsv = (rows: unknown[][]) => rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';

/** Minimal RFC 4180 reader. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], cell = '', quoted = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim() !== ''));
}
