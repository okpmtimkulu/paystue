import PDFDocument from 'pdfkit';
import { config } from '../config.ts';
import type { Figures } from '../domain/recon.ts';
import { clock, rand, zaDate } from '../lib/util.ts';

const INK = '#16302f', SOFT = '#5b6b69', LINE = '#cfd8d5', BAND = '#eef3f1', ACCENT = '#0b6b62';
const L = 48, R = 547, W = R - L;
type Doc = PDFKit.PDFDocument;
interface Col { label: string; width: number; right?: boolean }

const stamp = (d: Date | string | null) => (d ? new Date(d).toLocaleString('en-ZA', { timeZone: 'Africa/Johannesburg', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '');
const shortDate = (d: Date | string | null) => (d ? (typeof d === 'string' && d.length === 10 ? d : zaDate(new Date(d))) : '');
const words = (s: string) => s.charAt(0) + s.slice(1).toLowerCase().replaceAll('_', ' ');

async function render(title: string, ref: string, body: (d: Doc) => void): Promise<Buffer> {
  const d = new PDFDocument({ size: 'A4', margins: { top: 48, bottom: 40, left: L, right: 48 }, bufferPages: true, info: { Title: title, Author: 'PayStue', CreationDate: clock.now() } });
  const chunks: Buffer[] = [];
  d.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((ok) => d.on('end', () => ok(Buffer.concat(chunks))));
  d.font('Helvetica-Bold').fontSize(13).fillColor(ACCENT).text('PayStue', L, 48);
  d.font('Helvetica').fontSize(8).fillColor(SOFT).text('Student payment service for the University of Venda', L, 64);
  d.font('Helvetica-Bold').fontSize(17).fillColor(INK).text(title, L, 92, { width: W });
  d.font('Helvetica').fontSize(9).fillColor(SOFT).text(ref, L, d.y + 3, { width: W });
  d.moveDown(1);
  body(d);
  const { count } = d.bufferedPageRange();
  for (let i = 0; i < count; i++) {
    d.switchToPage(i);
    d.page.margins.bottom = 0; // allow writing in the footer without adding a page
    if (config.appEnv !== 'production') d.font('Helvetica-Bold').fontSize(8).fillColor('#a13d2d').text('SAMPLE: test environment, synthetic data', L, 28, { width: W, align: 'right', lineBreak: false });
    d.font('Helvetica').fontSize(7.5).fillColor(SOFT).text(`Produced ${stamp(clock.now())}`, L, 808, { lineBreak: false }).text(`Page ${i + 1} of ${count}`, L, 808, { width: W, align: 'right', lineBreak: false });
  }
  d.end();
  return done;
}

const room = (d: Doc, h: number) => { if (d.y + h > 790) { d.addPage(); d.y = 48; } };
function heading(d: Doc, text: string) {
  room(d, 60);
  d.moveDown(0.9).font('Helvetica-Bold').fontSize(11).fillColor(INK).text(text, L, d.y, { width: W });
  d.moveDown(0.35);
}
function facts(d: Doc, rows: [string, string][]) {
  for (const [k, v] of rows) {
    room(d, 16);
    const y = d.y;
    d.font('Helvetica').fontSize(9).fillColor(SOFT).text(k, L, y, { width: 150 });
    d.fillColor(INK).text(v, L + 155, y, { width: W - 155 });
    d.y = Math.max(d.y, y + 14);
  }
}
function table(d: Doc, cols: Col[], rows: string[][], total?: string[]) {
  const scale = W / cols.reduce((n, c) => n + c.width, 0), w = cols.map((c) => c.width * scale);
  const line = (cells: string[], opts: { bold?: boolean; band?: boolean; rule?: boolean }) => {
    d.font(opts.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8);
    const h = Math.max(...cells.map((c, i) => d.heightOfString(c || ' ', { width: w[i] - 8 }))) + 7;
    if (d.y + h > 790) { d.addPage(); d.y = 48; if (!opts.band) line(cols.map((c) => c.label), { bold: true, band: true }); d.font(opts.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8); }
    const y = d.y;
    if (opts.band) d.rect(L, y, W, h).fill(BAND);
    let x = L;
    cells.forEach((c, i) => { d.fillColor(INK).text(c, x + 4, y + 4, { width: w[i] - 8, align: cols[i].right ? 'right' : 'left' }); x += w[i]; });
    d.moveTo(L, y + h).lineTo(R, y + h).lineWidth(opts.rule ? 1 : 0.5).strokeColor(opts.rule ? INK : LINE).stroke();
    d.y = y + h;
  };
  line(cols.map((c) => c.label), { bold: true, band: true });
  for (const r of rows) line(r, {});
  if (!rows.length) { d.font('Helvetica').fontSize(9).fillColor(SOFT).text('Nothing to show for this period.', L + 4, d.y + 6); d.moveDown(0.6); }
  if (total) line(total, { bold: true, rule: true });
}
const note = (d: Doc, t: string) => { room(d, 30); d.moveDown(0.6).font('Helvetica').fontSize(8.5).fillColor(SOFT).text(t, L, d.y, { width: W }); };
const m = (n: number) => rand(n, false);

export function statementPdf(s: any): Promise<Buffer> {
  const provider = s.who.kind !== 'STUDENT';
  return render(provider ? 'Remittance advice' : 'Payment statement', `${s.who.name}, ${s.who.external_no}. ${s.from} to ${s.to}`, (d) => {
    facts(d, [['Paid in this period', `${rand(s.paidTotal)} in ${s.paidCount} payment${s.paidCount === 1 ? '' : 's'}`],
      ['Payment method', s.who.payout_method === 'CASH_VOUCHER' ? 'Cash voucher' : s.who.last4 ? `${s.who.bank_name}, account ending ${s.who.last4}` : 'No verified bank account'],
      ['Fees charged to you', provider ? 'See your monthly invoice' : 'None. Students are never charged.']]);
    d.moveDown(0.8);
    if (provider) table(d, [{ label: 'Paid', width: 62 }, { label: 'Student', width: 150 }, { label: 'Period', width: 48 }, { label: 'Funder', width: 52 }, { label: 'Status', width: 60 }, { label: 'Bank reference', width: 82 }, { label: 'Amount (R)', width: 70, right: true }],
      s.rows.map((r: any) => [shortDate(r.settled_at), `${r.student_no} ${r.student_name}`, r.period, r.funder, words(r.status), r.rail_ref ?? '', m(r.amount)]), ['Total paid', '', '', '', '', '', m(s.paidTotal)]);
    else table(d, [{ label: 'Paid', width: 58 }, { label: 'For', width: 82 }, { label: 'Period', width: 46 }, { label: 'Funder', width: 48 }, { label: 'Paid to', width: 118 }, { label: 'Status', width: 74 }, { label: 'Bank reference', width: 78 }, { label: 'Amount (R)', width: 62, right: true }],
      s.rows.map((r: any) => [shortDate(r.settled_at), words(r.category), r.period, r.funder, r.payee_kind === 'STUDENT' ? (r.last4 ? `Your account ending ${r.last4}` : 'Cash voucher') : r.payee, r.status === 'PAID' ? 'Paid' : words(r.status), r.rail_ref ?? '', m(r.amount)]), ['Total paid', '', '', '', '', '', '', m(s.paidTotal)]);
    note(d, 'Payments that failed, were rejected or were reversed are listed but not counted in the total.');
  });
}

export function reconPdf(f: Figures, r: { status: string; prepared_by: string; prepared_at: Date; reviewed_by: string | null; reviewed_at: Date | null; review_note: string | null; figures_hash: string; entries_hash: string } | null): Promise<Buffer> {
  return render(`${f.kind === 'ANNUAL' ? 'Annual' : 'Monthly'} reconciliation ${f.period}`, `University of Venda student funds, ${f.from} to ${f.to}${f.funder === 'ALL' ? '' : `, ${f.funder}`}`, (d) => {
    const s = f.summary;
    table(d, [{ label: 'Trust account', width: 380 }, { label: 'Rand', width: 120, right: true }], [
      ['Opening balance', m(s.opening)], ['Funds received from the University', m(s.deposits)], ['Interest credited to the University', m(s.interest)], ['Funds disbursed to beneficiaries', m(-s.disbursed)],
      ['Returned and reversed payments', m(s.returned)], ['Approved service charges', m(-s.charges)], ['Refunds to the University', m(-s.refunds)]], ['Funds remaining', m(s.closing)]);
    heading(d, 'Funds remaining are made up of');
    table(d, [{ label: '', width: 380 }, { label: 'Rand', width: 120, right: true }], [['Available to allocate', m(f.closingMadeUpOf.available)], ['Released, not yet settled', m(f.closingMadeUpOf.clearing)], ['Cash vouchers not yet collected', m(f.closingMadeUpOf.vouchers)]], ['Total', m(f.closingMadeUpOf.available + f.closingMadeUpOf.clearing + f.closingMadeUpOf.vouchers)]);
    if (f.byMonth.length) {
      heading(d, 'Month by month');
      table(d, [{ label: 'Month', width: 48 }, ...['Opening', 'Received', 'Disbursed', 'Returned', 'Charges', 'Refunds', 'Closing'].map((label) => ({ label, width: 65, right: true }))],
        f.byMonth.map((x) => [x.month, m(x.opening), m(x.deposits + x.interest), m(x.disbursed), m(x.returned), m(x.charges), m(x.refunds), m(x.closing)]));
    }
    heading(d, 'By funder');
    table(d, [{ label: 'Funder', width: 60 }, ...['Opening', 'Received', 'Disbursed', 'Returned', 'Charges', 'Refunds', 'Closing'].map((label) => ({ label, width: 63, right: true }))],
      f.byFunder.map((x) => [x.funder, m(x.opening), m(x.deposits + x.interest), m(x.disbursed), m(x.returned), m(x.charges), m(x.refunds), m(x.closing)]));
    heading(d, 'By category');
    table(d, [{ label: 'Category', width: 140 }, { label: 'Payments', width: 70, right: true }, { label: 'Disbursed', width: 110, right: true }, { label: 'Returned', width: 70, right: true }, { label: 'Value returned', width: 110, right: true }],
      f.byCategory.map((x) => [words(x.category), String(x.count), m(x.amount), String(x.returnedCount), m(x.returnedAmount)]));
    heading(d, 'Bank statement');
    facts(d, [['Statement balance', rand(f.bank.statementBalance)], ['Ledger balance', rand(f.bank.ledgerBalance)], ['Difference', rand(f.bank.difference)]]);
    const un = [...f.bank.unmatchedLedger.map((u) => ['In ledger only', u.date, u.reference, u.description, m(u.amount)]), ...f.bank.unmatchedBank.map((u) => ['On statement only', u.date, u.reference, u.description, m(u.amount)])];
    if (un.length) { d.moveDown(0.5); table(d, [{ label: 'Unmatched', width: 80 }, { label: 'Date', width: 60 }, { label: 'Reference', width: 120 }, { label: 'Description', width: 150 }, { label: 'Rand', width: 80, right: true }], un); }
    heading(d, 'Control checks');
    table(d, [{ label: 'Check', width: 330 }, { label: 'Result', width: 60 }, { label: 'Basis', width: 150 }], f.checks.map((c) => [c.name, c.ok ? 'Passed' : 'FAILED', c.detail]));
    heading(d, 'Sign-off');
    if (r) facts(d, [['Prepared by', `${r.prepared_by}, ${stamp(r.prepared_at)}`], ['Reviewed by', r.reviewed_by ? `${r.reviewed_by}, ${stamp(r.reviewed_at)}` : 'Awaiting University review'], ...(r.review_note ? [['Review note', r.review_note] as [string, string]] : []),
      ['Figures fingerprint', r.figures_hash], ['Ledger fingerprint', r.entries_hash]]);
    note(d, 'The fingerprints are SHA-256 values. Re-performing this reconciliation from the ledger must give the same two values.');
  });
}

export function balancePdf(b: { asOf: string; byFunder: Record<string, { trust: number; available: number; clearing: number; vouchers: number }>; statementBalance: number; names: Record<string, string> }): Promise<Buffer> {
  const rows = Object.entries(b.byFunder).sort(), sum = (k: 'trust' | 'available' | 'clearing' | 'vouchers') => rows.reduce((n, [, v]) => n + v[k], 0);
  return render('Confirmation of funds held', `University of Venda student funds at close of ${b.asOf}`, (d) => {
    facts(d, [['Trust account', `${config.debtor.name}, ending ${config.debtor.account.slice(-4)}`], ['Bank statement balance', rand(b.statementBalance)], ['Ledger balance', rand(sum('trust'))], ['Difference', rand(b.statementBalance - sum('trust'))]]);
    d.moveDown(0.8);
    table(d, [{ label: 'Funder', width: 150 }, { label: 'Held in trust', width: 85, right: true }, { label: 'Available', width: 85, right: true }, { label: 'In clearing', width: 85, right: true }, { label: 'Vouchers', width: 80, right: true }],
      rows.map(([f, v]) => [`${f} ${b.names[f] ?? ''}`, m(v.trust), m(v.available), m(v.clearing), m(v.vouchers)]), ['Total', m(sum('trust')), m(sum('available')), m(sum('clearing')), m(sum('vouchers'))]);
    note(d, 'These funds belong to the University. They are held in a designated account apart from the service provider\'s own money, are recorded separately for each funder, and earn interest for the University. The ledger has no account through which provider money could enter this balance.');
  });
}

export function invoicePdf(inv: any, lines: any[], schedule: (item: string) => string): Promise<Buffer> {
  return render(`Invoice ${inv.invoice_no}`, `${inv.party === 'UNIVERSITY' ? 'University of Venda' : inv.provider}. Service month ${inv.period}`, (d) => {
    facts(d, [['Issued', stamp(inv.issued_at)], ['Status', words(inv.status)], ...(inv.approved_by ? [['Approved by', `${inv.approved_by}, ${stamp(inv.approved_at)}`] as [string, string]] : [])]);
    d.moveDown(0.8);
    table(d, [{ label: 'Schedule', width: 70 }, { label: 'Item', width: 220 }, { label: 'Quantity', width: 60, right: true }, { label: 'Rate incl. VAT', width: 75, right: true }, { label: 'Amount (R)', width: 80, right: true }],
      lines.map((l) => [schedule(l.item), l.description, String(l.quantity), m(l.rate), m(l.amount)]), ['', 'Total including VAT', '', '', m(inv.total)]);
    note(d, `Amount excluding VAT ${rand(inv.total - inv.vat)}. VAT at 15% ${rand(inv.vat)}. Each quantity can be traced line by line in the charge calculation report for ${inv.period}. No fee is charged to students.`);
  });
}
