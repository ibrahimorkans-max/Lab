-- M1: sync core (spec section 11). The same schema runs in the cloud and on every
-- Branch Node; some tables are only written in one of the two modes (noted below).

-- ---------------------------------------------------------------------------
-- Change events: the node outbox, the cloud's accepted log and pull feed, and
-- the node's copy of events it pulled. One table, one envelope (spec 11.3).
-- ---------------------------------------------------------------------------
create table change_event (
  event_id           uuid primary key,
  tenant_id          uuid not null references tenant,
  node_id            uuid not null,
  node_seq           bigint not null,
  -- Cloud only: position in the tenant's pull feed, assigned in commit order.
  cloud_seq          bigint,
  aggregate          text not null,
  aggregate_id       uuid not null,
  type               text not null,
  base_version       int,
  new_version        int,
  hlc                text not null,
  local_time         timestamptz not null,
  server_received_at timestamptz,
  depends_on         uuid[] not null default '{}',
  payload            jsonb not null,
  payload_schema     text not null,
  sig                bytea,
  -- Node outbox: pending | accepted | duplicate | conflict | rejected | superseded
  -- Node inbox:  applied
  -- Cloud:       accepted | conflict
  sync_status        text not null,
  status_detail      text,
  flags              text[] not null default '{}',
  attempts           int not null default 0,
  last_attempt_at    timestamptz,
  created_at         timestamptz not null default now(),
  unique (node_id, node_seq),
  unique (tenant_id, cloud_seq)
);
create index change_event_outbox on change_event (node_seq) where sync_status = 'pending';
create index change_event_aggregate on change_event (aggregate, aggregate_id);
create index change_event_status on change_event (tenant_id, sync_status);

-- Origin order of events written by this process (node outbox, or the cloud's own events).
create sequence node_event_seq;

-- Cloud only: per-tenant counters. Updating the row locks it until commit, so
-- feed positions are handed out in commit order and a puller never skips one.
create table tenant_feed (
  tenant_id     uuid primary key references tenant,
  last_seq      bigint not null default 0
);

-- ---------------------------------------------------------------------------
-- Branch Nodes (cloud only): enrolment, credentials, sync health.
-- ---------------------------------------------------------------------------
create table node (
  id                    uuid primary key,
  tenant_id             uuid not null references tenant,
  branch_id             uuid not null references branch,
  name                  text not null,
  status                text not null check (status in ('pending','active','revoked')),
  enrollment_hash       bytea,
  enrollment_expires_at timestamptz,
  secret_hash           bytea,
  public_key            bytea,
  app_version           text,
  last_push_at          timestamptz,
  last_pull_at          timestamptz,
  last_pull_cursor      bigint not null default 0,
  last_clock_skew_ms    bigint,
  registered_at         timestamptz,
  created_at            timestamptz not null default now(),
  created_by            uuid
);
create index node_tenant on node (tenant_id);

-- Node only: this node's own sync bookkeeping (one row).
create table node_sync_state (
  tenant_id       uuid primary key references tenant,
  pull_cursor     bigint not null default 0,
  last_push_at    timestamptz,
  last_pull_at    timestamptz,
  last_success_at timestamptz,
  last_error      text,
  last_error_at   timestamptz
);

-- ---------------------------------------------------------------------------
-- Conflicts (spec 11.5): never resolved by last-write-wins.
-- ---------------------------------------------------------------------------
create table sync_conflict (
  id           uuid primary key,
  tenant_id    uuid not null references tenant,
  event_id     uuid not null references change_event,
  node_id      uuid not null,
  aggregate    text not null,
  aggregate_id uuid not null,
  kind         text not null,
  detail       jsonb not null,
  status       text not null default 'open' check (status in ('open','resolved')),
  resolution   text,
  note         text,
  resolved_by  uuid,
  resolved_at  timestamptz,
  created_at   timestamptz not null default now()
);
create index sync_conflict_open on sync_conflict (tenant_id) where status = 'open';

-- ---------------------------------------------------------------------------
-- Sync probe: a small aggregate that exercises the whole sync path. Also used
-- in operations as a canary ("write here, see it arrive there").
-- ---------------------------------------------------------------------------
create table sync_probe (
  id             uuid primary key,
  tenant_id      uuid not null references tenant,
  branch_id      uuid not null references branch,
  label          text not null,
  counter        bigint not null default 0,
  version        int not null default 1,
  origin_node_id uuid not null,
  created_by     uuid,
  created_at     timestamptz not null,
  updated_at     timestamptz not null
);
create index sync_probe_tenant on sync_probe (tenant_id);

-- ---------------------------------------------------------------------------
-- Row-level security and grants
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['change_event','tenant_feed','node','node_sync_state','sync_conflict','sync_probe'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy tenant_isolation on %I using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant())', t);
  end loop;
end $$;

grant select, insert, update on change_event, tenant_feed, node, node_sync_state, sync_conflict, sync_probe to lims_app;
grant usage, select on sequence node_event_seq to lims_app;
-- Pulled reference data replaces a user's grants as a whole.
grant delete on user_role to lims_app;
