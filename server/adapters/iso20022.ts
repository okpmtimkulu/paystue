import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { config } from '../config.ts';
import { clock, plainAmount } from '../lib/util.ts';
import type { Rail, RailBatch, RailResult } from './rail.ts';

const x = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!).replace(/[^\x20-\x7e]/g, '.');

/** Customer credit transfer initiation, pain.001.001.09. */
export function pain001(b: RailBatch): string {
  const total = plainAmount(b.payments.reduce((n, p) => n + p.amount, 0)), n = b.payments.length;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.09"><CstmrCdtTrfInitn>
<GrpHdr><MsgId>${x(b.batchNo)}</MsgId><CreDtTm>${clock.now().toISOString().slice(0, 19)}</CreDtTm><NbOfTxs>${n}</NbOfTxs><CtrlSum>${total}</CtrlSum><InitgPty><Nm>${x(config.debtor.name)}</Nm></InitgPty></GrpHdr>
<PmtInf><PmtInfId>${x(b.batchNo)}</PmtInfId><PmtMtd>TRF</PmtMtd><NbOfTxs>${n}</NbOfTxs><CtrlSum>${total}</CtrlSum><PmtTpInf><InstrPrty>${b.urgent ? 'HIGH' : 'NORM'}</InstrPrty></PmtTpInf><ReqdExctnDt><Dt>${b.paymentDate}</Dt></ReqdExctnDt>
<Dbtr><Nm>${x(config.debtor.name)}</Nm></Dbtr><DbtrAcct><Id><Othr><Id>${x(config.debtor.account)}</Id></Othr></Id><Ccy>ZAR</Ccy></DbtrAcct><DbtrAgt><FinInstnId><ClrSysMmbId><MmbId>${x(config.debtor.branch)}</MmbId></ClrSysMmbId></FinInstnId></DbtrAgt>
${b.payments.map((p) => `<CdtTrfTxInf><PmtId><InstrId>${x(p.railRef)}</InstrId><EndToEndId>${x(p.railRef)}</EndToEndId></PmtId><Amt><InstdAmt Ccy="ZAR">${plainAmount(p.amount)}</InstdAmt></Amt><CdtrAgt><FinInstnId><ClrSysMmbId><MmbId>${x(p.branch)}</MmbId></ClrSysMmbId></FinInstnId></CdtrAgt><Cdtr><Nm>${x(p.name.slice(0, 140))}</Nm></Cdtr><CdtrAcct><Id><Othr><Id>${x(p.account)}</Id></Othr></Id><Tp><Prtry>${x(p.accountType)}</Prtry></Tp></CdtrAcct><RmtInf><Ustrd>${x(p.reference)}</Ustrd></RmtInf></CdtTrfTxInf>`).join('\n')}
</PmtInf></CstmrCdtTrfInitn></Document>
`;
}

const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const UNIVERSITY_CODES = new Set(['AM05', 'DUPL', 'CUST']);

/** Payment status report, pain.002. ACSC/ACCC settled, RJCT rejected, RTRN returned; in-progress codes are ignored until final. */
export function pain002(xml: string): RailResult[] {
  const doc = new XMLParser({ removeNSPrefix: true, parseTagValue: false, processEntities: true }).parse(xml);
  const rpt = doc?.Document?.CstmrPmtStsRpt;
  if (!rpt) throw new Error('Not a pain.002 payment status report');
  const bankRef = String(rpt.GrpHdr?.MsgId ?? ''), at = clock.now(), out: RailResult[] = [];
  for (const info of list<any>(rpt.OrgnlPmtInfAndSts)) for (const t of list<any>(info.TxInfAndSts)) {
    const sts = String(t.TxSts), railRef = String(t.OrgnlEndToEndId ?? t.OrgnlInstrId ?? ''), why = list<any>(t.StsRsnInf)[0];
    const code = String(why?.Rsn?.Cd ?? why?.Rsn?.Prtry ?? sts), reason = String(list(why?.AddtlInf)[0] ?? code);
    const cause = UNIVERSITY_CODES.has(code) ? 'UNIVERSITY' : /^(AC|BE)/.test(code) ? 'BENEFICIARY' : 'BANK';
    if (!railRef) continue;
    if (sts === 'ACSC' || sts === 'ACCC') out.push({ railRef, outcome: 'PAID', code: sts, reason: 'Settled', bankRef: String(t.AcctSvcrRef ?? bankRef), at });
    else if (sts === 'RJCT') out.push({ railRef, outcome: 'REJECTED', code, reason, cause, bankRef, at });
    else if (sts === 'RTRN' || sts === 'RTND') out.push({ railRef, outcome: 'RETURNED', code, reason, cause, bankRef: String(t.AcctSvcrRef ?? `RET-${railRef}`), at });
  }
  return out;
}

/** Bank host-to-host over a folder that the bank's SFTP client synchronises. */
export function iso20022Rail(): Rail {
  return {
    name: 'iso20022',
    async submit(b) {
      mkdirSync(config.railOutDir, { recursive: true });
      const path = join(config.railOutDir, `pain001_${b.batchNo}.xml`);
      if (existsSync(path)) return; // already handed over
      writeFileSync(`${path}.tmp`, pain001(b));
      renameSync(`${path}.tmp`, path);
    },
    async recall() { return 'REFERRED'; },
    async poll(_db, apply) {
      const done = join(config.railInDir, 'processed'), bad = join(config.railInDir, 'failed');
      for (const d of [done, bad]) mkdirSync(d, { recursive: true });
      for (const n of readdirSync(config.railInDir).filter((f) => f.endsWith('.xml')).sort()) {
        const path = join(config.railInDir, n);
        let results: RailResult[];
        try { results = pain002(readFileSync(path, 'utf8')); } catch (e) {
          console.error(`Bank status file ${n} could not be read:`, e);
          renameSync(path, join(bad, `${Date.now()}-${n}`)); // one bad file must not stop the rest
          continue;
        }
        await apply(results);
        renameSync(path, join(done, `${Date.now()}-${n}`));
      }
    },
  };
}
