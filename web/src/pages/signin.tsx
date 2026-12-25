import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ask, post, useApi, useMe } from '../api.ts';
import { Field, Form, Input, Note } from '../ui.tsx';
import { Mark } from '../shell.tsx';
import { when } from '../format.ts';

export function SignIn() {
  const me = useMe(), [sp] = useSearchParams(), [staff, setStaff] = useState(location.hash === '#staff' || sp.has('problem'));
  useEffect(() => { document.title = 'Sign in | PayStue'; }, []);
  return <div className="door"><header><Mark /><span>PayStue</span></header>
    <main><section className="door-form"><h1>{staff ? 'Staff sign-in' : 'See what you were paid, and when'}</h1>
      {!staff && <p className="lead">For students and accommodation providers of the University of Venda.</p>}
      {sp.get('problem') && <p className="note critical" role="alert">{sp.get('problem')}</p>}
      {staff ? <Staff /> : <Cell />}
      <p className="switch">{staff ? 'Student or accommodation provider?' : 'University or PayStue staff?'} <button type="button" className="link" onClick={() => setStaff(!staff)}>{staff ? 'Sign in with your cell number' : 'Go to staff sign-in'}</button></p>
      {me.contact.phone && <p className="help">Need help? Call {me.contact.phone}<br />{me.contact.hours}</p>}
    </section>{me.demo && <Demo staff={staff} />}</main></div>;
}
function Cell() {
  const [sent, setSent] = useState<{ id: string; number: string } | null>(null);
  if (!sent) return <Form submit="Send me a code" run={async (v) => setSent({ id: (await ask('/api/auth/otp/request', { number: v.number })).id, number: v.number })}><Input label="Student or provider number" name="number" required autoComplete="username" placeholder="For example 26010001" /></Form>;
  return <><p>If {sent.number} is on our records, a code was sent to the cell number we hold. It works for five minutes.</p>
    <Form submit="Sign in" run={(v) => post('/api/auth/otp/verify', { id: sent.id, code: v.code })} cancel={() => setSent(null)}><Input label="Code from the SMS" name="code" required inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus /></Form>
    <DemoSms number={sent.number} /></>;
}
export function DemoSms({ number }: { number: string }) {
  const me = useMe(), q = useApi(me.demo ? `/api/demo/messages?number=${encodeURIComponent(number)}` : null, 2000), m = q.data?.[0];
  return me.demo && m ? <Note><b>Demo phone</b>, {when(m.at)}<br />{m.body}</Note> : null;
}
function Staff() {
  const me = useMe();
  return <>{me.sso && <><a className="btn primary block" href="/api/auth/sso/start">Sign in with Microsoft</a><p className="or">or use your PayStue account</p></>}
    <Form submit="Sign in" run={(v) => post('/api/auth/login', v)}><Input label="E-mail" name="email" type="email" required autoComplete="username" /><Input label="Password" name="password" type="password" required autoComplete="current-password" />
      <Input label="Authenticator code" name="code" required inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} /></Form></>;
}
function Demo({ staff }: { staff: boolean }) {
  const q = useApi('/api/demo/accounts', 20_000), d = q.data, [busy, setBusy] = useState(''), [error, setError] = useState('');
  if (!d || (!d.users.length && !d.people.length)) return null;
  const go = async (k: string, fn: () => Promise<unknown>) => { setBusy(k); setError(''); try { await fn(); } catch (e) { setError((e as Error).message); } setBusy(''); };
  const person = async (n: string) => { const { id } = await ask('/api/auth/otp/request', { number: n }); await new Promise((r) => setTimeout(r, 300)); const m = await (await fetch(`/api/demo/messages?number=${n}`)).json(), code = /\b(\d{6})\b/.exec(m[0]?.body ?? '')?.[1] ?? ''; await post('/api/auth/otp/verify', { id, code }); };
  return <aside className="demo"><h2>Try it as</h2><p>Sample accounts, in test environments only.</p>{error && <p className="note critical">{error}</p>}
    <ul>{staff ? d.users.map((u: any) => <li key={u.email}><button type="button" disabled={!!busy} onClick={() => go(u.email, async () => { await new Promise((r) => setTimeout(r, u.waitMs)); await post('/api/auth/login', { email: u.email, password: d.password, code: u.code }); })}><b>{u.name}</b><span>{busy === u.email && u.waitMs ? 'Waiting for the next sign-in code' : u.role}</span></button></li>)
      : d.people.map((p: any, i: number) => <li key={p.external_no}><button type="button" disabled={!!busy} onClick={() => go(p.external_no, () => person(p.external_no))}><b>{p.name}</b><span>{p.kind === 'PROVIDER' ? 'Accommodation provider' : i ? 'Student without a bank account' : 'Student'}, {p.external_no}</span></button></li>)}</ul></aside>;
}

export function Setup() {
  const token = location.hash.slice(1), nav = useNavigate(), [s, set] = useState<any>(null), [error, setError] = useState('');
  useEffect(() => { document.title = 'Set up your account | PayStue'; ask('/api/auth/setup/begin', { token }).then(set, (e) => setError(e.message)); }, []);
  return <div className="door"><header><Mark /><span>PayStue</span></header><main><section className="door-form"><h1>Set up your account</h1>{error && <p className="note critical" role="alert">{error}</p>}
    {s && <><p>{s.name}, {s.email}</p><Form submit="Finish set-up" run={async (v) => { if (v.password !== v.again) throw new Error('The two passwords are different'); await ask('/api/auth/setup/finish', { token, password: v.password, code: v.code }); }} onDone={() => { history.replaceState(null, '', '/setup'); nav('/#staff'); }}>
      <Input label="Choose a password" hint="At least 12 characters. A short sentence works well." name="password" type="password" minLength={12} required autoComplete="new-password" /><Input label="Type it again" name="again" type="password" required autoComplete="new-password" />
      <Field label="Add PayStue to your authenticator app">{() => <div className="qr"><img src={s.qr} width="180" height="180" alt="QR code for your authenticator app" /><span>Scan this, or type the key<br /><span className="ref">{s.secret.match(/.{1,4}/g).join(' ')}</span></span></div>}</Field>
      <Input label="Code shown in the app" name="code" required inputMode="numeric" pattern="\d{6}" maxLength={6} /></Form></>}</section></main></div>;
}
