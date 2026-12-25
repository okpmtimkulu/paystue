# Testing

## Environments

| `APP_ENV` | Purpose | Bank and messages |
|---|---|---|
| `test` | Development, training and acceptance, before and after go-live | Simulated. Every page and PDF is marked as a test |
| `parallel` | Beside the current service for up to two months. ITS link > Parallel run compares results line by line | Your choice of links, no sample sign-ins |
| `production` | Live | Refuses to start with a simulated bank, verification service or message gateway, without HTTPS, or with sample sign-ins |

## Automated tests

```
npm test                                                             embedded database
TEST_PG=postgres://user@host:5432/postgres npm test                  a real server, in throwaway databases
npm run typecheck
BENCH_PG=postgres://user@host:5432/postgres npm run bench            peak volume, about a minute
```

42 tests cover the payment path, every control rule, segregation of duties, ledger and reconciliation arithmetic, billing, the ITS and bank links, single sign-on, and access. They run on both database engines.

## Making things happen in the test environment

The last four digits of an account number choose what the simulated bank does.

| Ends in | Result |
|---|---|
| 9991 | Rejected by the bank |
| 9992 | Paid, then returned a minute later |
| 9993 | Verification: account not found |
| 9994 | Verification: ID and name do not match |
| 9995 | Verification: account closed |
| 9996 | Verification: account does not accept credits |
| 9997 | Verification service unavailable, tried again later |
| Anything else | Verified and paid within about 20 seconds |

One-time codes and SMS messages show on screen in the test environment, so no phone is needed.
