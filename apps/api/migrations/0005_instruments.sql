-- M4: instrument integration (spec module 9) and printing (SPC-002/003).
-- These records stay on the Branch Node: they configure local devices and hold raw
-- analyzer traffic. What reaches the cloud is the results they produce.

-- Device Agents on the lab LAN, each with its own credential (INS-001).
create table agent (
  id           uuid primary key,
  tenant_id    uuid not null references tenant,
  branch_id    uuid not null references branch,
  name         text not null,
  secret_hash  bytea not null,
  status       text not null default 'active' check (status in ('active', 'revoked')),
  last_seen_at timestamptz,
  created_by   uuid,
  created_at   timestamptz not null default now()
);

create table analyzer (
  id              uuid primary key,
  tenant_id       uuid not null references tenant,
  branch_id       uuid not null references branch,
  code            text not null,
  name            text not null,
  model           text not null,
  protocol        text not null check (protocol in ('astm', 'hl7')),
  -- Where this model puts the barcode, test code, value… (see src/instruments/profiles.ts).
  profile         jsonb not null,
  -- INS-005: [{instrument_code, test_code, parameter_code, factor}]
  mappings        jsonb not null default '[]',
  bidirectional   boolean not null default false,
  status          text not null default 'active' check (status in ('active', 'inactive')),
  last_message_at timestamptz,
  version         int not null default 1,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (tenant_id, branch_id, code)
);

-- INS-003: every message exactly as received, stored before it is parsed.
create table instrument_message (
  id           uuid primary key,          -- the agent's message id: a resend is stored once
  tenant_id    uuid not null references tenant,
  branch_id    uuid not null references branch,
  analyzer_id  uuid references analyzer,
  analyzer_code text not null,
  agent_id     uuid references agent,
  protocol     text not null,
  raw          text not null,
  sha256       text not null,
  received_at  timestamptz not null,
  stored_at    timestamptz not null default now(),
  -- received | imported | answered | duplicate | quarantined | discarded | ignored
  status       text not null,
  detail       text,
  accessions   text[] not null default '{}',
  parsed       jsonb,
  result_count int not null default 0,
  handled_by   uuid,
  handled_at   timestamptz
);
create index instrument_message_dup on instrument_message (analyzer_id, sha256, received_at);
create index instrument_message_status on instrument_message (tenant_id, status, stored_at);

-- Printers reported by agents, and the jobs they pull (SPC-003).
create table printer (
  id               uuid primary key,
  tenant_id        uuid not null references tenant,
  branch_id        uuid not null references branch,
  agent_id         uuid not null references agent,
  agent_printer_id text not null,
  name             text not null,
  kind             text not null check (kind in ('label', 'receipt')),
  last_seen_at     timestamptz not null default now(),
  unique (agent_id, agent_printer_id)
);

create table print_job (
  id         uuid primary key,
  tenant_id  uuid not null references tenant,
  branch_id  uuid not null references branch,
  printer_id uuid not null references printer,
  data       text not null,
  encoding   text not null default 'utf8',
  status     text not null default 'queued' check (status in ('queued', 'claimed', 'done', 'failed')),
  error      text,
  label      text,
  created_by uuid,
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  done_at    timestamptz
);
create index print_job_queue on print_job (printer_id, status, created_at);

-- Results imported from an analyzer have no person as "entered by" (INS-007).
alter table result_version alter column user_id drop not null;
alter table result_version add column source text not null default 'manual' check (source in ('manual', 'analyzer'));
alter table result_version add column instrument_message_id uuid;
alter table result_version add constraint result_version_actor check (user_id is not null or source = 'analyzer');

-- Agents authenticate before any tenant context exists, like nodes: the token carries the tenant.

do $$
declare t text;
begin
  foreach t in array array['agent', 'analyzer', 'instrument_message', 'printer', 'print_job'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy tenant_isolation on %I using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant())', t);
  end loop;
end $$;

grant select, insert, update on agent, analyzer, instrument_message, printer, print_job to lims_app;
