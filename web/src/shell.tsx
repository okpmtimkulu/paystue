import { useEffect, useState } from 'react';
import { NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { signOut, useCan, useMe } from './api.ts';
import { Icon, Page } from './ui.tsx';
import { Overview } from './pages/overview.tsx';
import { Batches, Batch, Exceptions, Payments, Payment } from './pages/payments.tsx';
import { People, Person } from './pages/people.tsx';
import { Charges, Funding, Invoice, Recon, Recons } from './pages/money.tsx';
import { Report, Reports } from './pages/reports.tsx';
import { Audit, Files, Incidents, Queries, Query, Settings, Users } from './pages/control.tsx';

export const Mark = () => <svg className="mark" viewBox="0 0 22 16" aria-hidden="true"><path d="M0 0h22v3.5H0z" fill="#f2a600" /><path d="M0 6h22v3.5H0z" fill="currentColor" /><path d="M0 12h13v3.5H0z" fill="#00b894" /></svg>;
export function Shell() {
  const me = useMe(), can = useCan(), [open, setOpen] = useState(false), loc = useLocation();
  useEffect(() => { setOpen(false); window.scrollTo(0, 0); }, [loc.pathname]);
  const users = ['psp_admin', 'univ_approver', 'univ_auditor'].includes(me.session.role);
  const nav: [string, [string, string][]][] = [
    ['', [['/', 'Overview']]],
    ['Pay', [['/batches', 'Batches'], ['/exceptions', 'Exceptions'], ['/payments', 'Payments']]],
    ['People', [['/students', 'Students'], ['/providers', 'Accommodation providers']]],
    ['Money', [['/funding', 'Funding'], ['/reconciliation', 'Reconciliation'], ['/charges', 'Charges']]],
    ['Records', [['/reports', 'Reports'], ['/its', 'ITS link'], ...(can('audit.read') ? [['/audit', 'Audit trail'] as [string, string]] : [])]],
    ['Service', [['/queries', 'Queries'], ['/incidents', 'Incidents'], ['/settings', 'Settings'], ...(users ? [['/users', 'Users'] as [string, string]] : [])]],
  ];
  return <div className="shell"><a className="skip" href="#main">Skip to content</a>
    <aside className={open ? 'open' : undefined}><div className="brand"><Mark /><span>PayStue</span><button type="button" className="icon-btn menu" aria-expanded={open} aria-label="Menu" onClick={() => setOpen(!open)}><Icon n={open ? 'x' : 'menu'} /></button></div>
      <nav aria-label="Main">{nav.map(([g, items]) => <div key={g}>{g && <h2>{g}</h2>}{items.map(([to, l]) => <NavLink key={to} to={to} end={to === '/'}>{l}</NavLink>)}</div>)}</nav>
      <div className="whoami"><b>{me.session.name}</b><span>{me.roles[me.session.role].label}<br />{me.roles[me.session.role].org}</span><button type="button" className="link" onClick={signOut}><Icon n="out" />Sign out</button></div></aside>
    <main id="main"><Routes>
      <Route path="/" element={<Overview />} /><Route path="/batches" element={<Batches />} /><Route path="/batches/:id" element={<Batch />} /><Route path="/exceptions" element={<Exceptions />} />
      <Route path="/payments" element={<Payments />} /><Route path="/payments/:id" element={<Payment />} /><Route path="/students" element={<People key="s" kind="STUDENT" />} /><Route path="/providers" element={<People key="p" kind="PROVIDER" />} /><Route path="/people/:id" element={<Person />} />
      <Route path="/funding" element={<Funding />} /><Route path="/reconciliation" element={<Recons />} /><Route path="/reconciliation/:id" element={<Recon />} /><Route path="/charges" element={<Charges />} /><Route path="/charges/:id" element={<Invoice />} />
      <Route path="/reports" element={<Reports />} /><Route path="/reports/:id" element={<Report />} /><Route path="/its" element={<Files />} /><Route path="/audit" element={<Audit />} />
      <Route path="/queries" element={<Queries />} /><Route path="/queries/:id" element={<Query />} /><Route path="/incidents" element={<Incidents />} /><Route path="/settings" element={<Settings />} /><Route path="/users" element={<Users />} />
      <Route path="*" element={<Page title="Page not found"><p>Check the address, or choose a page from the menu.</p></Page>} />
    </Routes></main></div>;
}
