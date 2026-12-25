-- PayStue schema. Money is int8 cents. Dates are South African calendar dates.
-- Controls that must survive an application bug live here: append-only audit and
-- ledger, balanced journals, legal status transitions, one live payment per
-- beneficiary/category/period, students never charged.

create table settings (
  key text primary key, value jsonb not null, updated_by text, updated_at timestamptz not null default now()
);

create table funders (
  code text primary key check (code ~ '^[A-Z0-9_]{2,20}$'),
  name text not null,
  -- "unless the funder specifies a different recipient" (S101)
  accommodation_recipient text not null default 'PROVIDER' check (accommodation_recipient in ('PROVIDER','STUDENT')),
  active boolean not null default true
);

/* ---------- people ---------- */
create table users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email = lower(email)),
  name text not null,
  role text not null check (role in ('univ_maker','univ_approver','univ_auditor','psp_ops','psp_admin')),
  status text not null default 'INVITED' check (status in ('AWAITING_COUNTERSIGN','INVITED','ACTIVE','SUSPENDED')),
  password_hash text,
  totp_secret_enc text,
  totp_last_step bigint not null default 0,
  sso_subject text unique,
  setup_token_hash text,
  setup_expires_at timestamptz,
  failed_logins int not null default 0,
  locked_until timestamptz,
  last_login_at timestamptz,
  created_by text, created_at timestamptz not null default now()
);

create table beneficiaries (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('STUDENT','PROVIDER','INSTITUTION')), -- INSTITUTION: the University's own fee account (tuition)
  external_no text not null,
  name text not null,
  id_number_enc text, id_number_hash text,           -- students: SA ID or passport
  reg_no text,                                       -- providers: company registration
  cell text, email text,
  active boolean not null default true,
  registered boolean,                                -- students: registered this year
  accredited boolean, accredited_to date, capacity int, -- providers
  payout_method text not null default 'EFT' check (payout_method in ('EFT','CASH_VOUCHER')),
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (kind, external_no),
  check (payout_method = 'EFT' or kind = 'STUDENT')
);
create index on beneficiaries (id_number_hash);

create table bank_accounts (
  id uuid primary key default gen_random_uuid(),
  beneficiary_id uuid not null references beneficiaries(id),
  branch_code text not null, bank_name text not null,
  account_enc text not null, account_hash text not null, last4 text not null,
  account_type text not null default 'TRANSACTION' check (account_type in ('TRANSACTION','SAVINGS')),
  holder_name text not null,
  status text not null default 'UNVERIFIED' check (status in ('UNVERIFIED','VERIFIED','FAILED','SUPERSEDED')),
  is_current boolean not null default false,
  replaced_existing boolean not null default false,
  source text not null check (source in ('ITS','CONSOLE','SELF_SERVICE')),
  captured_by text not null, captured_at timestamptz not null, verified_at timestamptz,
  check (not is_current or status = 'VERIFIED')      -- only verified accounts can ever be paid
);
create unique index one_current_account on bank_accounts (beneficiary_id) where is_current;
create index on bank_accounts (account_hash);
create index on bank_accounts (beneficiary_id);

create table account_verifications (
  id bigint generated always as identity primary key,
  bank_account_id uuid not null references bank_accounts(id),
  requested_at timestamptz not null, completed_at timestamptz,
  account_found boolean, id_match boolean, name_match boolean, account_open boolean, accepts_credits boolean,
  outcome text not null check (outcome in ('VERIFIED','FAILED','UNAVAILABLE')),
  reason text, provider_ref text
);
create index on account_verifications (bank_account_id);

create table sessions (
  token_hash text primary key,
  user_id uuid references users(id), beneficiary_id uuid references beneficiaries(id),
  created_at timestamptz not null, expires_at timestamptz not null, last_seen_at timestamptz not null,
  ip text, user_agent text,
  check (num_nonnulls(user_id, beneficiary_id) = 1)
);

create table otp_challenges (
  id uuid primary key default gen_random_uuid(),
  beneficiary_id uuid not null references beneficiaries(id),
  purpose text not null check (purpose in ('LOGIN','BANK_CHANGE')),
  code_hash text not null, expires_at timestamptz not null, attempts int not null default 0, used_at timestamptz,
  created_at timestamptz not null
);

create table watchlist (
  id bigint generated always as identity primary key,
  name text not null, id_number_hash text not null unique, source text not null, added_at timestamptz not null default now()
);

/* ---------- files ---------- */
create table api_clients (
  id text primary key, name text not null, scope text not null check (scope in ('ITS','CASH_PARTNER')), key_hash text not null, allowed_ips text[] not null, active boolean not null default true,
  created_at timestamptz not null default now()
);

create table files (
  id uuid primary key default gen_random_uuid(),
  direction text not null check (direction in ('IN','OUT')),
  type text not null check (type in ('PAYINS','BENMAST','ACK','STATUS','RECON','AVSRES','UNKNOWN')),
  file_ref text not null, file_name text not null,
  channel text not null check (channel in ('SFTP','API','PORTAL','SYSTEM')),
  sha256 text not null, size int not null, content_enc text not null,
  status text not null check (status in ('RECEIVED','ACCEPTED','REJECTED','AVAILABLE','COLLECTED')),
  reason text,
  record_count int, control_total bigint,
  received_at timestamptz not null, processed_at timestamptz, acknowledged_at timestamptz, collected_at timestamptz,
  source_file_id uuid references files(id), batch_id uuid,
  submitted_by text
);
-- A file is accepted once. Rejected attempts are kept as evidence.
create unique index one_accepted_ref on files (file_ref) where direction = 'IN' and status <> 'REJECTED';
create unique index one_accepted_content on files (sha256) where direction = 'IN' and status <> 'REJECTED';
create index on files (direction, received_at desc);

create table file_line_errors (
  file_id uuid not null references files(id), line_no int not null, reference text, code text not null, message text not null,
  primary key (file_id, line_no, code)
);

/* ---------- payments ---------- */
create sequence batch_seq;
create table batches (
  id uuid primary key default gen_random_uuid(),
  batch_no text not null unique,
  origin text not null check (origin in ('H2H','PORTAL','URGENT','REISSUE','SPLIT')),
  parent_batch_id uuid references batches(id),
  source_file_id uuid references files(id),
  description text not null, payment_date date not null,
  status text not null check (status in ('IN_REVIEW','AWAITING_APPROVAL','APPROVED','SUBMITTED','COMPLETED','REJECTED')),
  status_note text,
  urgent boolean not null default false, urgent_reason text,
  created_by text not null, created_by_user uuid references users(id), created_at timestamptz not null,
  approved_at timestamptz, released_at timestamptz, rail_submitted_at timestamptz, completed_at timestamptz,
  check (not urgent or urgent_reason is not null)
);
alter table files add foreign key (batch_id) references batches(id);

create table batch_approvals (
  batch_id uuid not null references batches(id), user_id uuid not null references users(id),
  decision text not null check (decision in ('APPROVE','REJECT')),
  content_hash text not null, comment text, at timestamptz not null,
  primary key (batch_id, user_id)
);

create table payments (
  id bigint generated always as identity primary key,
  batch_id uuid not null references batches(id),
  instruction_ref text not null unique,
  category text not null check (category in ('MEAL','ACCOMMODATION','TRANSPORT','BOOKS','TUITION')),
  funder text not null references funders(code),
  student_id uuid not null references beneficiaries(id),
  payee_id uuid not null references beneficiaries(id),
  period text not null,
  amount bigint not null check (amount > 0),
  method text not null check (method in ('EFT','CASH_VOUCHER')),
  bank_account_id uuid references bank_accounts(id),
  supplied_account_hash text,
  urgent boolean not null default false,
  status text not null check (status in ('HELD','PENDING','SUBMITTED','PAID','REJECTED','FAILED','REVERSED','REFUNDED')),
  status_reason text, status_by text not null, status_at timestamptz not null,
  fail_cause text check (fail_cause in ('UNIVERSITY','BENEFICIARY','BANK')),
  duplicate_cleared boolean not null default false,
  released_at timestamptz, settled_at timestamptz, rail_ref text unique,
  reissue_of bigint references payments(id),
  recall_reason text, recall_by text, recall_requested_at timestamptz,
  reported_status text,                              -- last status returned to ITS
  created_at timestamptz not null,
  check (status not in ('SUBMITTED','PAID') or method = 'CASH_VOUCHER' or bank_account_id is not null)
);
-- Last line of defence against paying twice, whatever the application does.
create unique index one_live_payment on payments (student_id, category, period)
  where status in ('PENDING','SUBMITTED','PAID') and not duplicate_cleared;
create index on payments (batch_id);
create index on payments (payee_id, period);
create index on payments (student_id, category, period);
create index on payments (status);
create index on payments (settled_at);

create table payment_events (
  id bigint generated always as identity primary key,
  payment_id bigint not null references payments(id),
  from_status text, to_status text not null, reason text, actor text not null, at timestamptz not null
);
create index on payment_events (payment_id);

create function payment_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' then
    if (new.amount, new.instruction_ref, new.payee_id, new.student_id, new.category, new.funder, new.period)
       is distinct from (old.amount, old.instruction_ref, old.payee_id, old.student_id, old.category, old.funder, old.period) then
      raise exception 'Payment % is immutable', old.instruction_ref;
    end if;
    if new.status = old.status then return new; end if;
    if not ((old.status || '>' || new.status) = any (array[
      'HELD>PENDING','HELD>REJECTED','PENDING>HELD','PENDING>SUBMITTED','PENDING>REJECTED',
      'SUBMITTED>PAID','SUBMITTED>FAILED','SUBMITTED>REJECTED','SUBMITTED>REVERSED',
      'PAID>FAILED','PAID>REVERSED','FAILED>REFUNDED','REVERSED>REFUNDED'])) then
      raise exception 'Payment % cannot go from % to %', old.instruction_ref, old.status, new.status;
    end if;
  end if;
  insert into payment_events (payment_id, from_status, to_status, reason, actor, at)
  values (new.id, case when tg_op = 'UPDATE' then old.status end, new.status, new.status_reason, new.status_by, new.status_at);
  return new;
end $$;
create trigger payment_guard after insert or update on payments for each row execute function payment_guard();

create table exceptions (
  id bigint generated always as identity primary key,
  payment_id bigint not null references payments(id),
  rule text not null, severity text not null check (severity in ('BLOCK','REVIEW')),
  detail text not null, related_payment_id bigint references payments(id),
  status text not null default 'OPEN' check (status in ('OPEN','RELEASED','REJECTED','FIXED')),
  raised_at timestamptz not null, resolved_by text, resolved_by_user uuid references users(id), resolved_at timestamptz, note text,
  check (status <> 'RELEASED' or (severity = 'REVIEW' and note is not null))
);
create unique index one_open_exception on exceptions (payment_id, rule) where status = 'OPEN';
create index on exceptions (payment_id);
create index on exceptions (status);

create table vouchers (
  payment_id bigint primary key references payments(id),
  voucher_no text not null unique, pin_hash text not null,
  issued_at timestamptz not null, expires_at timestamptz not null,
  attempts int not null default 0, redeemed_at timestamptz, outlet text
);

/* ---------- ledger: one trust account, funds separately identifiable per funder ---------- */
create table period_closes (period text primary key, closed_at timestamptz not null, closed_by text not null);

create table journals (
  id bigint generated always as identity primary key,
  effective_date date not null, posted_at timestamptz not null,
  kind text not null check (kind in ('DEPOSIT','INTEREST','RELEASE','SETTLEMENT','REJECTION','RETURN','REVERSAL','VOUCHER_EXPIRY','CHARGES','REFUND')),
  description text not null, bank_ref text,          -- set when the journal moves the trust account
  ref_type text, ref_id text, created_by text not null
);
create index on journals (effective_date);
create index on journals (bank_ref);

create table ledger_entries (
  id bigint generated always as identity primary key,
  journal_id bigint not null references journals(id),
  account text not null check (account in ('TRUST_BANK','UNIVERSITY_FUNDS','IN_CLEARING','VOUCHERS_ISSUED')),
  funder text not null references funders(code),
  payment_id bigint references payments(id),
  amount bigint not null check (amount <> 0)         -- debit positive, credit negative
);
create index on ledger_entries (journal_id);
create index on ledger_entries (account, funder);
create index on ledger_entries (payment_id);

create function ledger_balanced() returns trigger language plpgsql as $$
begin
  if exists (select 1 from added group by journal_id, funder having sum(amount) <> 0) then
    raise exception 'Unbalanced journal';
  end if;
  return null;
end $$;
create trigger ledger_balanced after insert on ledger_entries referencing new table as added
  for each statement execute function ledger_balanced();

create function period_open() returns trigger language plpgsql as $$
begin
  if exists (select 1 from period_closes where period = to_char(new.effective_date, 'YYYY-MM')) then
    raise exception 'Period % is closed', to_char(new.effective_date, 'YYYY-MM');
  end if;
  return new;
end $$;
create trigger period_open before insert on journals for each row execute function period_open();

create table deposits (
  id uuid primary key default gen_random_uuid(),
  funder text not null references funders(code), amount bigint not null check (amount > 0),
  kind text not null default 'DEPOSIT' check (kind in ('DEPOSIT','INTEREST')),
  value_date date not null, bank_reference text not null unique,
  status text not null check (status in ('ADVISED','CONFIRMED','CANCELLED')),
  advised_by text not null, advised_at timestamptz not null, confirmed_by text, confirmed_at timestamptz
);

create table refunds (
  id uuid primary key default gen_random_uuid(),
  funder text not null references funders(code), amount bigint not null check (amount > 0),
  reason text not null, payment_ids bigint[] not null default '{}',
  status text not null check (status in ('REQUESTED','PAID','DECLINED')),
  requested_by text not null, requested_by_user uuid references users(id), requested_at timestamptz not null,
  decided_by text, decided_at timestamptz, bank_ref text
);

create table bank_statement_lines (
  id bigint generated always as identity primary key,
  line_date date not null, reference text not null, description text not null, amount bigint not null,
  source text not null, imported_at timestamptz not null,
  unique (line_date, reference, amount)
);

create table reconciliations (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('MONTHLY','ANNUAL')), period text not null, funder text not null default 'ALL',
  figures jsonb not null, figures_hash text not null, entries_hash text not null,
  status text not null check (status in ('PREPARED','SIGNED_OFF')),
  prepared_by text not null, prepared_by_user uuid references users(id), prepared_at timestamptz not null,
  reviewed_by text, reviewed_at timestamptz, review_note text,
  unique (kind, period, funder)
);

/* ---------- charges ---------- */
create table fee_rates (
  id bigint generated always as identity primary key,
  item text not null check (item in ('MEAL','ACCOMMODATION','TRANSPORT','BOOKS','TUITION','URGENT','AUDIT_SUPPORT','NOTIFICATION',
    'VERIFICATION','RETURNED','REVERSED_BEFORE','REVERSED_AFTER','CASH_ALTERNATIVE')),
  rate bigint not null check (rate >= 0),            -- fixed cents incl. VAT per transaction, never a percentage
  charged_to text not null check (charged_to in ('UNIVERSITY','PROVIDER')), -- a student is not a legal value
  effective_from date not null, set_by text not null, set_at timestamptz not null default now(),
  check (charged_to = 'UNIVERSITY' or item = 'ACCOMMODATION'),
  unique (item, effective_from)
);

create sequence invoice_seq;
create table invoices (
  id uuid primary key default gen_random_uuid(), invoice_no text not null unique,
  period text not null, party text not null check (party in ('UNIVERSITY','PROVIDER')), provider_id uuid references beneficiaries(id),
  total bigint not null, vat bigint not null,
  status text not null check (status in ('ISSUED','APPROVED','SETTLED','DISPUTED')),
  issued_at timestamptz not null, issued_by text not null, approved_by text, approved_at timestamptz, note text,
  check ((party = 'PROVIDER') = (provider_id is not null))
);
create unique index one_invoice_per_party on invoices (period, party, coalesce(provider_id, '00000000-0000-0000-0000-000000000000'::uuid));
create table invoice_lines (
  invoice_id uuid not null references invoices(id), item text not null, description text not null,
  quantity int not null, rate bigint not null, amount bigint not null, primary key (invoice_id, item, rate)
);
create table support_charges (
  id bigint generated always as identity primary key, period text not null, item text not null default 'AUDIT_SUPPORT',
  description text not null, quantity int not null check (quantity > 0), requested_by text not null, created_at timestamptz not null
);

/* ---------- service ---------- */
create table notifications (
  id bigint generated always as identity primary key,
  beneficiary_id uuid references beneficiaries(id), channel text not null check (channel in ('SMS','EMAIL')),
  recipient text not null, template text not null, body text not null, secret_enc text,
  payment_id bigint references payments(id), chargeable boolean not null default false,
  status text not null default 'QUEUED' check (status in ('QUEUED','SENT','FAILED')),
  attempts int not null default 0, created_at timestamptz not null, sent_at timestamptz
);
create index on notifications (status);
create index on notifications (beneficiary_id);

create sequence ticket_seq;
create table tickets (
  id uuid primary key default gen_random_uuid(), ticket_no text not null unique,
  beneficiary_id uuid references beneficiaries(id), raised_by text not null,
  topic text not null check (topic in ('PAYMENT_NOT_RECEIVED','BANK_DETAILS','AMOUNT_QUERY','VOUCHER','ACCOUNT_ACCESS','INTEGRATION','OTHER')),
  subject text not null, priority text not null check (priority in ('HIGH','NORMAL','LOW')),
  payment_id bigint references payments(id),
  status text not null default 'OPEN' check (status in ('OPEN','WAITING','RESOLVED')),
  created_at timestamptz not null, first_response_at timestamptz, resolved_at timestamptz,
  respond_by timestamptz not null, resolve_by timestamptz not null
);
create table ticket_messages (
  id bigint generated always as identity primary key, ticket_id uuid not null references tickets(id),
  author text not null, from_staff boolean not null, body text not null, at timestamptz not null
);
create index on ticket_messages (ticket_id);

create sequence incident_seq;
create table incidents (
  id uuid primary key default gen_random_uuid(), incident_no text not null unique,
  type text not null check (type in ('FRAUD','DATA_BREACH','OUTAGE','PROCESSING_ERROR')),
  severity text not null check (severity in ('CRITICAL','HIGH','MEDIUM','LOW')),
  title text not null, description text not null, payments_affected int, value_at_risk bigint,
  detected_at timestamptz not null, notify_by timestamptz not null,
  university_notified_at timestamptz, regulator_notified_at timestamptz, contained_at timestamptz, closed_at timestamptz,
  root_cause text, logged_by text not null
);

create table uptime_minutes (minute timestamptz primary key);
create table processing_metrics (
  id bigint generated always as identity primary key, batch_id uuid references batches(id), stage text not null,
  records int not null, amount bigint, started_at timestamptz not null, duration_ms int not null
);
create table parallel_runs (
  id uuid primary key default gen_random_uuid(), name text not null, period text not null,
  compared int not null, matched int not null, result jsonb not null, created_by text not null, created_at timestamptz not null
);

/* ---------- audit ---------- */
create table audit_log (
  id bigint primary key, at timestamptz not null, actor text not null, role text not null, ip text,
  action text not null, entity text, entity_id text, detail text not null,
  prev_hash text not null, hash text not null
);
create index on audit_log (entity, entity_id);
create index on audit_log (at desc);

create function append_only() returns trigger language plpgsql as $$
begin raise exception '% is append-only', tg_table_name; end $$;
create trigger append_only before update or delete on audit_log for each row execute function append_only();
create trigger append_only before update or delete on journals for each row execute function append_only();
create trigger append_only before update or delete on ledger_entries for each row execute function append_only();
create trigger append_only before update or delete on payment_events for each row execute function append_only();
create trigger append_only before delete on payments for each row execute function append_only();
create trigger append_only before delete on files for each row execute function append_only();
create trigger no_truncate before truncate on audit_log execute function append_only();
create trigger no_truncate before truncate on journals execute function append_only();
create trigger no_truncate before truncate on ledger_entries execute function append_only();
