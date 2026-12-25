/**
 * Demo data: one academic year of a small, invented university population, replayed through the real engine
 * with the clock set back. Nothing here writes payments, ledger rows or reconciliations directly.
 * All people, ID numbers, accounts and amounts are synthetic.
 */
import { config } from '../server/config.ts';
import { simulatedAvs } from '../server/adapters/avs.ts';
import { simulatedRail } from '../server/adapters/rail.ts';
import { openDb, type Db } from '../server/db/index.ts';
import type { Actor } from '../server/domain/audit.ts';
import { contentHash, decideBatch, reissue, resolveException, splitBatch, submitToRail, urgentPayment } from '../server/domain/batches.ts';
import { decideInvoice, issueInvoices } from '../server/domain/billing.ts';
import { changeBankDetails } from '../server/domain/beneficiaries.ts';
import { simulatedGateway } from '../server/domain/notify.ts';
import { prepareRecon, signOff } from '../server/domain/recon.ts';
import { compareParallel, logIncident, openTicket, replyTicket, stepIncident } from '../server/domain/service.ts';
import { putSetting } from '../server/domain/settings.ts';
import { adviseDeposit, decideRefund, redeemVoucher, requestRecall, requestRefund } from '../server/domain/settlement.ts';
import { emitReconFile, receiveFile } from '../server/h2h/gateway.ts';
import { generateKeys, seal } from '../server/h2h/pgp.ts';
import { tick, type Services } from '../server/jobs.ts';
import { decrypt, encrypt, hashPassword, idIndex, newTotpSecret } from '../server/lib/crypto.ts';
import { addMonths, clock, luhn, periodRange, plainAmount, rand, zaDate } from '../server/lib/util.ts';
import { DEMO_PASSWORD } from '../server/routes/auth.ts';

let s0 = 20260206;
const rnd = () => { s0 = (s0 * 1103515245 + 12345) & 0x7fffffff; return s0 / 0x7fffffff; };
const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)], int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1)), pad = (n: number, w: number) => String(n).padStart(w, '0');

const FIRST = ['Rudzani', 'Mulalo', 'Tshifhiwa', 'Ndivhuwo', 'Khathutshelo', 'Fhatuwani', 'Azwinndini', 'Lufuno', 'Thendo', 'Mpho', 'Hlulani', 'Nyiko', 'Tsakani', 'Vutlhari', 'Lebogang', 'Thabo', 'Kgomotso', 'Refilwe', 'Sipho', 'Nomsa', 'Ayanda', 'Zanele', 'Karabo', 'Dakalo', 'Phathutshedzo', 'Orifha', 'Gundo', 'Wanga', 'Unarine', 'Rofhiwa'];
const LAST = ['Mudau', 'Nemukula', 'Ramabulana', 'Tshivhase', 'Netshifhefhe', 'Mulaudzi', 'Sithole', 'Baloyi', 'Maluleke', 'Chauke', 'Mokoena', 'Ledwaba', 'Mashau', 'Ravele', 'Munyai', 'Khoza', 'Ndlovu', 'Makhubele', 'Rikhotso', 'Mabasa', 'Raphalalani', 'Phaswana', 'Masindi', 'Nkuna'];
const HOUSES = ['Marula Court', 'Baobab View', 'Lwamondo House', 'Thathe Heights', 'Nzhelele Lodge', 'Mutale Place', 'Golgotha Rooms', 'Mopani Quarter', 'Sibasa Residence', 'Dzindi Mews', 'Levubu House', 'Makwarela Court', 'Shayandima Lodge', 'Maniini Gardens'];
const BANKS: [string, string, number][] = [['470010', '1', 10], ['250655', '62', 11], ['632005', '40', 10], ['051001', '10', 10], ['198765', '12', 10], ['678910', '51', 11]];
let acctSeq = 1000;
const account = (tail?: string) => { const [branch, start, len] = pick(BANKS), end = tail ?? pad(1000 + ((acctSeq * 7) % 8900), 4); acctSeq++; return { branch, account: start + pad(acctSeq * 13, len - start.length - 4) + end }; };
const idNumber = (i: number) => { const b = `0${int(1, 7)}${pad(int(1, 12), 2)}${pad(int(1, 28), 2)}${pad(int(0, 9999), 4)}08`; return `${b}${luhn(b)}${i < 0 ? '' : ''}`; };

interface Student { no: string; name: string; id: string; cash: boolean; house: string | null; transport: boolean; funder: string }

export async function seed(db: Db, log = (_: string) => {}) {
  await generateKeys(true);
  const SETTLE = 4 * 3600, sv: Services = { db, avs: simulatedAvs, rail: simulatedRail({ settleSeconds: SETTLE, returnSeconds: 20 * 3600 }), gateway: simulatedGateway };
  const steps = new Set(['verify', 'deposits', 'release', 'submit', 'results', 'vouchers', 'status-files', 'notify']);
  const at = (day: string, time: string) => `${day}T${time}+02:00`;

  /* people who work here */
  clock.set('2026-01-12T07:30:00+02:00');
  const hash = await hashPassword(DEMO_PASSWORD), actors: Record<string, Actor & { id: string }> = {};
  for (const [key, email, name, role] of [
    ['maker', 'bursary.officer@univen.example', 'Livhuwani Ramovha', 'univ_maker'], ['app1', 'finance.manager@univen.example', 'Takalani Nengovhela', 'univ_approver'], ['app2', 'finance.director@univen.example', 'Joyce Mathebula', 'univ_approver'],
    ['auditor', 'internal.audit@univen.example', 'Peter Makgato', 'univ_auditor'], ['ops', 'operations@paystue.example', 'Nokuthula Dlamini', 'psp_ops'], ['ops2', 'reconciliations@paystue.example', 'Johan Fourie', 'psp_ops'], ['admin', 'admin@paystue.example', 'Farai Moyo', 'psp_admin'],
  ]) {
    const { id } = await db.one(`insert into users (email, name, role, status, password_hash, totp_secret_enc, created_by, created_at) values ($1,$2,$3,'ACTIVE',$4,$5,'Demo setup',$6) returning id`, [email, name, role, hash, encrypt(newTotpSecret()), clock.now()]);
    actors[key] = { id, name, role };
  }
  const { maker, app1, app2, ops, ops2, admin } = actors;
  await db.query('insert into watchlist (name, id_number_hash, source) select l.name, l.hash, l.source from jsonb_to_recordset($1::jsonb) as l(name text, hash text, source text)', [JSON.stringify(['8001015009087', '7506120042083', '9002285800089'].map((n, i) => ({ name: `Sample listed person ${i + 1}`, hash: idIndex(n), source: 'Synthetic screening list' })))]);
  await db.query(`insert into funders (code, name) values ('NSFAS', 'National Student Financial Aid Scheme'), ('UNIVEN', 'University bursaries and fees'), ('SETA', 'Sector training bursaries')`);
  // The tender's own R1.00 illustration (C2.4), not a price offer.
  for (const i of ['MEAL', 'ACCOMMODATION', 'TRANSPORT', 'BOOKS', 'TUITION', 'URGENT', 'AUDIT_SUPPORT', 'CASH_ALTERNATIVE', 'NOTIFICATION', 'VERIFICATION', 'RETURNED', 'REVERSED_BEFORE', 'REVERSED_AFTER'])
    await db.query(`insert into fee_rates (item, rate, charged_to, effective_from, set_by) values ($1,$2,$3,'2026-01-01','Demo setup')`, [i, ['NOTIFICATION', 'VERIFICATION', 'RETURNED', 'REVERSED_BEFORE', 'REVERSED_AFTER'].includes(i) ? 0 : 100, i === 'ACCOMMODATION' ? 'PROVIDER' : 'UNIVERSITY']);
  await putSetting(db, 'contact', { name: 'Nokuthula Dlamini', title: 'Dedicated UNIVEN contact', phone: '015 000 0100', email: 'univen.support@paystue.example', hours: 'Mon to Fri 07:30 to 17:00, on call at month start' }, 'Demo setup');
  const send = async (text: string, name: string) => receiveFile(db, simulatedAvs, Buffer.from(await seal(text, 'university', 'paystue')), { channel: 'SFTP', fileName: name, actor: { id: null, name: 'ITS (SFTP)', role: 'machine' } });

  /* beneficiary master from ITS */
  clock.set('2026-01-19T06:05:00+02:00');
  const N = Number(process.env.SEED_STUDENTS ?? 420), students: Student[] = [], master: string[] = [];
  HOUSES.forEach((h, i) => { const a = account(i === 12 ? '9993' : undefined); master.push(['A', 0, `ACC${pad(i + 1, 3)}`, `20${pad(10 + i, 2)}/${pad(100200 + i * 77, 6)}/07`, h, `08200${pad(10000 + i, 5)}`, `lettings@${h.toLowerCase().replace(/\W/g, '')}.example`, i === 13 ? 'N' : 'Y', i === 9 ? '2026-08-31' : '2026-12-31', i === 4 ? 14 : int(26, 48), a.branch, a.account, 'TRANSACTION', h].join('|')); });
  for (let i = 0; i < N; i++) {
    const name = `${pick(FIRST)} ${pick(LAST)}`, cash = i % 34 === 7, tail = i % 71 === 11 ? '9992' : i % 113 === 20 ? '9991' : i % 97 === 5 ? '9994' : i % 101 === 9 ? '9993' : i === 60 ? '9995' : undefined, a = account(tail);
    const st: Student = { no: `26${pad(10001 + i * 3, 6)}`, name, id: idNumber(i), cash, house: i % 10 < 6 && i > 2 ? `ACC${pad(1 + (i % 12), 3)}` : null, transport: i % 10 >= 6 && i % 3 === 0, funder: i % 14 === 3 ? 'SETA' : i % 11 === 4 ? 'UNIVEN' : 'NSFAS' };
    if (i === 42) Object.assign(a, { branch: '470010', account: '1555512345' }); if (i === 43) Object.assign(a, { branch: '470010', account: '1555512345' });
    students.push(st);
    master.push(['S', 0, st.no, st.id, name, `08200${pad(20000 + i, 5)}`, `${st.no}@mvula.example`, i === 77 ? 'N' : 'Y', cash ? 'CASH' : 'EFT', ...(cash ? ['', '', '', ''] : [a.branch, a.account, rnd() < 0.3 ? 'SAVINGS' : 'TRANSACTION', name])].join('|'));
  }
  const stamp = (rows: string[]) => rows.map((r, i) => { const f = r.split('|'); f[1] = String(i + 1); return f.join('|'); });
  await send([`H|PAYSTUE|1.0|BENMAST|UNIVEN|MAST-2026-001|${clock.now().toISOString()}||Registered students and accredited providers 2026`, ...stamp(master), `T|${master.length}|0.00`].join('\r\n') + '\r\n', 'MAST-2026-001.pgp');
  const { id: feeId } = await db.one(`insert into beneficiaries (kind, external_no, name) values ('INSTITUTION', 'UNIVEN-FEES', 'University student fee account') returning id`);
  await changeBankDetails(db, simulatedAvs, ops, feeId, { branch: '051001', account: '330200451', holder: 'University of Venda' }, 'CONSOLE');

  const file = (ref: string, date: string, desc: string, lines: string[][]) => {
    const total = lines.reduce((n, l) => n + Math.round(Number(l[6]) * 100), 0);
    return [`H|PAYSTUE|1.0|PAYINS|UNIVEN|${ref}|${clock.now().toISOString()}|${date}|${desc}`, ...lines.map((l, i) => ['P', i + 1, ...l].join('|')), `T|${lines.length}|${plainAmount(total)}`].join('\r\n') + '\r\n';
  };
  const line = (ref: string, cat: string, st: Student, payee: string, period: string, amount: string) => [ref, cat, st.funder, st.no, payee, period, amount, '', ''];
  const approve = async (batchId: string) => {
    for (const a of [app1, app2]) {
      const b = await db.one('select status from batches where id = $1', [batchId]);
      if (b.status !== 'AWAITING_APPROVAL') return;
      clock.set(new Date(clock.now().getTime() + 23 * 60_000));
      await decideBatch(db, a, batchId, 'APPROVE', (await contentHash(db, batchId)).hash, '').catch((e) => { if (e.code !== 'SEGREGATION') throw e; });
    }
  };
  /** Work the exception queue the way an operations team would. The clock advances with the work. */
  const workQueue = async (batchId: string) => {
    const open = await db.all(`select e.id, e.rule, e.severity, s.external_no from exceptions e join payments p on p.id = e.payment_id join beneficiaries s on s.id = p.student_id where p.batch_id = $1 and e.status = 'OPEN' order by e.id`, [batchId]);
    for (const e of open) {
      const still = await db.first(`select 1 from exceptions where id = $1 and status = 'OPEN'`, [e.id]);
      if (!still) continue;
      clock.set(new Date(clock.now().getTime() + int(4, 40) * 60_000));
      const [action, note] = e.rule === 'DUPLICATE_PAYMENT' ? ['REJECT', 'Second instruction for the same month, confirmed with the Bursary Office'] as const
        : e.rule === 'RECENT_BANK_CHANGE' ? ['RELEASE', 'Called the student on the number on record and confirmed the new account'] as const
        : e.rule === 'SHARED_ACCOUNT' ? ['RELEASE', 'Siblings share one account, affidavit on file'] as const
        : e.rule === 'OVER_LIMIT' ? ['RELEASE', 'Includes arrears approved in the bursary schedule'] as const
        : e.rule === 'OVER_CAPACITY' ? ['REJECT', 'Provider is at accredited capacity, student to be placed elsewhere'] as const
        : ['REJECT', 'Cause not corrected before the cut-off, to be instructed again'] as const;
      await resolveException(db, ops, e.id, action, note);
    }
    await approve(batchId);
  };

  const plan = (m: string) => {
    const k = Number(m.slice(5)), c = m.replace('-', ''), active = students.filter((_, i) => (i % 53 !== 17 || k < 7) && (i !== 77 || k < 4));
    // The University acts on what the controls report: over-full and lapsed providers lose their students after a while.
    let full = 0;
    const houseOf = (x: Student) => (x.house === 'ACC005' && ++full > 14 && k > 3 ? 'ACC012' : x.house === 'ACC010' && k > 9 ? 'ACC011' : x.house!);
    const meals = active.map((st, i) => line(`M${c}-${pad(i + 1, 5)}`, 'MEAL', st, st.no, m, i % 90 === 13 && k % 3 === 0 ? '2850.00' : '1650.00'));
    if (k % 2 === 1) for (const j of [15, 130]) if (active[j]) meals.push(line(`M${c}-D${j}`, 'MEAL', active[j], active[j].no, m, '1650.00'));
    const rent = active.filter((x) => x.house && x.house !== 'ACC013').map((st, i) => line(`A${c}-${pad(i + 1, 5)}`, 'ACCOMMODATION', st, houseOf(st), m, '4500.00'));
    const bus = active.filter((x) => x.transport).map((st, i) => line(`T${c}-${pad(i + 1, 5)}`, 'TRANSPORT', st, st.no, m, '750.00'));
    if (k === 5) bus.push([...bus[0]]); // ITS repeats a line
    const files: [string, string, string[][]][] = [[`PAY-${c}-MEAL`, `Meal allowances ${m}`, meals], [`PAY-${c}-RENT`, `Accommodation ${m}`, rent], [`PAY-${c}-BUS`, `Transport allowances ${m}`, bus]];
    if (k === 3) files.push(['PAY-2026-BOOKS', 'Books allowance 2026, once-off', active.map((st, i) => line(`B2026-${pad(i + 1, 5)}`, 'BOOKS', st, st.no, m, '5460.00'))]);
    if (k === 4 || k === 9) files.push([`PAY-${c}-FEES`, `Tuition fees ${m}`, active.filter((x) => x.funder === 'UNIVEN').map((st, i) => line(`F${c}-${pad(i + 1, 5)}`, 'TUITION', st, 'UNIVEN-FEES', m, '18500.00'))]);
    const need: Record<string, number> = {};
    for (const l of files.flatMap((f) => f[2])) need[l[2]] = (need[l[2]] ?? 0) + Number(l[6]);
    return { files, need, active };
  };
  /* Everything that happens goes through one queue, so time only moves forward. */
  let queue: [string, () => Promise<unknown>][] = [];
  const when = (day: string, time: string, fn: () => Promise<unknown>) => queue.push([at(day, time), fn]);
  const drain = async (until: string) => {
    for (;;) {
      queue.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      if (!queue.length || queue[0][0] > until) return;
      const [t, fn] = queue.shift()!;
      if (new Date(t) > clock.now()) clock.set(t);
      await fn();
    }
  };
  const engine = (day: string, time: string) => when(day, time, async () => { const f = await tick(sv, steps); if (f.length) throw f[0].error; });
  const fund = (m: string) => {
    const prior = addMonths(m, -1);
    for (const [f, amount] of Object.entries(plan(m).need)) when(`${prior}-24`, '09:40:00', () => adviseDeposit(db, maker, { funder: f, amount: Math.ceil(amount / 1000) * 100_000 + (f === 'UNIVEN' ? 600_000 : 0), valueDate: `${prior}-25`, bankReference: `UNIVEN ${f} ${m}` }));
    engine(`${prior}-25`, '11:00:00');
  };
  const hm = (h: number, n: number) => `${pad(h, 2)}:${pad(n, 2)}:00`;

  fund('2026-02');
  for (let m = '2026-02'; m <= '2026-11'; m = addMonths(m, 1)) {
    const k = Number(m.slice(5)), pay = `${m}-02`, next = addMonths(m, 1), { files, active } = plan(m), held: string[] = [];
    for (const [i, [ref, desc, rows]] of files.entries()) {
      let batch = '', text = '';
      when(`${m}-01`, hm(6 + i, 5), async () => { const out = await send(text = file(ref, pay, desc, rows), `${ref}.pgp`); if (!out.batchId) throw new Error(`${ref}: ${out.reason}`); batch = out.batchId; });
      if (k === 4 && i === 0) when(`${m}-01`, '06:31:00', () => send(text, `${ref}-resend.pgp`));
      when(`${m}-01`, hm(11 + i, 5), async () => { if ((await db.one('select status from batches where id = $1', [batch])).status === 'IN_REVIEW') held.push(await splitBatch(db, maker, batch)); await approve(batch); });
    }
    for (const t of ['06:00:00', '10:01:00', '18:30:00']) engine(pay, t);
    when(pay, '10:12:00', async () => { for (const h of held) await workQueue(h); });
    engine(`${m}-03`, '08:30:00'); engine(`${m}-04`, '08:30:00'); engine(`${m}-05`, '08:30:00');

    // Cash collections over the next week. Now and then a student forgets.
    when(`${m}-04`, '08:45:00', async () => {
      for (const v of await db.all(`select v.voucher_no, n.secret_enc from vouchers v join payments p on p.id = v.payment_id join notifications n on n.payment_id = v.payment_id and n.template = 'VOUCHER_PIN' where p.status = 'SUBMITTED' and p.period = $1 order by 1`, [m])) {
        if (rnd() < 0.04) continue;
        const outlet = pick(['Thohoyandou, Mvusuludzo Mall', 'Sibasa Main Road', 'Louis Trichardt, Krogh Street', 'Thohoyandou, Khoroni']);
        when(`${m}-0${int(4, 9)}`, hm(int(9, 17), int(0, 59)), () => redeemVoucher(db, { voucherNo: v.voucher_no, pin: decrypt(v.secret_enc), outlet }));
      }
    });
    engine(`${m}-10`, '08:30:00');
    // Returned payments: the student corrects the account and is paid again, or the money goes back to the funder.
    const returned = () => db.all(`select p.id, p.payee_id, p.funder, y.name from payments p join beneficiaries y on y.id = p.payee_id where p.period = $1 and p.method = 'EFT' and p.status = 'FAILED' and p.reissue_of is null and not exists (select 1 from payments r where r.reissue_of = p.id) order by p.id`, [m]);
    // Students whose account could not be verified are asked for new details; most answer within a few months.
    when(`${m}-07`, '12:15:00', async () => {
      for (const b of await db.all(`select distinct y.id, y.name, y.external_no from exceptions e join payments p on p.id = e.payment_id join beneficiaries y on y.id = p.payee_id where e.rule = 'NO_VERIFIED_ACCOUNT' and p.period = $1 and y.kind = 'STUDENT' order by y.external_no limit 5`, [m]))
        await changeBankDetails(db, simulatedAvs, { id: b.id, name: b.name, role: 'student' }, b.id, { ...account(), holder: b.name }, 'SELF_SERVICE');
    });
    if (k % 2 === 0) {
      when(`${m}-06`, '12:15:00', async () => {
        const f = (await returned())[0]; if (!f) return;
        await changeBankDetails(db, simulatedAvs, { id: f.payee_id, name: f.name, role: 'student' }, f.payee_id, { ...account(), holder: f.name }, 'SELF_SERVICE');
        when(`${m}-14`, '08:20:00', async () => { await approve((await reissue(db, maker, [f.id], `${m}-14`)).id); });
        engine(`${m}-14`, '10:00:00'); engine(`${m}-14`, '15:30:00');
      });
    } else when(`${m}-10`, '10:00:00', async () => {
      const f = await returned(); if (f.length < 2) return;
      const r = await requestRefund(db, ops, { funder: f[0].funder, paymentIds: f.filter((x) => x.funder === f[0].funder).map((x) => x.id).slice(0, 2), reason: 'Students deregistered, funds due back to the funder' });
      when(`${m}-10`, '14:00:00', () => decideRefund(db, app1, r.id, true)); engine(`${m}-10`, '14:30:00');
    });
    if (k === 5 || k === 10) when(`${m}-08`, '11:00:00', async () => { const p = await db.one(`select id from payments where period = $1 and category = 'TRANSPORT' and status = 'PAID' order by id limit 1 offset 4`, [m]); await requestRecall(db, sv.rail, app1, p.id, 'Student moved into residence, transport no longer due'); });
    if (k === 6) when(`${m}-08`, '11:00:00', async () => {
      const p = await db.one(`select id from payments where period = $1 and category = 'MEAL' and status = 'PAID' order by id limit 1 offset 9`, [m]);
      await requestRecall(db, sv.rail, app1, p.id, 'Student cancelled registration before the pay date');
    });
    if (k === 3 || k === 8) { when(`${m}-17`, '13:00:00', async () => { const st = students[k * 9 + 1], u = await urgentPayment(db, maker, { studentNo: st.no, category: 'TRANSPORT', funder: st.funder, period: m, amount: 95_000, reason: 'Emergency travel after a family bereavement, approved by Student Affairs' }); await (u.held ? workQueue(u.id) : approve(u.id)); }); engine(`${m}-17`, '15:30:00'); engine(`${m}-17`, '20:30:00'); }

    for (let i = 0; i < 4; i++) {
      const st = pick(active.filter((x) => !x.cash)), [topic, body, reply] = pick([
        ['PAYMENT_NOT_RECEIVED', 'My meal allowance does not show in my account yet.', 'It settled at 10:20 this morning. Your bank may take until tonight to show it. The reference is on your statement.'], ['AMOUNT_QUERY', 'I expected a different amount this month.', 'The University instructed R 1 650.00 for this month. We have sent your question to the Bursary Office.'],
        ['BANK_DETAILS', 'I opened a new account. How do I change it?', 'Sign in, choose Bank account, and enter the new details. We verify them with the bank while you wait.'], ['OTHER', 'Can I get a statement for my landlord?', 'Yes. Open Statements and download the months you need as a PDF.']] as const), day = `${m}-${pad(int(3, 26), 2)}`, h = int(8, 14), n = int(0, 59), wait = int(12, 100);
      when(day, hm(h, n), async () => {
        const b = await db.one(`select id, name from beneficiaries where external_no = $1`, [st.no]), t = await openTicket(db, { beneficiaryId: b.id, name: b.name, staff: false }, { topic, subject: '', body });
        when(day, hm(h + Math.floor((n + wait) / 60), (n + wait) % 60), () => replyTicket(db, { name: ops.name, staff: true }, t.id, reply, true));
      });
    }
    const interest = int(180_000, 420_000); when(`${m}-27`, '08:00:00', () => adviseDeposit(db, ops2, { funder: 'UNIVEN', amount: interest, valueDate: `${m}-27`, bankReference: `INTEREST ${m}`, kind: 'INTEREST' }));
    if (m !== '2026-11') fund(next);
    else { for (const [f, amount] of [['NSFAS', 600_000], ['UNIVEN', 90_000], ['SETA', 60_000]] as const) when('2026-11-24', '09:40:00', () => adviseDeposit(db, maker, { funder: f, amount: amount * 100, valueDate: '2026-11-25', bankReference: `UNIVEN ${f} RECESS` })); engine('2026-11-25', '11:00:00'); }
    if (m === '2026-02') when('2026-02-20', '10:00:00', async () => {
      const rows = await db.all(`select instruction_ref as ref, amount, status from payments where period = '2026-02' and category = 'MEAL' and reissue_of is null order by id`);
      const cmp = await compareParallel(db, rows.map((r, i) => ({ ref: r.ref, amount: i === 33 ? r.amount - 15_000 : r.amount, status: r.status === 'PAID' ? 'Paid' : 'Unpaid' })).concat([{ ref: 'M202602-99999', amount: 165_000, status: 'Paid' }]));
      await db.query('insert into parallel_runs (name, period, compared, matched, result, created_by, created_at) values ($1,$2,$3,$4,$5::jsonb,$6,$7)', ['Parallel run, February meals', '2026-02', cmp.compared, cmp.matched, JSON.stringify(cmp.differences), ops.name, clock.now()]);
    });
    when(`${m}-20`, '10:30:00', async () => { for (const i of await db.all(`select id from invoices where party = 'PROVIDER' and status = 'ISSUED' and period < $1 order by invoice_no`, [m])) await decideInvoice(db, ops2, i.id, 'MARK_PAID', { note: 'EFT received from provider' }); });
    const incident = (d: string, by: Actor, input: Parameters<typeof logIncident>[2], times: string[], outcome: string) => when(d, times[0], async () => {
      const i = await logIncident(db, by, input);
      (['contained', 'university_notified', 'closed'] as const).forEach((step, j) => when(d, times[j + 1], () => stepIncident(db, by, i.id, step, step === 'closed' ? outcome : undefined)));
    });
    if (k === 5) incident('2026-05-18', ops, { type: 'FRAUD', severity: 'HIGH', title: 'Suspected account takeover, three students', description: 'Three bank detail changes to accounts at one branch within ten minutes. All payments were held by the bank change control, no money left the trust account.', paymentsAffected: 3 }, ['14:20:00', '14:35:00', '15:05:00', '17:40:00'], 'SIM swap fraud against the students. Accounts restored and students briefed. The hold after a bank change stopped every payment.');
    if (k === 9) incident('2026-09-09', admin, { type: 'OUTAGE', severity: 'MEDIUM', title: 'Bank verification service slow for 40 minutes', description: 'The verification service timed out between 07:30 and 08:10. New accounts waited in the queue and were verified automatically when it recovered.' }, ['08:10:00', '08:15:00', '08:30:00', '11:00:00'], 'Upstream maintenance overran. Supplier now gives 48 hours notice.');
    engine(periodRange(m).to, '16:00:00');

    // Month end: invoice, reconcile, review, close.
    if (m === '2026-02') { let j = ''; when(`${next}-01`, '05:00:00', async () => { j = await prepareRecon(db, ops2, 'MONTHLY', '2026-01'); }); when(`${next}-01`, '05:20:00', () => signOff(db, app1, j, '')); }
    let rec = ''; when(`${next}-01`, '05:30:00', () => issueInvoices(db, ops, m));
    when(`${next}-01`, '05:31:00', async () => { rec = await prepareRecon(db, ops2, 'MONTHLY', m); });
    if (m !== '2026-11') when(`${next}-01`, '05:45:00', async () => { await signOff(db, app2, rec, ''); await emitReconFile(db, m, `${m}-01`, periodRange(m).to); });
    when(`${next}-01`, '05:50:00', async () => { const inv = await db.first(`select id from invoices where period = $1 and party = 'UNIVERSITY'`, [m]); if (inv) await decideInvoice(db, app1, inv.id, 'APPROVE', { fromPool: true }); });
    await drain(at(`${next}-01`, '05:59:59'));
    log(`${m} replayed`);
  }

  /* today: work in progress for the demo */
  clock.set(null);
  const today = zaDate(), period = today.slice(0, 7), tag = today.replaceAll('-', '');
  if (period > '2026-11') {
    const group = students.slice(0, 160), late = students.slice(200, 236);
    await tick(sv, steps);
    const moved = await db.one('select id, name from beneficiaries where external_no = $1', [late[12].no]);
    await changeBankDetails(db, simulatedAvs, { id: moved.id, name: moved.name, role: 'student' }, moved.id, { ...account(), holder: moved.name }, 'SELF_SERVICE');
    await send(file(`PAY-${tag}-MEAL`, today, `Meal allowances ${period}, recess programme`, group.filter((x, i) => i !== 5 && i !== 9 && i !== 60 && x.no !== students[42].no && x.no !== students[43].no && x.no !== students[77].no && i % 97 !== 5).map((st, i) => line(`M${tag}-${pad(i + 1, 5)}`, 'MEAL', st, st.no, period, '1650.00'))), `PAY-${tag}-MEAL.pgp`);
    await send(file(`PAY-${tag}-BUS`, today, `Transport allowances ${period}, recess programme`, [...late.map((st, i) => line(`T${tag}-${pad(i + 1, 5)}`, 'TRANSPORT', st, st.no, period, i === 7 ? '1950.00' : '750.00')), line(`T${tag}-90001`, 'TRANSPORT', late[3], late[3].no, period, '750.00'), line(`T${tag}-90002`, 'TRANSPORT', students[42], students[42].no, period, '750.00'), line(`T${tag}-90003`, 'TRANSPORT', students[77], students[77].no, period, '750.00')]), `PAY-${tag}-BUS.pgp`);
    const u = await urgentPayment(db, maker, { studentNo: students[24].no, category: 'TRANSPORT', funder: students[24].funder, period, amount: 88_000, reason: 'Stranded after floods closed the Punda Maria road, Student Affairs case 4471' });
    if (!u.held) await decideBatch(db, app2, u.id, 'APPROVE', (await contentHash(db, u.id)).hash, 'Confirmed with Student Affairs');
    const b = await db.one(`select id, name from beneficiaries where external_no = $1`, [students[2].no]), l = await db.one(`select id, name from beneficiaries where external_no = 'ACC003'`);
    await openTicket(db, { beneficiaryId: b.id, name: b.name, staff: false }, { topic: 'PAYMENT_NOT_RECEIVED', subject: '', body: 'Please check when the recess meal allowance will be paid.' });
    await openTicket(db, { beneficiaryId: l.id, name: l.name, staff: false }, { topic: 'OTHER', subject: '', body: 'How do I renew my accreditation for next year?' });
    await submitToRail(db, sv.rail);
    await tick(sv, new Set(['status-files', 'notify']));
  }
  const n = await db.one(`select count(*) as payments, count(*) filter (where status = 'PAID') as paid, sum(amount) filter (where status = 'PAID')::bigint as total from payments`);
  log(`Ready: ${n.payments} payments, ${n.paid} paid, ${rand(n.total)} disbursed`);
}

if (import.meta.main) {
  if (config.appEnv === 'production') throw new Error('Demo data cannot be loaded in production');
  const db = await openDb();
  if (await db.first('select 1 from users limit 1')) {
    if (!process.argv.includes('--if-empty')) console.error('The database already has data. Delete the data directory (or use an empty database) to start again.');
  } else { const t = Date.now(); await seed(db, console.log); console.log(`Loaded in ${((Date.now() - t) / 1000).toFixed(0)} s. Demo password for every staff account: ${DEMO_PASSWORD}`); }
  await db.close();
}
