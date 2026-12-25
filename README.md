# PayStue

Pays student allowances and accommodation, and accounts for every cent. Built for the University of Venda tender FIN/01/2026, Student Allowance Disbursement and Accommodation Payment Solution.

ITS sends a sealed payment file. PayStue checks each payment, the University approves, the bank pays, the student gets an SMS, and the result goes back to ITS. At month end the ledger, the bank statement and the payments must agree before anyone can sign.

![Overview](evidence/screens/overview.png)

## Run it

Needs Node 22.18 or newer. No database to install.

```
npm install
npm run demo
```

Open http://localhost:8080 and choose a person to sign in as. The first start loads ten months of invented history, which takes about 40 seconds. With Docker and a real PostgreSQL server: `docker compose up --build`.

Things to try:

1. **Takalani**, finance approver: approve the meal batch, and watch it reach Paid within a minute.
2. **Nokuthula**, operations: work through the five stopped payments under Exceptions.
3. **Zanele**, a student: check a payment, then change the bank account.
4. Open any payment to see its path from ITS file to bank account.

## Read next

| | |
|---|---|
| [Tender compliance](docs/TENDER-COMPLIANCE.md) | What is met, what the bidder must still supply, and questions for the University |
| [Process, controls and security](docs/CONTROLS.md) | Process flow, fraud prevention, POPIA, recovery, exit |
| [ITS interface](docs/ITS-INTERFACE.md) | File formats and transport, for Adapt IT |
| [Testing](docs/TESTING.md) | Environments, tests, and how to trigger each outcome |
| [Sample evidence](evidence/) | Reports, statements and reconciliations. All invented data |

## Before real money

The bank, account verification and SMS services are simulated. Production mode refuses to start until these are connected:

| What | Where |
|---|---|
| Sponsoring bank | `RAIL=iso20022`, then agree the file details with the bank |
| Account verification | A provider in `server/adapters/avs.ts`, chosen in `server/index.ts` |
| SMS and e-mail | A gateway in `server/domain/notify.ts`, chosen in `server/index.ts` |
| Cash-out partner | An API key for `/partner/v1/vouchers/redeem` |
| Entra ID sign-in | `OIDC_*` in `.env` |
| ITS | Adapt IT builds the export and import, then `npm run keys` |

Then: `npm run admin -- "Full name" email` creates the first user, and real rates replace the R1.00 samples. It also needs an independent security test and the licences listed in the compliance document.

## Layout

```
server/domain     rules, batches, ledger, settlement, reconciliation, billing
server/h2h        ITS files: format, encryption, exchange
server/adapters   bank and account verification
server/db         schema, with the controls the database enforces itself
web/src           console and student portal
scripts           sample data, ITS client, volume test, evidence pack
```

Money is whole cents throughout. Settings are in `.env.example`.
