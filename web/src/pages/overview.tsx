import { Link } from 'react-router-dom';
import { useApi, useMe } from '../api.ts';
import { Meter, MonthColumns } from '../charts.tsx';
import { count, date, lower, month, plural, rand } from '../format.ts';
import { Empty, Facts, Load, MonthPick, Page, Section, Status, Table, useFilter } from '../ui.tsx';

export function Overview() {
  const me = useMe(), { f, set } = useFilter(), period = f.month ?? me.latestPeriod, q = useApi(`/api/overview?period=${period}`, 20_000), year = period.slice(0, 4);
  return <Page title="Overview" actions={<MonthPick value={period} from={me.today.slice(0, 7)} onChange={(m) => set({ month: m })} />}><Load q={q}>{(d) => {
    const pools = Object.entries<any>(d.byFunder), sum = (k: string) => pools.reduce((n, [, b]) => n + b[k], 0), late = d.tickets.late;
    return <>
      <dl className="figures"><div><dt>Available to pay out</dt><dd>{rand(sum('available'))}</dd></div><div><dt>Held in trust</dt><dd>{rand(sum('trust'))}</dd></div><div><dt>Paid in {month(period).split(' ')[0]}</dt><dd>{rand(d.month.paid)}</dd></div>
        <div><dt>Settled within 24 hours</dt><dd>{d.sla.n ? `${((d.sla.ok / d.sla.n) * 100).toFixed(d.sla.ok === d.sla.n ? 0 : 1)}%` : 'No payments'}</dd></div></dl>
      <div className="cols"><Section title="Waiting for a decision" className="wide" aside={<Link to="/batches">All batches</Link>}>
        {d.waiting.length ? <ul className="queue">{d.waiting.map((b: any) => <li key={b.id}><div><Link to={`/batches/${b.id}`}>{b.description}</Link><span className="sub">{b.batch_no}, pays {date(b.payment_date)}{b.urgent && <b className="urgent">Urgent</b>}</span>{b.status_note && <span className="sub">{b.status_note}</span>}</div><div className="right"><strong>{rand(b.total)}</strong><span className="sub">{plural(b.count, 'payment')}</span></div><Status s={b.status} label={b.status === 'IN_REVIEW' ? 'Has held payments' : undefined} /></li>)}</ul> : <Empty>Nothing is waiting. New files from ITS appear here.</Empty>}</Section>
        <Section title="Stopped by a control" aside={<Link to="/exceptions">Work through them</Link>}>{d.open.length ? <ul className="queue tight">{d.open.map((o: any) => <li key={o.rule}><Link to={`/exceptions?rule=${o.rule}`}>{me.rules[o.rule].title}</Link><div className="right">{count(o.count)}<span className="sub">{rand(o.amount)}</span></div></li>)}</ul> : <Empty>No payments are held.</Empty>}</Section></div>
      <div className="cols"><Section title={`Paid to students and providers, ${year}`} className="wide"><MonthColumns rows={d.monthly} months={Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`)} selected={period} onSelect={(m) => set({ month: m })} /></Section>
        <Section title={month(period)}><Facts items={[['Funds loaded', rand(d.month.loaded)], ['Paid out', rand(d.month.paid)], ['Returned or reversed', rand(d.month.back)], ['Typical time to settle', d.sla.median === null ? null : `${Number(d.sla.median).toFixed(1)} hours`], ['Open queries', <Link to="/queries">{count(d.tickets.open)}{late ? `, ${count(late)} late` : ''}</Link>]]} />
          <h3>Instructed this month</h3>{d.status.length ? <ul className="tally">{['PAID', 'SUBMITTED', 'PENDING', 'HELD', 'FAILED', 'REJECTED', 'REVERSED', 'REFUNDED'].map((s) => d.status.find((x: any) => x.status === s)).filter(Boolean).map((s: any) => <li key={s.status}><Status s={s.status} /><span>{count(s.count)}</span><span>{rand(s.amount)}</span></li>)}</ul> : <Empty>No instructions received in this month.</Empty>}</Section></div>
      <Section title="University funds held in trust" aside={<Link to="/funding">Funding</Link>}><Table k={(r) => r[0]} rows={pools} cols={[{ h: 'Funder', v: ([c]) => <><b>{c}</b><span className="sub">{me.funders.find((x: any) => x.code === c)?.name}</span></> }, { h: 'Available', n: true, v: ([, b]) => rand(b.available) }, { h: 'In clearing', n: true, v: ([, b]) => rand(b.clearing) }, { h: 'Uncollected vouchers', n: true, v: ([, b]) => rand(b.vouchers) }, { h: 'In trust', n: true, v: ([, b]) => <strong>{rand(b.trust)}</strong> }, { h: 'Share available', v: ([c, b]) => <Meter part={b.available} whole={b.trust} label={`${lower(c)}: ${rand(b.available)} of ${rand(b.trust)} is available`} /> }]}
        foot={['All funders', rand(sum('available')), rand(sum('clearing')), rand(sum('vouchers')), rand(sum('trust')), null]} /></Section></>;
  }}</Load></Page>;
}
