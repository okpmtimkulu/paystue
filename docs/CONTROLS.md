# Process, controls and security

## Process flow

```mermaid
flowchart TD
  A[ITS sends a sealed payment file] --> B{Signature, totals and<br/>duplicate file check}
  B -- refused --> A2[ACK file with the reason]
  B -- accepted --> C[14 control rules on every payment]
  C -- stopped --> D[Exception queue:<br/>release with a reason, reject, or fix the cause]
  C -- passed --> E[University approves with a one-time code<br/>two people from R1 million or if urgent]
  D --> E
  E --> F{Controls again, content unchanged,<br/>funds in trust 3 days?}
  F -- no --> G[Waits, with the reason shown]
  F -- yes --> H[Sent to the bank, or cash voucher issued]
  H --> I[Bank result, SMS, STATUS file to ITS]
  I -- returned --> J[Money back in trust:<br/>pay again or refund the funder]
  I --> K[Monthly reconciliation and sign-off]
```

Any payment can be opened under Payments to see this path with its times, people and references.

## Who may do what

| | Bursary officer | Finance approver | Auditor | PayStue operations | PayStue administrator |
|---|---|---|---|---|---|
| Upload files, urgent payments, reissues | Yes | | | | |
| Approve payments, refunds, reconciliations and invoices | | Yes | | | |
| Release or reject a stopped payment | | Yes, but then not approve that batch | | Yes | |
| Change bank details | Yes, verified again | | | Yes, verified again | |
| Prepare reconciliations and invoices | | | | Yes | |
| Users, settings, rates | | | | | Yes |
| Read everything | Yes | Yes | Yes | Yes | Yes |

No PayStue role can approve a payment. A new University approver invited by PayStue must be countersigned by an existing one.

## Fraud prevention and detection

**Prevent**

| Risk | Control |
|---|---|
| Altered or forged payment file | PGP signature, address allow-list, record count and total |
| File or payment sent twice | File refused by reference and by content. Repeat payments are held, and the database itself refuses a second live payment for the same student, category and month |
| One person pays themselves | Creator, exception handler and approver must be different people |
| Batch changed after approval | Each approval is tied to a fingerprint of the content. Any change voids it |
| Account takeover of a student | Bank change needs a one-time code sent to the number on record. The new account is verified, the change is confirmed by SMS, and the next payment is held for 7 days' review |
| Payment to the wrong account | Only verified accounts are paid: exists, belongs to the ID and name, open, accepts credits |
| Stolen staff password | Authenticator code at sign-in and again for every approval. Each code works once. Five failures lock the account |

**Detect.** Each payment is checked for: possible duplicate, same person under two student numbers, account shared by several people, bank details changed recently, amount above the category limit, provider over its accredited beds, unusual period, no verified account, account differs from the verified one, student not registered, provider not accredited, wrong recipient for the funder, sanctions list match, and account changed after approval. The rules run at intake and again just before release.

**Respond.** An incident is logged with severity, payments affected and value at risk. A clock runs to the 24-hour deadline for telling the University. Containment, notification, cause and closure are recorded step by step, and each step is in the audit trail.

**Check.** The audit trail is append-only and each record carries a fingerprint of the one before it. Auditors can verify the whole chain themselves under Audit trail.

## University money

- One trust account, with a separate ledger pool per funder. The ledger has no account for the provider's own money.
- Double entry, enforced by the database: entries must balance, cannot be edited or deleted, and cannot be posted into a closed month.
- Trust account = available funds + payments in clearing + uncollected vouchers. This is checked in every reconciliation, against the bank statement.
- Interest is credited to the University.
- Charges are paid only from the pool the University chose, and only after its approver accepts the invoice. Accommodation charges are invoiced to providers. A student cannot be charged: there is no such option.
- A failure the University caused is not charged.

## Personal information (POPIA)

| Subject | In the software | To arrange |
|---|---|---|
| Security | ID and account numbers, file contents and voucher PINs encrypted with AES-256-GCM. Screens show the last four digits | Disk encryption, key in a vault |
| Access by the student | Students can download everything held about them, including which staff opened their record | |
| Breach notice | 24-hour deadline tracked per incident | Operator agreement with the University |
| Storage in South Africa | Runs on any server, sends no data to outside services | Choose a South African data centre |
| Return of data | One download with every record as CSV, field list included | |
| Deletion at the end | Not automated, on purpose: a person must do it after the University confirms it has its data and retention periods have passed | Certificate of destruction |

## Availability and recovery

**In the software.** Every step can be repeated safely, so a crash or restart cannot pay twice or lose a result. Several servers can run together and only one processes at a time. File uploads in the console cover an ITS link failure. Service levels report measures acknowledgement time, settlement time, query response and availability.

**To arrange with the hosting.** A second PostgreSQL server with streaming replication, point-in-time backups kept in a second South African location, monitoring of `/healthz`, and a restore test every quarter. Suggested targets for the contract: 99.5% availability, 4 hours to recover, 5 minutes of data at most.

## Exit

The University can download everything at any time under Settings, without asking PayStue: 25 CSV files, including a field list and the audit chain. Uncollected vouchers and payments in clearing are run down, the last reconciliation is signed, and the remaining funds are returned through a refund with University approval. The ITS format is documented and free to reuse with the next provider.
