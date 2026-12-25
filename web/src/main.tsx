import '@fontsource-variable/atkinson-hyperlegible-next/wght.css';
import '@fontsource-variable/atkinson-hyperlegible-mono/wght.css';
import './styles.css';
import { Component, useEffect, useRef, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { Me, useApi, watchSession } from './api.ts';
import { Toasts } from './ui.tsx';
import { Shell } from './shell.tsx';
import { Setup, SignIn } from './pages/signin.tsx';
import { Portal } from './pages/portal.tsx';

class Guard extends Component<{ children: ReactNode }, { bad: boolean }> {
  state = { bad: false };
  static getDerivedStateFromError() { return { bad: true }; }
  render() { return this.state.bad ? <main className="lone"><h1>This screen could not be shown</h1><p>Nothing was changed. Reload the page; if it happens again, tell the service desk what you were doing.</p><button className="btn primary" onClick={() => location.assign('/')}>Start again</button></main> : this.props.children; }
}
function App() {
  const q = useApi('/api/me'), me = q.data, asking = useRef(false);
  useEffect(() => watchSession(() => { if (asking.current) return; asking.current = true; void q.reload().finally(() => { asking.current = false; }); }), [q.reload]);
  if (!me) return q.error ? <main className="lone"><h1>PayStue is not reachable</h1><p>{q.error.message}</p><button className="btn primary" onClick={() => location.reload()}>Try again</button></main> : <main className="lone"><p role="status">Loading</p></main>;
  return <Me.Provider value={me}>
    {me.env !== 'production' && <div className="env" role="note"><b>{me.env === 'parallel' ? 'Parallel run' : 'Test environment'}</b> Sample people and simulated banks. No money moves.</div>}
    <Routes><Route path="/setup" element={<Setup />} /><Route path="*" element={!me.session ? <SignIn /> : me.session.kind === 'user' ? <Shell /> : <Portal />} /></Routes>
    <Toasts />
  </Me.Provider>;
}
createRoot(document.getElementById('root')!).render(<Guard><BrowserRouter><App /></BrowserRouter></Guard>);
