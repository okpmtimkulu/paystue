import { useState } from 'react';
import { NavLink, Route, Routes } from 'react-router-dom';
import { ask, post, signOut, useApi, useMe } from '../api.ts';
import { Legend, SERIES, Split } from '../charts.tsx';
import { CATEGORY, date, month, monthEnd, monthsBack, plural, rand, when } from '../format.ts';
import { Act, Area, Download, Empty, Form, Icon, Input, Load, Note, Page, Ref, Select, Status, toast, Yes } from '../ui.tsx';
import { Mark } from '../shell.tsx';
import { DemoSms } from './signin.tsx';
import { Thread } from './control.tsx';

export function Portal() {
  const me = useMe(), q = useApi('/api/my', 15_000);
  return <div className="portal"><a className="skip" href="#main">Skip to content</a><header><div><span className="brand"><Mark /><span>PayStue</span></span><button type="button" className="link" onClick={signOut}><Icon n="out" />Sign out</button></div></header>
    <nav aria-label="Main">{([['/', 'Payments', 'list'], ['/statements', 'Statements', 'file'], ['/bank', 'Bank account', 'card'], ['/help', 'Help', 'chat']] as const).map(([to, l, i]) => <NavLink key={to} to={to} end={to === '/'}><Icon n={i} />{l}</NavLink>)}</nav>
    <main id="main"><Load q={q}>{(d) => <Routes><Route path="/" element={<Home d={d} />} /><Route path="/statements" element={<Statements d={d} />} /><Route path="/bank" element={<Bank d={d} />} /><Route path="/help" element={<Help d={d} />} /><Route path="*" element={<Page title="Page not found"><p>Choose a page from the menu.</p></Page>} /></Routes>}</Load>
      <footer><p>{me.contact.name}, {me.contact.title?.toLowerCase().includes('contact') ? 'your PayStue contact' : me.contact.title}<br /><a href={`tel:${me.contact.phone.replace(/\s/g, '')}`}>{me.contact.phone}</a> <a href={`mailto:${me.contact.email}`}>{me.contact.email}</a><br />{me.contact.hours}</p></footer></main></div>;
}

/** What a payment's status means for the person waiting for it, in their words. */
function meaning(p: any, mine: boolean) {
  const v = p.method === 'CASH_VOUCHER';
  switch (p.status) {
    case 'PAID': return v ? `Collected ${when(p.settled_at)}` : `${mine ? `In your account ending ${p.last4}` : `Paid to ${p.payee}`} since ${when(p.settled_at)}`;
    case 'SUBMITTED': return v ? `Collect it before ${date(p.expires_at)} with the voucher and PIN we sent you` : 'On its way. Banks usually show it the same day.';
    case 'PENDING': return `Planned for ${date(p.payment_date)}, waiting for approval`;
    case 'FAILED': return `Did not go through. ${p.status_reason ?? ''}`;
    case 'REJECTED': return `Not paid. ${p.status_reason ?? 'Ask the Bursary Office.'}`;
    case 'REVERSED': return 'The University took this payment back.';
    default: return 'Returned to the University.';
  }
}
function Home({ d }: { d: any }) {
  const student = d.kind === 'STUDENT', own = d.recent.filter((p: any) => !student || p.payee_kind === 'STUDENT'), last = own.find((p: any) => p.status === 'PAID'), next = d.recent.filter((p: any) => ['PENDING', 'SUBMITTED'].includes(p.status)), paid = d.recent.filter((p: any) => p.status === 'PAID');
  const parts = SERIES.map((c) => ({ key: c, amount: paid.filter((p: any) => p.category === c && p.settled_at.slice(0, 4) === (last ?? paid[0])?.settled_at.slice(0, 4)).reduce((n: number, p: any) => n + p.amount, 0) })).filter((p) => p.amount), months = [...new Set<string>(d.recent.map((p: any) => p.period))].sort().reverse();
  return <Page title={d.name}>
    {last ? <div className="hero"><p>Last payment</p><strong>{rand(last.amount)}</strong><p>{CATEGORY[last.category]} for {month(last.period)}. {meaning(last, true)}.</p></div> : <div className="hero"><p>No payments yet</p><strong>{rand(0)}</strong><p>You get an SMS when the first one is paid.</p></div>}
    {d.failed_last4 && <Note tone="critical"><b>We could not verify your account ending {d.failed_last4}.</b> {d.failed_reason}. <NavLink to="/bank">Correct your bank details</NavLink> so you can be paid.</Note>}
    {d.held > 0 && <Note tone="warning"><b>{plural(d.held, 'payment')} being checked.</b> We look at anything unusual before it is paid, to protect your money. You do not have to do anything.</Note>}
    {!student && !d.accredited && <Note tone="critical">Your accreditation is not current, so rent cannot be paid. Contact the University housing office.</Note>}
    {next.length > 0 && <section className="section"><h2>Coming up</h2><ul className="pays">{next.slice(0, 10).map((p: any) => <Pay key={p.id} p={p} student={student} />)}</ul></section>}
    {student && parts.length > 0 && <section className="section"><h2>Paid for you in {(last ?? paid[0]).settled_at.slice(0, 4)}</h2><Split parts={parts} /><Legend keys={parts.map((p) => p.key)} values={Object.fromEntries(parts.map((p) => [p.key, rand(p.amount)]))} /></section>}
    {!student && <section className="section"><h2>Received this year</h2><p className="big">{rand(d.year.total)}</p><p>{plural(d.year.n, 'payment')}{d.capacity && `, accredited for ${plural(d.capacity, 'bed')} until ${date(d.accredited_to)}`}</p></section>}
    {months.map((m) => { const rows = d.recent.filter((p: any) => p.period === m && !next.includes(p)); return rows.length > 0 && <section key={m} className="section"><h2>{month(m)}</h2><ul className="pays">{rows.map((p: any) => <Pay key={p.id} p={p} student={student} />)}</ul></section>; })}
    {!d.recent.length && <Empty>Your payments will be listed here.</Empty>}</Page>;
}
const Pay = ({ p, student }: { p: any; student: boolean }) => <li><details><summary><span><b>{student ? CATEGORY[p.category] : p.student}</b><Status s={p.status} label={p.status === 'SUBMITTED' ? (p.method === 'CASH_VOUCHER' ? 'Ready to collect' : 'On its way') : undefined} /></span><strong>{rand(p.amount)}</strong></summary>
  <div className="sub"><p>{meaning(p, student ? p.payee_kind === 'STUDENT' : true)}</p><p>{student ? `Paid by the University from ${p.funder} funds` : `${CATEGORY[p.category]}, ${month(p.period)}`}{p.rail_ref && <>, bank reference <Ref>{p.rail_ref}</Ref></>}</p>{['PAID', 'FAILED', 'REJECTED'].includes(p.status) && <Ask payment={p} />}</div></details></li>;
const Ask = ({ payment }: { payment?: any }) => { const me = useMe(); return <Act small={!!payment} primary={!payment} label={payment ? 'Ask about this payment' : 'Ask a question'} title={payment ? `${CATEGORY[payment.category]}, ${rand(payment.amount)}` : 'Ask a question'} submit="Send" done={(r) => `Sent. Your reference is ${r.ticket_no ?? r.no ?? 'in Help'}.`} run={(v) => post('/api/my/tickets', { ...v, paymentId: payment?.id })}><Select label="What is it about?" name="topic" options={Object.entries<any>(me.topics).filter(([k]) => k !== 'INTEGRATION').map(([k, t]) => [k, t.label])} /><Area label="Tell us more" name="body" required minLength={5} /></Act>; };

function Statements({ d }: { d: any }) {
  const me = useMe(), now = me.today.slice(0, 7), [from, setFrom] = useState(`${now.slice(0, 4)}-01`), [to, setTo] = useState(now), opts = monthsBack(now, 24);
  return <Page title="Statements" about="A PDF of every payment with dates and bank references. Your landlord or sponsor can use it as proof."><div className="form-row">{([['From', from, setFrom], ['To', to, setTo]] as const).map(([l, v, s]) => <label key={l} className="field">{l}<select value={v} onChange={(e) => s(e.target.value)}>{opts.map((m) => <option key={m} value={m}>{month(m)}</option>)}</select></label>)}</div>
    {from <= to ? <Download primary href={`/api/my/statement?from=${from}-01&to=${monthEnd(to)}`}>Download statement</Download> : <Note tone="warning">The first month must be before the last.</Note>}
    {d.invoices.length > 0 && <section className="section"><h2>Service fee invoices</h2><p>A fixed amount for each accommodation payment you receive.</p><ul className="pays">{d.invoices.map((i: any) => <li key={i.id} className="flat"><span><b>{month(i.period)}</b><Status s={i.status} label={i.status === 'ISSUED' ? 'To pay' : undefined} /></span><strong>{rand(i.total)}</strong><a className="btn small" href={`/api/my/invoices/${i.id}/pdf`} download>PDF</a></li>)}</ul></section>}
    <section className="section"><h2>Your information</h2><p>You may see everything we hold about you, and who looked at it.</p><Download href="/api/my/data">Download my data</Download></section></Page>;
}
function Bank({ d }: { d: any }) {
  const me = useMe(), [otp, setOtp] = useState<string | null>(null), [r, setR] = useState<any>(null);
  return <Page title="Bank account">
    {d.payout_method === 'CASH_VOUCHER' && !d.last4 ? <div className="hero"><p>You are paid by</p><strong>Cash voucher</strong><p>Each voucher and PIN comes to your cell phone. Add a bank account below to be paid straight into it.</p></div> : d.last4 ? <div className="hero"><p>You are paid into</p><strong>{d.bank_name}</strong><p>Account ending {d.last4}, verified by the bank on {date(d.verified_at)}</p></div> : <Note tone="critical"><b>No verified account.</b> Add one below, otherwise you cannot be paid.</Note>}
    {r && <Note tone={r.outcome === 'VERIFIED' ? 'good' : 'warning'}><Yes ok={r.outcome === 'VERIFIED'}>{r.outcome === 'VERIFIED' ? `The bank verified your account ending ${r.last4}. ${r.changed ? 'We may check the first payment by phone.' : ''}` : r.reason}</Yes></Note>}
    <section className="section"><h2>{d.last4 ? 'Change your account' : 'Add an account'}</h2>{!otp ? <><p>The account must be in your own name. We send a code to {d.cell ?? 'your cell number'} first, so nobody else can change it.</p><Form submit="Send me a code" run={async () => setOtp((await ask('/api/my/bank/code')).id)}><></></Form></>
      : <><DemoSms number={d.external_no} /><Form submit="Verify and save" run={(v) => post('/api/my/bank', { ...v, otpId: otp })} onDone={(x) => { setR(x); setOtp(null); toast(x.outcome === 'VERIFIED' ? 'Account verified' : 'Saved'); }} cancel={() => setOtp(null)}><Input label="Code from the SMS" name="code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} required /><Select label="Bank" name="branch" options={Object.entries<any>(me.banks).map(([k, x]) => [k, x.name])} /><Input label="Account number" name="account" inputMode="numeric" required /><Select label="Type of account" name="type" options={[['TRANSACTION', 'Cheque or transmission'], ['SAVINGS', 'Savings']]} /><Input label="Account holder" name="holder" defaultValue={d.name} required /></Form></>}</section>
    <Note><b>We never phone to ask for your PIN, password or code.</b> If someone does, hang up and call {me.contact.phone}.</Note></Page>;
}
function Help({ d }: { d: any }) {
  const q = useApi('/api/my/tickets', 15_000), [n, setN] = useState(0);
  return <Page title="Help" actions={<Ask />}><section className="section"><h2>Your questions</h2><Load q={q}>{(t) => (t.length ? <ul className="pays">{t.map((x: any) => <li key={x.id}><details open={x.status !== 'RESOLVED'}><summary><span><b>{x.subject}</b><Status s={x.status} label={x.status === 'WAITING' ? 'We replied' : x.status === 'OPEN' ? 'With us' : 'Answered'} /></span><span className="sub">{x.ticket_no}</span></summary><Thread messages={x.messages} me="person" /><Form key={n} submit="Send" run={(v) => post(`/api/my/tickets/${x.id}/reply`, v)} onDone={() => setN(n + 1)}><Area label="Reply" name="body" required rows={2} /></Form></details></li>)}</ul> : <Empty>You have not asked anything yet.</Empty>)}</Load></section>
    <section className="section faq"><h2>Good to know</h2>{([['When will I be paid?', 'The University decides the pay day. Once it is approved, banks usually show the money the same day.'], ['Does this cost me anything?', d.kind === 'STUDENT' ? 'No. You always get the full amount the University approved.' : 'You pay a fixed service fee per payment. It is invoiced monthly and never taken off the rent.'], ['My payment failed. What now?', 'Correct your bank account here. The University can then pay it again.'], ['Someone else changed my account', 'Call us at once. We hold payments after a change so there is time to stop it.']] as const).map(([a, b]) => <details key={a}><summary>{a}</summary><p>{b}</p></details>)}</section></Page>;
}
