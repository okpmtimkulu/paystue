import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ApiError, get, useMe, type Query } from './api.ts';
import { count, monthsBack, month, rand, STATUS, title as nice } from './format.ts';

const PATHS: Record<string, ReactNode> = {
  check: <><circle cx="10" cy="10" r="8" /><path d="m6.5 10.3 2.4 2.4 4.7-5" /></>, clock: <><circle cx="10" cy="10" r="8" /><path d="M10 5.500V10l3 2" /></>, pause: <><circle cx="10" cy="10" r="8" /><path d="M8 7v6M12 7v6" /></>,
  cross: <><circle cx="10" cy="10" r="8" /><path d="m7.2 7.2 5.6 5.600m0-5.6-5.6 5.6" /></>, alert: <><path d="M10 2.5 18 17H2z" /><path d="M10 8v4M10 14.300v.2" /></>, back: <><path d="M7 4 3 8l4 4" /><path d="M3 8h9a4.5 4.5 0 0 1 0 9H8" /></>, send: <path d="M3 10h13m-5-5 5 5-5 5" />,
  menu: <path d="M3 5h14M3 10h14M3 15h14" />, x: <path d="m5 5 10 10M15 5 5 15" />, down: <path d="M10 3v10m-4-4 4 4 4-4M4 17h12" />, out: <path d="M8 3H4v14h4M9 10h8m-3-3 3 3-3 3" />, card: <><rect x="2.5" y="4.5" width="15" height="11" rx="1.5" /><path d="M2.5 8.500h15" /></>, list: <path d="M7 5h10M7 10h10M7 15h10M3 5h.1M3 10h.1M3 15h.1" />, file: <path d="M5 2.500h7l3.5 3.500v11.500H5zM12 2.500V6h3.500M8 10h5M8 13h5" />, chat: <path d="M3 4h14v10H9l-4 3v-3H3z" />,
};
export const Icon = ({ n, className = '' }: { n: string; className?: string }) => <svg className={`icon ${className}`} viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{PATHS[n]}</svg>;

export function Status({ s, label }: { s: string; label?: string }) {
  const x = STATUS[s] ?? { label: nice(s), tone: 'neutral', icon: 'clock' };
  return <span className={`status ${x.tone}`}><Icon n={x.icon} />{label ?? x.label}</span>;
}
export const Yes = ({ ok, children }: { ok: boolean | null | undefined; children: ReactNode }) => <span className={`status ${ok === null || ok === undefined ? 'neutral' : ok ? 'good' : 'critical'}`}><Icon n={ok === null || ok === undefined ? 'clock' : ok ? 'check' : 'cross'} />{children}</span>;

export function Page({ title, about, back, actions, children }: { title: string; about?: ReactNode; back?: [string, string]; actions?: ReactNode; children: ReactNode }) {
  useEffect(() => { document.title = `${title} | PayStue`; }, [title]);
  return <><header className="page-head">{back && <Link className="back" to={back[0]}>{back[1]}</Link>}<div className="row"><h1>{title}</h1>{actions && <div className="actions">{actions}</div>}</div>{about && <div className="about">{about}</div>}</header>{children}</>;
}
export const Section = ({ title, aside, children, className = '' }: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) => <section className={`section ${className}`}><div className="row"><h2>{title}</h2>{aside && <div className="aside">{aside}</div>}</div>{children}</section>;
export const Empty = ({ children }: { children: ReactNode }) => <p className="empty">{children}</p>;
export function Load({ q, children }: { q: Query; children: (d: any) => ReactNode }) {
  if (q.data) return <>{q.error && <p className="note critical" role="alert">{q.error.message} Showing the last figures received.</p>}{children(q.data)}</>;
  return q.error ? <p className="note critical" role="alert">{q.error.message}</p> : <p className="loading" role="status">Loading</p>;
}
export const Note = ({ tone = 'info', children }: { tone?: string; children: ReactNode }) => <div className={`note ${tone}`}>{children}</div>;
export const Facts = ({ items }: { items: ([string, ReactNode] | false | null | undefined)[] }) => <dl className="facts">{items.filter((x): x is [string, ReactNode] => !!x && x[1] !== null && x[1] !== undefined && x[1] !== '').map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>;

export interface Col { h: string; v: (r: any) => ReactNode; n?: boolean; hide?: boolean }
/** On a phone each row becomes a labelled block, so no column disappears. */
export function Table({ cols, rows, empty = 'Nothing to show.', foot, k = (r) => r.id, label }: { cols: Col[]; rows: any[]; empty?: ReactNode; foot?: (ReactNode | null)[]; k?: (r: any, i: number) => string | number; label?: string }) {
  const [cap, setCap] = useState(100);
  if (!rows.length) return <Empty>{empty}</Empty>;
  const c = cols.filter((x) => !x.hide), seen = rows.slice(0, cap);
  return <><div className="scroll"><table aria-label={label}><thead><tr>{c.map((x) => <th key={x.h} className={x.n ? 'n' : undefined} scope="col">{x.h}</th>)}</tr></thead>
    <tbody>{seen.map((r, i) => <tr key={k(r, i) ?? i}>{c.map((x) => <td key={x.h} className={x.n ? 'n' : undefined} data-l={x.h}>{x.v(r)}</td>)}</tr>)}</tbody>
    {foot && <tfoot><tr>{foot.map((x, i) => <td key={i} className={c[i]?.n ? 'n' : undefined} data-l={c[i]?.h}>{x}</td>)}</tr></tfoot>}</table></div>{rows.length > cap && <button type="button" className="btn more" onClick={() => setCap(cap + 200)}>Show more, {count(rows.length - cap)} left</button>}</>;
}

/* ---------- filters held in the address bar, so a view can be shared and the back button works ---------- */
export function useFilter() {
  const [sp, set] = useSearchParams();
  return { f: Object.fromEntries(sp) as Record<string, string>, set: (o: Record<string, string | number | undefined>, keepPage = false) => set((p) => { const n = new URLSearchParams(p); if (!keepPage) n.delete('page'); for (const [k, v] of Object.entries(o)) if (v === undefined || v === '') n.delete(k); else n.set(k, String(v)); return n; }, { replace: true }) };
}
export function Tabs({ name, value, options }: { name: string; value: string; options: [string, ReactNode][] }) {
  const { set } = useFilter();
  return <div className="tabs" role="group">{options.map(([v, l]) => <button key={v} type="button" aria-pressed={value === v} onClick={() => set({ [name]: v || undefined })}>{l}</button>)}</div>;
}
export function Search({ placeholder }: { placeholder: string }) {
  const { f, set } = useFilter(), [v, setV] = useState(f.q ?? '');
  useEffect(() => { const t = setTimeout(() => { if (v !== (f.q ?? '')) set({ q: v }); }, 300); return () => clearTimeout(t); }, [v]);
  return <input className="search" type="search" aria-label={placeholder} placeholder={placeholder} value={v} onChange={(e) => setV(e.target.value)} />;
}
export function Pager({ total, size = 50 }: { total: number; size?: number }) {
  const { f, set } = useFilter(), p = Number(f.page ?? 0), last = Math.max(0, Math.ceil(total / size) - 1);
  return <nav className="pager" aria-label="Pages"><span>{total ? `${count(p * size + 1)} to ${count(Math.min(total, (p + 1) * size))} of ${count(total)}` : ''}</span>{last > 0 && <><button type="button" className="btn" disabled={p === 0} onClick={() => set({ page: p - 1 || undefined }, true)}>Previous</button><button type="button" className="btn" disabled={p >= last} onClick={() => set({ page: p + 1 }, true)}>Next</button></>}</nav>;
}
export const MonthPick = ({ value, from, onChange, n = 14, label = 'Month' }: { value: string; from: string; onChange: (v: string) => void; n?: number; label?: string }) => <label className="inline">{label}<select value={value} onChange={(e) => onChange(e.target.value)}>{[...new Set([value, ...monthsBack(from, n)])].sort().reverse().map((m) => <option key={m} value={m}>{month(m)}</option>)}</select></label>;

/* ---------- messages ---------- */
let show: (m: string) => void = () => {};
export const toast = (m: string) => show(m);
export function Toasts() {
  const [m, set] = useState('');
  useEffect(() => { show = set; }, []);
  useEffect(() => { if (!m) return; const t = setTimeout(() => set(''), 6000); return () => clearTimeout(t); }, [m]);
  return <div className="toast" role="status" aria-live="polite">{m && <span><Icon n="check" />{m}</span>}</div>;
}

/* ---------- forms ---------- */
export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: (id: string, hintId?: string) => ReactNode }) {
  const id = useId();
  return <div className="field"><label htmlFor={id}>{label}</label>{hint && <span className="hint" id={`${id}h`}>{hint}</span>}{children(id, hint ? `${id}h` : undefined)}</div>;
}
export const Input = ({ label, hint, ...p }: { label: string; hint?: ReactNode } & React.InputHTMLAttributes<HTMLInputElement>) => <Field label={label} hint={hint}>{(id, h) => <input id={id} aria-describedby={h} {...p} />}</Field>;
export const Area = ({ label, hint, ...p }: { label: string; hint?: ReactNode } & React.TextareaHTMLAttributes<HTMLTextAreaElement>) => <Field label={label} hint={hint}>{(id, h) => <textarea id={id} rows={3} aria-describedby={h} {...p} />}</Field>;
export const Select = ({ label, hint, options, ...p }: { label: string; hint?: ReactNode; options: [string, string][] } & React.SelectHTMLAttributes<HTMLSelectElement>) => <Field label={label} hint={hint}>{(id, h) => <select id={id} aria-describedby={h} {...p}>{options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>}</Field>;
export const Check = ({ label, ...p }: { label: ReactNode } & React.InputHTMLAttributes<HTMLInputElement>) => <label className="check"><input type="checkbox" {...p} /><span>{label}</span></label>;

/** Every payment decision asks for a fresh authenticator code. A code works once. */
export function Code() {
  const me = useMe(), [v, set] = useState(''), [wait, setWait] = useState(0);
  const demo = async () => { const r = await get('/api/demo/code'); for (let s = Math.ceil(r.waitMs / 1000); s > 0; s--) { setWait(s); await new Promise((x) => setTimeout(x, 1000)); } setWait(0); set(r.code); };
  return <Field label="Authenticator code" hint="Six digits from your authenticator app. Each code works once.">{(id, h) => <div className="with-btn"><input id={id} aria-describedby={h} name="code" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required value={v} onChange={(e) => set(e.target.value.replace(/\D/g, ''))} />
    {me.demo && <button type="button" className="btn" disabled={wait > 0} onClick={demo}>{wait ? `Next code in ${wait} s` : 'Fill demo code'}</button>}</div>}</Field>;
}

type Values = Record<string, any>;
export function Form({ submit, danger, children, run, onDone, cancel }: { submit: string; danger?: boolean; children: ReactNode; run: (v: Values) => Promise<unknown>; onDone?: (r: any) => void; cancel?: () => void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const go = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); if (busy) return;
    const v: Values = Object.fromEntries(new FormData(e.currentTarget)); setBusy(true); setError('');
    try { const r = await run(v); setBusy(false); onDone?.(r); } catch (x) { setBusy(false); setError(x instanceof ApiError || x instanceof Error ? x.message : 'Something went wrong'); }
  };
  return <form onSubmit={go}>{children}{error && <p className="note critical" role="alert">{error}</p>}<div className="buttons"><button className={`btn ${danger ? 'danger' : 'primary'}`} disabled={busy}>{busy ? 'Working' : submit}</button>{cancel && <button type="button" className="btn" onClick={cancel}>Cancel</button>}</div></form>;
}
export function Dialog({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null), id = useId();
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className={wide ? 'wide' : undefined} aria-labelledby={id} onClose={onClose} onCancel={onClose}><div className="row"><h2 id={id}>{title}</h2><button type="button" className="icon-btn" aria-label="Close" onClick={onClose}><Icon n="x" /></button></div>{children}</dialog>;
}
/** A button that opens a form. The same pattern everywhere: read what will happen, fill in, confirm. */
export function Act({ label, title, submit, danger, primary, small, children, run, done, onDone, disabled }: { label: ReactNode; title: string; submit?: string; danger?: boolean; primary?: boolean; small?: boolean; children?: ReactNode; run: (v: Values) => Promise<unknown>; done?: string | ((r: any) => string); onDone?: (r: any) => void; disabled?: boolean }) {
  const [open, set] = useState(false);
  return <><button type="button" disabled={disabled} className={`btn ${primary ? 'primary' : ''} ${danger ? 'danger-line' : ''} ${small ? 'small' : ''}`} onClick={() => set(true)}>{label}</button>
    {open && <Dialog title={title} onClose={() => set(false)}><Form submit={submit ?? title} danger={danger} run={run} cancel={() => set(false)} onDone={(r) => { set(false); if (done) toast(typeof done === 'string' ? done : done(r)); onDone?.(r); }}>{children}</Form></Dialog>}</>;
}
export const Download = ({ href, children, primary }: { href: string; children: ReactNode; primary?: boolean }) => <a className={`btn ${primary ? 'primary' : ''}`} href={href} download><Icon n="down" />{children}</a>;
export const Ref = ({ children }: { children: ReactNode }) => <span className="ref">{children}</span>;
export const Amount = ({ c, strong }: { c: number | null | undefined; strong?: boolean }) => (strong ? <strong>{rand(c)}</strong> : <>{rand(c)}</>);
