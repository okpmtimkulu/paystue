# Tender compliance: University of Venda, FIN/01/2026 (PU8411/094)

What the application meets, how to see it, and what the bidder still has to supply. "Built" means working in this repository and covered by a test or a sample. "Connect" means the software side is ready but a supplier contract is needed.

## Before anything else

1. **The tender closed on Friday 6 November 2026 at 23:59.** Late offers are not accepted. This is useful only if the closing date was extended, the tender is re-advertised, or the system is meant for another purpose.
2. **Software cannot meet the eligibility criteria.** Missing one makes an offer non-responsive (5.1):

| Criterion | Evidence the bidder needs |
|---|---|
| 5.1 (a), (b) | CIPC registration. Not an unincorporated joint venture |
| 5.1 (c) | COIDA letter of good standing |
| 5.1 (d) | Registration as a third-party payment provider |
| 5.1 (e) | SARB or Prudential Authority recognition |
| 5.1 (f) | PASA membership |
| 5.1 (g) | FIC registration, where required |
| 5.1 (h) | Two years of audited financial statements |
| 5.1 (i) | Professional indemnity, cyber or equivalent cover of at least R80 million |
| 5.13.4 | Tax PIN, CSD report not older than two weeks |

## Scope of work

| Requirement | Status | Where |
|---|---|---|
| Pay allowances to verified student accounts | Built, connect the bank | Batches, Payments. ISO 20022 files in `server/adapters/iso20022.ts` |
| Alternative for students without a bank account | Built, connect a cash partner | Cash voucher with a separate PIN, `POST /partner/v1/vouchers/redeem` |
| Pay accredited accommodation providers, unless the funder names someone else | Built | The recipient is set per funder |
| Trace from instruction and funding to beneficiary | Built | Open any payment |
| Funds deposited 3 days before | Built | Batches wait and say why |
| Live reports on funds loaded and used | Built | Overview, Funding, Reports > Funds loaded and used |
| Monthly and annual reconciliation | Built | Reconciliation, PDF and Excel |
| University access to student statements | Built | Students, and the student's own phone |
| Support for students | Built, staff needed | Queries, with response times by priority |
| Bank verification | Built, connect a provider | `server/adapters/avs.ts` |
| Dedicated contact | Built, name a person | Shown to every user, set under Settings |
| Charges to the University and providers, never students | Built | Charges |
| Monthly invoices with detailed calculations | Built | Charges, Reports > Charge calculation |
| Paid within one day | Built, depends on the bank | Measured under Reports > Service levels |
| Exit support and return of data | Built | Settings > Download everything, `docs/CONTROLS.md` |

## ITS and ICT requirements

| Requirement | Status | Where |
|---|---|---|
| Host-to-host both ways, without a user's PC | Built, needs an Adapt IT interface | `docs/ITS-INTERFACE.md` |
| Program code for the ITS side | Built as a reference | `scripts/its-client.ts` |
| Acceptance message within an hour | Built | Immediate over HTTPS, seconds over SFTP |
| Payments above R100 million with small ones in one file | Built | R105 million in the volume test |
| Several files a day, nothing overwritten | Built | ITS link |
| Status, reconciliation and verification files back to ITS | Built | `evidence/S201-its-files/` |
| Duplicate file protection | Built | By reference and by content |
| File encryption, address restriction | Built | PGP on top of TLS or SSH |
| Multi-factor and role-based access, audit log | Built | Users, Audit trail |
| Microsoft single sign-on | Built, connect the tenant | Tested against a mock provider, not a real Entra tenant |
| Test environment before and after go-live | Built | `docs/TESTING.md` |
| Parallel run up to two months | Built | ITS link > Parallel run |
| POPIA, availability, disaster recovery | Partly software, partly contract and hosting | `docs/CONTROLS.md` |
| ISO 27001 or SOC 2, penetration test (recommended) | **Not met** | Needs an outside assessor |

## Quality scoring: 70 of 100 needed

| Item | Points | Sample here | Still needed |
|---|---|---|---|
| 1 Experience | 20 | None | Three reference letters from the last five years, each for at least 10 000 students |
| 2.1 Process flow, screenshots | 5 | `docs/CONTROLS.md`, `evidence/screens/` | |
| 2.3 Bank verification report | 5 | `evidence/2.3-bank-verification/` | |
| 2.4 Duplicate check report | 5 | `evidence/2.4-duplicate-check/` | |
| 2.5 Status report | 5 | `evidence/2.5-payment-status/` | |
| 2.6 Peak volume | 5 | `evidence/2.6-peak-volume/` | **Production statistics backed by a client.** Ours is a test on one machine |
| 2.7 Three student statements | 5 | `evidence/2.7-student-statements/` | |
| 3.1 Three monthly, one annual reconciliation | 5 | `evidence/3.1-reconciliations/` | |
| 3.2 Drill-down | 5 | `evidence/3.2-drill-down/` | |
| 3.3 Export and field description | 5 | Any `.xlsx`, sheet Fields | |
| 4.1 Separate University funds | 5 | `evidence/4.1-funds-held/` | Letter from the bank that holds the trust account |
| 4.2 Fraud methodology | 5 | `docs/CONTROLS.md` | |
| 5.1 Implementation plan | 5 | Exit and data portability only | Plan, resources, governance |
| 6.1, 6.2 Organogram, CVs | 5 | None | Both |
| 7.1 Dashboards | 5 | `evidence/screens/` | |
| 8.1 Student experience plan | 10 | None | Programme with events calendar |

All samples use invented people and money. Say so if they are submitted: presenting them as client results would be misrepresentation.

## Pricing

Every line of C2.2 is a rate in the system, in fixed rand, VAT included. Percentages cannot be entered. **R1.00 is the tender's own illustration, not an offer.** Set real rates from the bank, verification and SMS costs. Rates can be dated ahead for the annual adjustment. The once-off implementation fee is not billed by the system.

## Questions for the University

The tender contradicts itself in places. Ask before pricing.

1. C2.4 gives (12 000 + 5 000 + 500 + 12 000 + 12 000) × 10 as 295 000. It is 415 000.
2. The scope gives 17 500 × 10 as 175 500. It is 175 000, so the yearly total is 187 000, not 187 500. The University's own ICT comments say the same.
3. The contract is 60 months, but C2.3 multiplies by 3 and spreads the implementation fee over 3 years, and C2.4 says 36 months.
4. C2.1 items 8 and 10 refer to C2.2(e) and (f). The tables are (c) and (e).
5. The points in 2.5 look reversed: 0 is next to the report provided.
6. Section 6 is worth 5 points but holds two parts of 5 each. Item 2.2 is missing.
7. The pricing schedule has tuition and transport, which the scope does not mention.
8. A pricing note mentions monthly rental and a lease, apparently from another tender.
9. The scope asks the provider for program code inside ITS. Only Adapt IT can change ITS.
10. Internal ICT review comments were left in the issued document. Are they requirements? This system treats them as such.
