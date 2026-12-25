const TZ = 'Africa/Johannesburg', nb = '\u00a0';
const group = (n: string) => n.replace(/\B(?=(\d{3})+(?!\d))/g, nb);
/** Cents to rand, South African style: R 1 650.00 */
export const rand = (cents: number | null | undefined) => { const c = cents ?? 0, a = Math.abs(c); return `${c < 0 ? '−' : ''}R${nb}${group(String(Math.trunc(a / 100)))}.${String(a % 100).padStart(2, '0')}`; };
export const short = (cents: number) => { const r = cents / 100, a = Math.abs(r); return a >= 1e6 ? `R${nb}${Number((r / 1e6).toFixed(1))}${nb}m` : a >= 1e4 ? `R${nb}${Math.round(r / 1e3)}${nb}k` : `R${nb}${Math.round(r)}`; };
export const count = (n: number | null | undefined) => group(String(n ?? 0));
const parts = (o: Intl.DateTimeFormatOptions) => { const f = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, ...o }); return (v: string) => f.format(new Date(v.length === 10 ? `${v}T12:00:00+02:00` : v)); };
const D = parts({ day: 'numeric', month: 'short', year: 'numeric' }), DS = parts({ day: 'numeric', month: 'short' }), T = parts({ hour: '2-digit', minute: '2-digit', hour12: false }), M = parts({ month: 'long', year: 'numeric' }), MS = parts({ month: 'short' });
export const date = (v?: string | null) => (v ? D(v).replaceAll(' ', nb) : '');
export const dayMonth = (v: string) => DS(v);
export const time = (v: string) => T(v);
export const when = (v?: string | null) => (v ? `${date(v)}, ${T(v)}` : '');
export const month = (p: string) => (p.length === 4 ? p : M(`${p}-15`));
export const monthShort = (p: string) => MS(`${p}-15`);
export const plural = (n: number, one: string, many = `${one}s`) => `${count(n)}${nb}${n === 1 ? one : many}`;
export const monthsBack = (from: string, n: number) => Array.from({ length: n }, (_, i) => { const [y, m] = from.split('-').map(Number), d = new Date(Date.UTC(y, m - 1 - i, 1)); return d.toISOString().slice(0, 7); });
export const monthEnd = (p: string) => new Date(Date.UTC(+p.slice(0, 4), +p.slice(5, 7), 0)).toISOString().slice(0, 10);
export const lower = (s: string) => s.toLowerCase().replaceAll('_', ' ');
export const title = (s: string) => { const x = lower(s); return x[0].toUpperCase() + x.slice(1); };

export const CATEGORY: Record<string, string> = { MEAL: 'Meals', ACCOMMODATION: 'Accommodation', TRANSPORT: 'Transport', BOOKS: 'Books', TUITION: 'Tuition fees' };
export const STATUS: Record<string, { label: string; tone: string; icon: string }> = {
  PAID: { label: 'Paid', tone: 'good', icon: 'check' }, SUBMITTED: { label: 'With the bank', tone: 'info', icon: 'send' }, PENDING: { label: 'Pending', tone: 'info', icon: 'clock' }, HELD: { label: 'Held', tone: 'warning', icon: 'pause' },
  REJECTED: { label: 'Rejected', tone: 'critical', icon: 'cross' }, FAILED: { label: 'Failed', tone: 'serious', icon: 'alert' }, REVERSED: { label: 'Reversed', tone: 'serious', icon: 'back' }, REFUNDED: { label: 'Refunded', tone: 'neutral', icon: 'back' },
  // batches
  IN_REVIEW: { label: 'In review', tone: 'warning', icon: 'pause' }, AWAITING_APPROVAL: { label: 'Awaiting approval', tone: 'warning', icon: 'clock' }, APPROVED: { label: 'Approved', tone: 'info', icon: 'check' }, COMPLETED: { label: 'Completed', tone: 'good', icon: 'check' },
  // everything else
  VERIFIED: { label: 'Verified', tone: 'good', icon: 'check' }, UNVERIFIED: { label: 'Not verified', tone: 'warning', icon: 'clock' }, SUPERSEDED: { label: 'Replaced', tone: 'neutral', icon: 'back' }, UNAVAILABLE: { label: 'Bank not reachable', tone: 'warning', icon: 'clock' },
  ACCEPTED: { label: 'Accepted', tone: 'good', icon: 'check' }, RECEIVED: { label: 'Received', tone: 'info', icon: 'clock' }, SENT: { label: 'Sent', tone: 'good', icon: 'check' }, QUEUED: { label: 'Queued', tone: 'info', icon: 'clock' }, AVAILABLE: { label: 'Ready to collect', tone: 'info', icon: 'clock' }, COLLECTED: { label: 'Collected', tone: 'good', icon: 'check' },
  ADVISED: { label: 'Advised, not received', tone: 'warning', icon: 'clock' }, CONFIRMED: { label: 'Received', tone: 'good', icon: 'check' }, CANCELLED: { label: 'Cancelled', tone: 'neutral', icon: 'cross' }, REQUESTED: { label: 'Awaiting approval', tone: 'warning', icon: 'clock' }, DECLINED: { label: 'Declined', tone: 'neutral', icon: 'cross' },
  PREPARED: { label: 'Awaiting sign-off', tone: 'warning', icon: 'clock' }, SIGNED_OFF: { label: 'Signed off', tone: 'good', icon: 'check' }, ISSUED: { label: 'Issued', tone: 'info', icon: 'send' }, SETTLED: { label: 'Settled', tone: 'good', icon: 'check' }, DISPUTED: { label: 'Disputed', tone: 'serious', icon: 'alert' },
  OPEN: { label: 'Open', tone: 'warning', icon: 'clock' }, WAITING: { label: 'Waiting for reply', tone: 'info', icon: 'clock' }, RESOLVED: { label: 'Resolved', tone: 'good', icon: 'check' }, RELEASED: { label: 'Released', tone: 'good', icon: 'check' }, FIXED: { label: 'Fixed', tone: 'good', icon: 'check' },
  ACTIVE: { label: 'Active', tone: 'good', icon: 'check' }, INVITED: { label: 'Invited', tone: 'info', icon: 'send' }, AWAITING_COUNTERSIGN: { label: 'Awaiting countersignature', tone: 'warning', icon: 'clock' }, SUSPENDED: { label: 'Suspended', tone: 'neutral', icon: 'cross' },
};
