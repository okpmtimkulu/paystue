import { useEffect, useRef, useState } from 'react';
import { CATEGORY, month, monthShort, rand, short } from './format.ts';

/** Colour belongs to the category and never moves, whatever is on the chart. */
export const SERIES = ['MEAL', 'ACCOMMODATION', 'TRANSPORT', 'BOOKS', 'TUITION'];
export const Legend = ({ keys, values }: { keys: string[]; values?: Record<string, string> }) => <ul className="legend">{keys.map((c) => <li key={c}><i style={{ background: `var(--c${SERIES.indexOf(c) + 1})` }} />{CATEGORY[c]}{values && <b>{values[c]}</b>}</li>)}</ul>;

const ticks = (max: number) => { const raw = max / 4, p = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].map((x) => x * p).find((x) => x >= raw)!; return Array.from({ length: Math.ceil(max / step) + 1 }, (_, i) => i * step); };
/** Money paid per month, stacked by category. */
export function MonthColumns({ rows, months, selected, onSelect }: { rows: { month: string; category: string; amount: number; count: number }[]; months: string[]; selected?: string; onSelect?: (m: string) => void }) {
  const box = useRef<HTMLDivElement>(null), [w, setW] = useState(640), [hover, setHover] = useState<string | null>(null), [table, setTable] = useState(false);
  useEffect(() => { const el = box.current; if (!el) return; const ro = new ResizeObserver(() => setW(el.clientWidth)); ro.observe(el); return () => ro.disconnect(); }, [table]);
  const at = (m: string, c: string) => rows.find((r) => r.month === m && r.category === c)?.amount ?? 0, sum = (m: string) => SERIES.reduce((n, c) => n + at(m, c), 0), keys = SERIES.filter((c) => rows.some((r) => r.category === c));
  if (!rows.length) return <p className="empty">No payments have settled in this year yet.</p>;
  const h = 250, left = 58, bottom = 26, top = 10, ts = ticks(Math.max(...months.map(sum))), max = ts.at(-1)!, y = (v: number) => top + (h - top - bottom) * (1 - v / max), slot = (w - left) / months.length, bw = Math.min(24, slot * 0.55);
  const tip = hover && { m: hover, x: left + slot * months.indexOf(hover) + slot / 2 };
  return <div className="chart"><div className="row"><Legend keys={keys} /><button type="button" className="link" onClick={() => setTable(!table)}>{table ? 'Show chart' : 'Show as table'}</button></div>
    {table ? <div className="scroll"><table><thead><tr><th>Month</th>{keys.map((c) => <th key={c} className="n">{CATEGORY[c]}</th>)}<th className="n">Total</th></tr></thead><tbody>{months.filter((m) => sum(m)).map((m) => <tr key={m}><td data-l="Month">{month(m)}</td>{keys.map((c) => <td key={c} className="n" data-l={CATEGORY[c]}>{rand(at(m, c))}</td>)}<td className="n" data-l="Total"><strong>{rand(sum(m))}</strong></td></tr>)}</tbody></table></div>
    : <div ref={box} className="plot" onMouseLeave={() => setHover(null)}><svg width={w} height={h} role="group" aria-label="Paid to beneficiaries per month by category">
      {ts.map((t) => <g key={t}><line x1={left} x2={w} y1={y(t)} y2={y(t)} className={t ? 'grid' : 'axis'} /><text x={left - 8} y={y(t) + 4} textAnchor="end">{t ? short(t) : '0'}</text></g>)}
      {months.map((m, i) => {
        let base = 0; const x = left + slot * i + (slot - bw) / 2, seg = SERIES.filter((c) => at(m, c));
        return <g key={m} tabIndex={sum(m) ? 0 : -1} role={onSelect ? 'button' : 'img'} aria-label={`${month(m)}, ${rand(sum(m))}`} className="col" onMouseEnter={() => setHover(m)} onFocus={() => setHover(m)} onBlur={() => setHover(null)} onClick={() => onSelect?.(m)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect?.(m); } }}>
          <rect x={left + slot * i} y={top} width={slot} height={h - top} className={hover === m ? 'band on' : 'band'} />
          {seg.map((c, j) => { const v = at(m, c), y1 = y(base + v), y0 = y(base) - (j ? 2 : 0); base += v; const hh = Math.max(1, y0 - y1), r = j === seg.length - 1 ? Math.min(4, hh) : 0; return <path key={c} fill={`var(--c${SERIES.indexOf(c) + 1})`} d={`M${x} ${y1 + hh}V${y1 + r}q0-${r} ${r}-${r}h${bw - 2 * r}q${r} 0 ${r} ${r}V${y1 + hh}z`} />; })}
          <text x={left + slot * i + slot / 2} y={h - 7} textAnchor="middle" className={selected === m ? 'sel' : undefined}>{monthShort(m)}</text></g>;
      })}</svg>
      {tip && sum(tip.m) > 0 && <div className="tip" style={{ left: Math.min(Math.max(tip.x, 110), w - 110) }}><b>{month(tip.m)}</b>{keys.filter((c) => at(tip.m, c)).map((c) => <span key={c}><i style={{ background: `var(--c${SERIES.indexOf(c) + 1})` }} />{CATEGORY[c]}<em>{rand(at(tip.m, c))}</em></span>)}<span className="sum">Total<em>{rand(sum(tip.m))}</em></span></div>}</div>}</div>;
}
/** One bar of parts, used for a student's year. */
export const Split = ({ parts }: { parts: { key: string; amount: number }[] }) => <div className="split" aria-hidden="true">{parts.map((p) => <i key={p.key} style={{ flexGrow: p.amount, background: `var(--c${SERIES.indexOf(p.key) + 1})` }} />)}</div>;
export const Meter = ({ part, whole, label }: { part: number; whole: number; label: string }) => <div className="meter" role="img" aria-label={label}><i style={{ width: `${whole > 0 ? Math.max(0, Math.min(100, (part / whole) * 100)) : 0}%` }} /></div>;
