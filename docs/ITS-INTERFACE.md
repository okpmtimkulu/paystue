# ITS interface, version 1.0

How ITS and PayStue exchange files without anyone's PC in between. This is the document to give Adapt IT. `scripts/its-client.ts` is a working example of the University side, and `evidence/S201-its-files/` holds one sample of every file.

## How files travel

| | HTTPS | SFTP folders |
|---|---|---|
| Send | `POST /h2h/v1/files`, body is the sealed file, header `X-File-Name` | Put the file in `in/`. Upload under a name that does not end in `.pgp`, then rename |
| Answer | In the same response: 202 accepted, 422 refused with the reason | `ACK` file in `out/`, normally within 10 seconds |
| Collect | `GET /h2h/v1/files`, then `GET /h2h/v1/files/{id}` | Read `out/` |
| Who may connect | API key in `Authorization: Bearer`, and only from listed addresses | SSH key and address rule on the SFTP server |

Every file, both ways, is PGP encrypted to the receiver and signed by the sender, on top of TLS or SSH. A file that is unsigned or signed with another key is refused. Keys are exchanged once: `npm run keys` creates PayStue's pair, and the fingerprints are confirmed by phone.

Try it in the test environment:

```
npm run its -- key
npm run its -- send instructions.csv --ref PAY-202702-MEAL --date 2027-02-02
npm run its -- collect
```

## Format

UTF-8 text, fields separated by `|`, lines ending in CR LF. One header, numbered records, one trailer. Amounts are rand with two decimals and a point. A field may not contain `|`.

**Header**, 9 fields: `H|PAYSTUE|1.0|type|sender|file reference|created|payment date|description`

**Trailer**, 3 fields: `T|number of records|sum of amounts` (`0.00` where there are no amounts)

The file reference is 4 to 40 letters, digits, `_`, `.` or `-`, and is never used twice.

### Files from ITS

**PAYINS, payment instructions.** `P|line|instruction reference|category|funder|student number|payee number|period|amount|branch|account`

- Category: `MEAL`, `ACCOMMODATION`, `TRANSPORT`, `BOOKS`, `TUITION`. Period: `YYYY-MM`.
- Payee number is the student's own number, or the provider's for accommodation. Empty means the student.
- Branch and account are optional. If given, they must equal the verified account or the payment is stopped.
- One file may mix any amounts. A payment of R105 000 000.00 beside small ones is part of the volume test.

**BENMAST, students and accommodation providers.**

- Student, 13 fields: `S|line|student number|ID number|name|cell|e-mail|registered Y/N|EFT or CASH|branch|account|TRANSACTION or SAVINGS|account holder`
- Provider, 14 fields: `A|line|provider number|company registration|name|cell|e-mail|accredited Y/N|accredited until|beds|branch|account|TRANSACTION or SAVINGS|account holder`

Send new and changed records only, or everything. A changed account is verified before it is paid.

### Files to ITS

| Type | When | Record |
|---|---|---|
| ACK | Every file, at once | `R\|1\|file reference\|ACCEPTED, PARTIAL or REJECTED\|reason\|records\|accepted\|refused\|value accepted\|batch\|SHA-256 of the content`, then per refused line `E\|n\|line\|instruction reference\|code\|message` |
| AVSRES | After a BENMAST | `V\|n\|number\|last four digits\|VERIFIED, FAILED or UNAVAILABLE\|reason\|account found\|ID matches\|name matches\|open\|accepts credits\|time` |
| STATUS | When payments reach a final status, and again if that changes | `S\|n\|instruction reference\|PAID, REJECTED, FAILED, REVERSED or REFUNDED\|reason\|amount\|category\|funder\|bank reference\|time` |
| RECON | When a month is signed off | `J\|n\|date\|kind\|account\|funder\|category\|debit\|credit\|payments` |

RECON lines balance: debits equal credits for every date and kind. ITS maps `kind` and `account` to its own general ledger codes.

Accounts: `TRUST_BANK`, `UNIVERSITY_FUNDS`, `IN_CLEARING`, `VOUCHERS_ISSUED`.

## What gets refused

A whole file is refused, and nothing in it is processed, when the structure, numbering, record count or total is wrong, or when the file was sent before (same reference or same content, code `DUPLICATE_FILE`). Several files a day are normal. Each one is stored under its own identity and nothing is overwritten, including refused attempts.

Single lines are refused with `DUPLICATE_REF`, `UNKNOWN_FUNDER`, `UNKNOWN_STUDENT`, `UNKNOWN_PAYEE` or `INVALID_RECORD`. The rest of the file continues.

## If the link is down

A bursary officer can upload the same file in the console. It passes the same checks and still needs approval. This can be switched off under Settings.

## Who does what

ITS is licensed to the University and supported by Adapt IT, so changes inside ITS go through Adapt IT. Their work is to export the two files, import the four, and run the exchange on a schedule. If Adapt IT prefers the bank format it is already building for payroll, only `server/h2h/format.ts` has to change.
