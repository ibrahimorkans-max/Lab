-- M6: notifications (NTF-001..005, APT-004) and the patient portal (POR-001..003).
--
-- A message starts as a notification_request written on the node where the event
-- happened, in the same transaction as the event (NTF-002). It travels to the
-- cloud with the rest of the outbox. Only the cloud sends: it checks the event's
-- conditions there (e.g. the report is authorized and confirmed in the cloud),
-- and each (request, channel, recipient) is sent at most once (NTF-003).

create table notification_request (
  id               uuid primary key,
  tenant_id        uuid not null references tenant,
  branch_id        uuid not null references branch,
  event            text not null check (event in ('report_ready', 'appointment_booked', 'appointment_reminder', 'critical_result')),
  patient_id       uuid,
  order_id         uuid,
  report_id        uuid,
  appointment_id   uuid,
  critical_id      uuid,
  -- Facts known where the event happened (names, times, preparation text).
  payload          jsonb not null default '{}',
  -- Not before this time (reminders).
  send_after       timestamptz not null,
  version          int not null default 1,
  origin_node_id   uuid not null,
  created_at       timestamptz not null,
  -- Cloud only: when the request was turned into deliveries.
  expanded_at      timestamptz
);
create index notification_request_open on notification_request (send_after) where expanded_at is null;

-- NTF-001: per tenant, event, channel and language. Without one, built-in wording is used.
create table notification_template (
  id          uuid primary key,
  tenant_id   uuid not null references tenant,
  event       text not null,
  channel     text not null check (channel in ('sms', 'whatsapp', 'email')),
  language    text not null default 'en',
  subject     text,
  body        text not null,
  version     int not null default 1,
  updated_by  uuid,
  updated_at  timestamptz not null,
  unique (tenant_id, event, channel, language)
);

create table notification_delivery (
  id                  uuid primary key,
  tenant_id           uuid not null references tenant,
  request_id          uuid not null references notification_request,
  event               text not null,
  channel             text not null check (channel in ('sms', 'whatsapp', 'email')),
  recipient           text not null,
  recipient_kind      text not null check (recipient_kind in ('patient', 'staff')),
  -- NTF-003: (event, channel, recipient). A second insert is a no-op.
  dedupe_key          text not null,
  language            text not null default 'en',
  status              text not null default 'waiting'
                      check (status in ('waiting', 'queued', 'sending', 'sent', 'delivered', 'failed', 'skipped')),
  status_reason       text,
  attempts            int not null default 0,
  next_attempt_at     timestamptz not null,
  last_error          text,
  provider            text,
  provider_message_id text,
  subject             text,
  body                text,
  sent_at             timestamptz,
  delivered_at        timestamptz,
  created_at          timestamptz not null,
  updated_at          timestamptz not null,
  unique (tenant_id, dedupe_key)
);
create index notification_delivery_due on notification_delivery (next_attempt_at) where status in ('waiting', 'queued');
create index notification_delivery_request on notification_delivery (request_id);
create unique index notification_delivery_provider on notification_delivery (provider, provider_message_id) where provider_message_id is not null;

-- NTF-004: every attempt and provider answer, for support.
create table notification_attempt (
  id                  uuid primary key,
  tenant_id           uuid not null references tenant,
  delivery_id         uuid not null references notification_delivery,
  at                  timestamptz not null,
  outcome             text not null check (outcome in ('sent', 'failed', 'delivered', 'undelivered')),
  error               text,
  provider_message_id text
);
create index notification_attempt_delivery on notification_attempt (delivery_id, at);

-- NTF-005 and the portal language, set by the patient.
create table patient_preference (
  tenant_id   uuid not null references tenant,
  patient_id  uuid not null references patient,
  language    text not null default 'en',
  opt_out     text[] not null default '{}',
  updated_at  timestamptz not null,
  primary key (tenant_id, patient_id)
);

-- ---------------------------------------------------------------------------
-- Portal (cloud only, POR-001..003)
-- ---------------------------------------------------------------------------
create table portal_account (
  id            uuid primary key,
  tenant_id     uuid not null references tenant,
  -- Normalized: digits of a phone number, or a lower-cased email address.
  contact       text not null,
  contact_kind  text not null check (contact_kind in ('phone', 'email')),
  verified_at   timestamptz,
  last_login_at timestamptz,
  created_at    timestamptz not null,
  unique (tenant_id, contact)
);

create table portal_otp (
  id          uuid primary key,
  tenant_id   uuid not null references tenant,
  contact     text not null,
  code_hash   text not null,
  attempts    int not null default 0,
  expires_at  timestamptz not null,
  consumed_at timestamptz,
  ip          text,
  created_at  timestamptz not null
);
create index portal_otp_contact on portal_otp (tenant_id, contact, created_at);
create index portal_otp_ip on portal_otp (ip, created_at);

create table portal_session (
  id           uuid primary key,
  tenant_id    uuid not null references tenant,
  account_id   uuid not null references portal_account,
  secret_hash  bytea not null,
  expires_at   timestamptz not null,
  revoked_at   timestamptz,
  last_seen_at timestamptz,
  created_at   timestamptz not null
);

-- POR-003: report links carry a random 128-bit token; only its hash is stored.
create table report_link (
  id          uuid primary key,
  tenant_id   uuid not null references tenant,
  token_hash  text not null unique,
  report_id   uuid not null references report,
  account_id  uuid references portal_account,
  delivery_id uuid references notification_delivery,
  expires_at  timestamptz not null,
  created_at  timestamptz not null
);

-- A visit booked in the portal (cloud). It is copied to the branch's node, which
-- books it against the real capacity and answers with an appointment.
create table booking_request (
  id          uuid primary key,
  tenant_id   uuid not null references tenant,
  branch_id   uuid not null references branch,
  account_id  uuid not null,
  patient_id  uuid not null,
  starts_at   timestamptz not null,
  tests       text[] not null,
  notes       text,
  version     int not null default 1,
  created_at  timestamptz not null
);

alter table appointment add column booking_request_id uuid unique;

-- ---------------------------------------------------------------------------
-- The cloud's notification worker runs for every tenant. RLS hides tenants from
-- each other, so this is the one way to learn which tenants have work. It
-- returns ids only.
-- ---------------------------------------------------------------------------
create or replace function app_notification_tenants() returns setof uuid
language sql stable security definer set search_path = public as $$
  select tenant_id from notification_request where expanded_at is null and send_after <= now() + interval '1 minute'
  union
  select tenant_id from notification_delivery where status in ('waiting', 'queued') and next_attempt_at <= now()
  union
  select tenant_id from notification_delivery where status = 'sending' and updated_at < now() - interval '10 minutes'
$$;
revoke all on function app_notification_tenants() from public;
grant execute on function app_notification_tenants() to lims_app;

-- A delivery receipt from a provider names only its own message id.
create or replace function app_delivery_by_provider(p_provider text, p_message_id text) returns table (tenant_id uuid, id uuid)
language sql stable security definer set search_path = public as $$
  select tenant_id, id from notification_delivery where provider = p_provider and provider_message_id = p_message_id
$$;
revoke all on function app_delivery_by_provider(text, text) from public;
grant execute on function app_delivery_by_provider(text, text) to lims_app;

-- A report link names only its token.
create or replace function app_report_link(p_token_hash text) returns table (tenant_id uuid, report_id uuid, expires_at timestamptz)
language sql stable security definer set search_path = public as $$
  select tenant_id, report_id, expires_at from report_link where token_hash = p_token_hash
$$;
revoke all on function app_report_link(text) from public;
grant execute on function app_report_link(text) to lims_app;

do $$
declare t text;
begin
  foreach t in array array['notification_request', 'notification_template', 'notification_delivery', 'notification_attempt', 'patient_preference',
                           'portal_account', 'portal_otp', 'portal_session', 'report_link', 'booking_request'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy tenant_isolation on %I using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant())', t);
  end loop;
end $$;

grant select, insert, update on notification_request, notification_template, notification_delivery, patient_preference,
  portal_account, portal_otp, portal_session, booking_request to lims_app;
grant select, insert on notification_attempt, report_link to lims_app;
