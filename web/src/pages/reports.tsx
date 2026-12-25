import { Link, useParams } from 'react-router-dom';
import { qs, useApi, useMe } from '../api.ts';
import { CATEGORY, count, date, monthEnd, plural, rand, STATUS, when } from '../format.ts';
import { Download, Load, Page, Ref, Search, Table, useFilter, Yes } from '../ui.tsx';

export function Reports() {
  const q = useApi('/api/reports');
  return <Page title="Reports" about="All reports read the live ledger and export to Excel and CSV with a description of every field."><Load q={q}>{(d) => <Table rows={d} cols={[{ h: 'Report', v: (r) => <Link to={`/reports/${r.id}`}>{r.title}</Link> }, { h: 'What it shows', v: (r) => r.about }, { h: 'Tender item', v: (r) => r.tender }]} />}</Load></Page>;
}
const cell = (v: any, type: string, key: string) => v === null || v === undefined || v === '' ? '' : type === 'money' ? rand(v) : type === 'int' || type === 'number' ? count(v) : type === 'bool' ? <Yes ok={v}>{v ? 'Yes' : 'No'}</Yes> : type === 'date' ? date(v) : type === 'datetime' ? when(v) : key === 'status' && STATUS[v] ? STATUS[v].label : CATEGORY[v] ?? (/^(ref|hash|.*_ref|sha.*)$/.test(key) ? <Ref>{String(v).length > 40 ? `${String(v).slice(0, 16)}…` : v}</Ref> : typeof v !== 'string' ? v : /^[\w./-]{1,24}$/.test(v) ? <span className="nw">{v}</span> : v.length > 28 ? <span className="long">{v.length > 160 ? `${v.slice(0, 160)}…` : v}</span> : v);

export function Report() {
  const { id } = useParams(), me = useMe(), list = useApi('/api/reports'), r = list.data?.find((x: any) => x.id === id), { f, set } = useFilter();
  // Large reports open on the latest month, the others on the year so far.
  const big = ['payment-status', 'drilldown', 'charges'].includes(id ?? ''), p = { from: f.from ?? (big ? `${me.latestPeriod}-01` : `${me.today.slice(0, 4)}-01-01`), to: f.to ?? (big ? monthEnd(me.latestPeriod) : me.today), funder: f.funder, category: f.category, status: f.status, q: f.q }, q = useApi(r ? `/api/reports/${id}${qs(p)}` : null), has = (x: string) => r?.params.includes(x);
  const file = (format: string) => `/api/reports/${id}${qs({ ...p, format })}`;
  if (list.data && !r) return <Page title="Report not found" back={['/reports', 'Reports']}><p>This report does not exist, or your role cannot open it.</p></Page>;
  return <Page title={r?.title ?? 'Report'} back={['/reports', 'Reports']} about={r?.about} actions={r && <><Download href={file('xlsx')}>Excel</Download><Download href={file('csv')}>CSV</Download></>}>
    {r && <div className="filters">{has('q') && <Search placeholder="Search" />}<label className="inline">From<input type="date" value={p.from} max={p.to} onChange={(e) => e.target.value && set({ from: e.target.value })} /></label><label className="inline">To<input type="date" value={p.to} min={p.from} onChange={(e) => e.target.value && set({ to: e.target.value })} /></label>
      {has('funder') && <label className="inline">Funder<select value={p.funder ?? ''} onChange={(e) => set({ funder: e.target.value })}><option value="">All</option>{me.funders.map((x: any) => <option key={x.code}>{x.code}</option>)}</select></label>}
      {has('category') && <label className="inline">Category<select value={p.category ?? ''} onChange={(e) => set({ category: e.target.value })}><option value="">All</option>{Object.entries(CATEGORY).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>}
      {has('status') && <label className="inline">Status<select value={p.status ?? ''} onChange={(e) => set({ status: e.target.value })}><option value="">All</option>{(r.statuses ?? ['PAID', 'SUBMITTED', 'PENDING', 'HELD', 'FAILED', 'REJECTED', 'REVERSED', 'REFUNDED']).map((s: string) => <option key={s} value={s}>{STATUS[s]?.label ?? s}</option>)}</select></label>}</div>}
    <Load q={q}>{(d) => <><p className="result">{plural(d.total, 'row')}{d.total > d.rows.length && `, first ${count(d.rows.length)} shown. Exports hold all of them.`}</p>
      <Table k={(_r, i) => i} rows={d.rows} empty="Nothing in this period." cols={r.columns.map((c: any) => ({ h: c.label, n: ['money', 'int', 'number'].includes(c.type), v: (x: any) => cell(x[c.key], c.type, c.key) }))} foot={Object.keys(d.totals).length && d.rows.length > 1 && id !== 'service-levels' ? r.columns.map((c: any, i: number) => (c.key in d.totals ? rand(d.totals[c.key]) : i ? null : 'Total')) : undefined} /></>}</Load>
    {r && <details><summary>Field description</summary><Table k={(c) => c.key} rows={r.columns} cols={[{ h: 'Field', v: (c) => c.label }, { h: 'Type', v: (c) => ({ money: 'Rand, two decimals', int: 'Whole number', number: 'Number', text: 'Text', date: 'Date, YYYY-MM-DD', datetime: 'Date and time', bool: 'Yes or No' } as any)[c.type] }, { h: 'Meaning', v: (c) => c.about }]} /></details>}</Page>;
}
