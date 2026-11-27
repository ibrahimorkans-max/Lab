-- M0: tenancy, identity, sessions, audit.
-- Runs as the owner role. The runtime role `lims_app` is created by the migrator
-- before this file runs and is subject to row-level security on every table.

create extension if not exists citext;

-- Current tenant for this transaction, or NULL when none is set.
create or replace function app_current_tenant() returns uuid
language sql stable as $$
  select nullif(current_setting('app.tenant_id', true), '')::uuid
$$;

-- ---------------------------------------------------------------------------
-- Tenancy
-- ---------------------------------------------------------------------------
create table tenant (
  id                 uuid primary key,
  name               text not null,
  slug               citext not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  country            char(2) not null,
  currency           char(3) not null,
  timezone           text not null,
  subscription_state text not null default 'trial'
    check (subscription_state in ('trial','active','past_due','grace','suspended','terminated')),
  trial_ends_at      timestamptz,
  settings           jsonb not null default '{}',
  version            int not null default 1,
  created_at         timestamptz not null default now()
);

create table branch (
  id               uuid primary key,
  tenant_id        uuid not null references tenant,
  code             varchar(6) not null check (code ~ '^[A-Z0-9]{2,6}$'),
  name             text not null,
  kind             text not null check (kind in ('lab','collection_center')),
  parent_branch_id uuid references branch,
  address          jsonb not null default '{}',
  phone            text,
  timezone         text,
  version          int not null default 1,
  created_at       timestamptz not null default now(),
  created_by       uuid,
  unique (tenant_id, code)
);
create index branch_tenant on branch (tenant_id);

-- ---------------------------------------------------------------------------
-- Identity
-- ---------------------------------------------------------------------------
create table app_user (
  id                  uuid primary key,
  tenant_id           uuid not null references tenant,
  username            citext not null,
  email               citext,
  display_name        text not null,
  qualification       text,
  password_hash       text not null,
  mfa_secret          text,
  mfa_enabled         boolean not null default false,
  status              text not null default 'active' check (status in ('active','disabled')),
  failed_login_count  int not null default 0,
  failed_window_start timestamptz,
  locked_until        timestamptz,
  version             int not null default 1,
  created_at          timestamptz not null default now(),
  created_by          uuid,
  unique (tenant_id, username)
);

create table role (
  id          uuid primary key,
  tenant_id   uuid not null references tenant,
  name        text not null,
  description text,
  permissions text[] not null default '{}',
  is_template boolean not null default false,
  version     int not null default 1,
  created_at  timestamptz not null default now(),
  unique (tenant_id, name)
);

create table user_role (
  tenant_id      uuid not null references tenant,
  user_id        uuid not null references app_user,
  role_id        uuid not null references role,
  -- Either every branch of the tenant, including ones created later, or a fixed list.
  all_branches   boolean not null default false,
  branch_ids     uuid[] not null default '{}' check (all_branches or cardinality(branch_ids) > 0),
  department_ids uuid[],
  valid_from     timestamptz,
  valid_until    timestamptz,
  granted_by     uuid,
  granted_at     timestamptz not null default now(),
  primary key (user_id, role_id)
);
create index user_role_tenant on user_role (tenant_id);

create table auth_session (
  id           uuid primary key,
  tenant_id    uuid not null references tenant,
  user_id      uuid not null references app_user,
  refresh_hash bytea not null,
  expires_at   timestamptz not null,
  revoked_at   timestamptz,
  revoke_reason text,
  reauth_at    timestamptz,
  user_agent   text,
  ip           text,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz not null default now()
);
create index auth_session_user on auth_session (tenant_id, user_id);

-- ---------------------------------------------------------------------------
-- Audit (append-only, hash-chained per tenant and node)
-- ---------------------------------------------------------------------------
create table audit_event (
  id          uuid primary key,
  tenant_id   uuid not null references tenant,
  node_id     uuid not null,
  seq         bigint not null,
  branch_id   uuid,
  user_id     uuid,
  device_id   uuid,
  action      text not null,
  record_type text not null,
  record_id   uuid,
  before      jsonb,
  after       jsonb,
  reason      text,
  local_time  timestamptz not null,
  server_time timestamptz,
  prev_hash   bytea not null,
  hash        bytea not null,
  unique (tenant_id, node_id, seq)
);

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------
alter table tenant enable row level security;
alter table tenant force row level security;
create policy tenant_isolation on tenant
  using (id = app_current_tenant()) with check (id = app_current_tenant());

do $$
declare t text;
begin
  foreach t in array array['branch','app_user','role','user_role','auth_session','audit_event'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy tenant_isolation on %I using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant())', t);
  end loop;
end $$;

-- Login needs the tenant id before any tenant context exists. This function is
-- the only way the runtime role can map a slug to an id, and it returns nothing else.
create or replace function app_resolve_tenant(p_slug text) returns uuid
language sql stable security definer set search_path = public as $$
  select id from tenant where slug = p_slug::citext and subscription_state <> 'terminated'
$$;
revoke all on function app_resolve_tenant(text) from public;

-- ---------------------------------------------------------------------------
-- Grants for the runtime role
-- ---------------------------------------------------------------------------
grant usage on schema public to lims_app;
grant select, insert, update on tenant, branch, app_user, role, auth_session to lims_app;
grant select, insert, update, delete on user_role to lims_app;
grant select, insert on audit_event to lims_app;          -- append-only: no update/delete
grant execute on function app_current_tenant() to lims_app;
grant execute on function app_resolve_tenant(text) to lims_app;
