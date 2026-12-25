import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';

export class ApiError extends Error {
  status: number; code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}

/* After any change every mounted query reloads, so no screen shows figures from before the action. */
let version = 0;
const listeners = new Set<() => void>();
export const refresh = () => { version++; for (const l of listeners) l(); };
/** Who is signed in may have changed: only that question is asked again, once, however many screens noticed. */
let onSession: () => void = () => {};
const sessionChanged = () => onSession();
export const watchSession = (f: () => void) => { onSession = f; };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

async function call(method: string, path: string, body?: unknown, type?: string): Promise<any> {
  let r: Response;
  try {
    r = await fetch(path, { method, headers: { ...(method !== 'GET' && { 'x-paystue': '1' }), ...(body !== undefined && { 'content-type': type ?? 'application/json' }) }, body: body === undefined ? undefined : type ? (body as Blob) : JSON.stringify(body) });
  } catch { throw new ApiError(0, 'OFFLINE', 'No connection. Check your internet and try again.'); }
  const data = await r.json().catch(() => null);
  if (!r.ok) {
    if (r.status === 401 && data?.code === 'SIGN_IN') sessionChanged();
    throw new ApiError(r.status, data?.code ?? 'ERROR', data?.message ?? 'Something went wrong. Please try again.');
  }
  return data;
}
export const get = (path: string) => call('GET', path);
const change = async (method: string, path: string, body: unknown = {}, type?: string) => { const r = await call(method, path, body, type); refresh(); return r; };
export const post = (path: string, body?: unknown) => change('POST', path, body);
export const put = (path: string, body?: unknown) => change('PUT', path, body);
export const upload = (path: string, file: File, type = 'text/plain') => change('POST', path, file, type);
/** Asks for something without disturbing the rest of the screen. */
export const ask = (path: string, body: unknown = {}) => call('POST', path, body);

export interface Query { data: any; error: ApiError | null; loading: boolean; reload: () => Promise<void> }
/** Loads a path, keeps the last answer on screen while refreshing. */
export function useApi(path: string | null, everyMs = 0): Query {
  const v = useSyncExternalStore(subscribe, () => version), [state, set] = useState<Omit<Query, 'reload'> & { path: string | null }>({ data: null, error: null, loading: true, path: null }), seq = useRef(0);
  const load = useCallback(async () => {
    if (!path) return;
    const n = ++seq.current;
    try { const data = await get(path); if (n === seq.current) set({ data, error: null, loading: false, path }); }
    catch (e) { if (n === seq.current) set((s) => ({ data: s.path === path ? s.data : null, error: e as ApiError, loading: false, path })); }
  }, [path]);
  useEffect(() => { void load(); }, [load, v]);
  useEffect(() => { if (!everyMs) return; const t = setInterval(() => { if (!document.hidden) void load(); }, everyMs); return () => clearInterval(t); }, [load, everyMs]);
  return { ...state, loading: state.loading || state.path !== path, reload: load };
}
export const qs = (o: Record<string, unknown>) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v)); return p.size ? `?${p}` : ''; };

export const Me = createContext<any>(null);
export const useMe = () => useContext(Me);
export const useCan = () => { const me = useMe(); return (p: string) => !!me.session?.permissions.includes(p); };
/** A full page load also clears what was on screen, which matters on a shared computer. */
export const signOut = async () => { await ask('/api/auth/logout'); location.assign('/'); };
