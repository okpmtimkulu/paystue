import writeXlsxFile from 'write-excel-file/node';
import type { Column } from '../domain/reports.ts';

const FORMAT: Record<string, string> = { money: '#,##0.00', int: '#,##0', number: '#,##0.0', date: 'yyyy-mm-dd', datetime: 'yyyy-mm-dd hh:mm' };
const zaWall = (d: Date) => new Date(d.getTime() + 2 * 3600_000); // spreadsheets have no zone; show South African time

function cell(v: unknown, type: string): any {
  if (v === null || v === undefined || v === '') return null;
  if (type === 'money') return { type: Number, value: (v as number) / 100, format: FORMAT.money };
  if (type === 'int' || type === 'number') return { type: Number, value: Number(v), format: FORMAT[type] };
  if (type === 'datetime') return { type: Date, value: zaWall(new Date(v as string)), format: FORMAT.datetime };
  if (type === 'date') return { type: Date, value: new Date(`${String(v).slice(0, 10)}T00:00:00Z`), format: FORMAT.date };
  if (type === 'bool') return { type: String, value: v ? 'Yes' : 'No' };
  return { type: String, value: String(v).slice(0, 32_000) };
}
const head = (value: string) => ({ type: String, value, fontWeight: 'bold' as const, backgroundColor: '#1d3b3a', textColor: '#ffffff', wrap: true });

export interface Sheet { name: string; columns: Column[]; rows: Record<string, any>[]; notes?: string[]; totals?: Record<string, number> }

/** Each data sheet, plus one "Fields" sheet that explains every column. */
export async function workbook(sheets: Sheet[]): Promise<Buffer> {
  const width = (c: Column) => ({ width: { money: 17, int: 12, number: 12, date: 12, datetime: 17, bool: 10, text: 22 }[c.type] });
  const out = sheets.map((s) => ({
    data: [
      ...(s.notes ?? []).map((n) => [{ type: String, value: n }]),
      s.columns.map((c) => head(c.label)),
      ...s.rows.map((r) => s.columns.map((c) => cell(r[c.key], c.type))),
      ...(s.totals ? [s.columns.map((c, i) => (i === 0 ? { type: String, value: 'Total', fontWeight: 'bold' as const } : c.key in s.totals! ? { ...cell(s.totals![c.key], c.type), fontWeight: 'bold' as const } : null))] : []),
    ],
    sheet: s.name.slice(0, 31), columns: s.columns.map(width), stickyRowsCount: (s.notes?.length ?? 0) + 1,
  }));
  const seen = new Set<string>();
  const fields = sheets.flatMap((s) => s.columns.map((c) => [s.name, c.label, c.key, c.type === 'money' ? 'rand' : c.type, c.about])).filter((r) => !seen.has(r.join()) && seen.add(r.join()));
  out.push({ data: [['Sheet', 'Column', 'Field name', 'Type', 'Meaning'].map(head), ...fields.map((r) => r.map((value) => ({ type: String, value })))] as any, sheet: 'Fields', columns: [24, 24, 18, 12, 70].map((w) => ({ width: w })), stickyRowsCount: 1 });
  return (writeXlsxFile as any)(out).toBuffer();
}
