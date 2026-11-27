-- M2: clinical core. Catalog (cloud-owned, versioned), and the clinical records a
-- Branch Node owns: patients, orders, specimens, results, reports (spec 11.1).

create extension if not exists pg_trgm;

-- ---------------------------------------------------------------------------
-- Catalog: a draft document edited in the cloud, published as immutable versions.
-- ---------------------------------------------------------------------------
create table catalog_draft (
  tenant_id  uuid primary key references tenant,
  doc        jsonb not null,
  version    int not null default 1,
  updated_at timestamptz not null default now(),
  updated_by uuid
);

create table catalog_version (
  id           uuid primary key,
  tenant_id    uuid not null references tenant,
  number       int not null,
  doc          jsonb not null,
  published_at timestamptz not null,
  published_by uuid,
  notes        text,
  unique (tenant_id, number)
);

-- Per-writer number sequences (MRN, order, accession). Local to each node and to
-- the cloud, never synced: every number carries the writer's prefix.
create table number_sequence (
  tenant_id uuid not null references tenant,
  scope     text not null,
  next      bigint not null default 1,
  primary key (tenant_id, scope)
);

-- ---------------------------------------------------------------------------
-- Patients
-- ---------------------------------------------------------------------------
create table patient (
  id                   uuid primary key,
  tenant_id            uuid not null references tenant,
  branch_id            uuid not null references branch,
  mrn                  text not null,
  given_name           text not null,
  family_name          text,
  sex                  char(1) not null check (sex in ('M','F','U')),
  birth_date           date,
  birth_date_estimated boolean not null default false,
  phone                text,
  email                text,
  address              jsonb not null default '{}',
  -- [{type, value}], e.g. national ID, passport. Duplicates are flagged, not blocked (PAT-005).
  identifiers          jsonb not null default '[]',
  -- [{type, text_version, granted, captured_by, captured_at}] (PAT-008)
  consents             jsonb not null default '[]',
  guardian             jsonb,
  merged_into          uuid references patient,
  version              int not null default 1,
  origin_node_id       uuid not null,
  created_by           uuid,
  created_at           timestamptz not null,
  updated_at           timestamptz not null,
  unique (tenant_id, mrn)
);
create index patient_name_trgm on patient using gin ((lower(given_name || ' ' || coalesce(family_name, ''))) gin_trgm_ops);
create index patient_phone on patient (tenant_id, phone);
create index patient_identifiers on patient using gin (identifiers jsonb_path_ops);

-- ---------------------------------------------------------------------------
-- Orders. Item status is derived from specimens and results, not stored.
-- ---------------------------------------------------------------------------
create table lab_order (
  id                 uuid primary key,
  tenant_id          uuid not null references tenant,
  branch_id          uuid not null references branch,
  order_no           text not null,
  patient_id         uuid not null references patient,
  -- What the patient record said when ordered: name, sex, birth date, age.
  patient_snapshot   jsonb not null,
  patient_age_days   int,
  priority           text not null check (priority in ('routine','urgent','stat')),
  referring_doctor   text,
  clinical           jsonb not null default '{}',
  catalog_version_id uuid not null references catalog_version,
  currency           char(3) not null,
  status             text not null check (status in ('active','cancelled')),
  cancel_reason      text,
  version            int not null default 1,
  origin_node_id     uuid not null,
  created_by         uuid,
  created_at         timestamptz not null,
  updated_at         timestamptz not null,
  unique (tenant_id, order_no)
);
create index lab_order_patient on lab_order (patient_id);

create table order_item (
  id               uuid primary key,
  tenant_id        uuid not null references tenant,
  order_id         uuid not null references lab_order,
  test_code        text not null,
  test_name        text not null,
  department       text not null,
  profile_code     text,
  approval_mode    text not null check (approval_mode in ('technical','medical')),
  tat_minutes      int not null,
  unit_price_minor bigint not null,
  discount_minor   bigint not null default 0,
  cancelled        boolean not null default false,
  cancel_reason    text,
  added_at         timestamptz not null,
  sort             int not null
);
create index order_item_order on order_item (order_id);

-- ---------------------------------------------------------------------------
-- Specimens
-- ---------------------------------------------------------------------------
create table specimen (
  id                 uuid primary key,
  tenant_id          uuid not null references tenant,
  branch_id          uuid not null references branch,
  order_id           uuid not null references lab_order,
  accession_no       text not null,
  specimen_type      text not null,
  container          text not null,
  status             text not null,
  location           text,
  collected_at       timestamptz,
  collected_by       uuid,
  received_at        timestamptz,
  received_by        uuid,
  rejected_reason    text,
  rejected_at        timestamptz,
  parent_specimen_id uuid references specimen,
  version            int not null default 1,
  origin_node_id     uuid not null,
  created_at         timestamptz not null,
  updated_at         timestamptz not null,
  unique (tenant_id, accession_no)
);
create index specimen_order on specimen (order_id);

create table specimen_item (
  tenant_id     uuid not null references tenant,
  specimen_id   uuid not null references specimen,
  order_item_id uuid not null references order_item,
  primary key (specimen_id, order_item_id)
);

-- ---------------------------------------------------------------------------
-- Results: one row per order item and parameter, plus append-only versions.
-- ---------------------------------------------------------------------------
create table result (
  id                 uuid primary key,
  tenant_id          uuid not null references tenant,
  branch_id          uuid not null references branch,
  order_id           uuid not null references lab_order,
  order_item_id      uuid not null references order_item,
  patient_id         uuid not null references patient,
  parameter_code     text not null,
  parameter_name     text not null,
  approval_mode      text not null,
  status             text not null,
  value_numeric      numeric,
  value_text         text,
  unit               text,
  flag               text,
  critical           boolean not null default false,
  interval           jsonb,
  delta              jsonb,
  note               text,
  comment            text,
  catalog_version_id uuid not null references catalog_version,
  amended            boolean not null default false,
  current_n          int not null,
  entered_by         uuid,
  entered_at         timestamptz,
  verified_by        uuid,
  verified_at        timestamptz,
  authorized_by      uuid,
  authorized_at      timestamptz,
  signature          jsonb,
  version            int not null default 1,
  origin_node_id     uuid not null,
  created_at         timestamptz not null,
  updated_at         timestamptz not null,
  unique (order_item_id, parameter_code)
);
create index result_order on result (order_id);
create index result_history on result (patient_id, parameter_code, authorized_at);

create table result_version (
  id            uuid primary key,
  tenant_id     uuid not null references tenant,
  result_id     uuid not null references result,
  n             int not null,
  action        text not null,
  status        text not null,
  value_numeric numeric,
  value_text    text,
  unit          text,
  flag          text,
  interval      jsonb,
  reason        text,
  user_id       uuid not null,
  local_time    timestamptz not null,
  signature     jsonb,
  unique (result_id, n)
);

-- Critical results need a documented call-back (RES-009).
create table critical_result (
  id              uuid primary key,
  tenant_id       uuid not null references tenant,
  branch_id       uuid not null references branch,
  result_id       uuid not null references result,
  result_n        int not null,
  value           text not null,
  flag            text not null,
  status          text not null check (status in ('open','acknowledged')),
  notified_person text,
  notified_at     timestamptz,
  read_back       boolean,
  acknowledged_by uuid,
  version         int not null default 1,
  origin_node_id  uuid not null,
  created_at      timestamptz not null,
  updated_at      timestamptz not null
);

-- ---------------------------------------------------------------------------
-- Reports: one per order, immutable versions with the stored PDF (RPT-004).
-- ---------------------------------------------------------------------------
create table report (
  id             uuid primary key,
  tenant_id      uuid not null references tenant,
  branch_id      uuid not null references branch,
  order_id       uuid not null unique references lab_order,
  status         text not null check (status in ('preliminary','final','corrected')),
  current_n      int not null,
  version        int not null default 1,
  origin_node_id uuid not null,
  created_at     timestamptz not null,
  updated_at     timestamptz not null
);

create table report_version (
  id               uuid primary key,
  tenant_id        uuid not null references tenant,
  report_id        uuid not null references report,
  n                int not null,
  status           text not null,
  template_version text not null,
  pdf_sha256       text not null,
  -- Hash of the report's content (patient, results, signers). The PDF's QR code
  -- carries a prefix of it; it cannot be the PDF hash, as the QR is in the PDF.
  content_sha256   text not null,
  pdf_size         int not null,
  -- The PDF exactly as issued. Reprints use these bytes, never a fresh render (RPT-004).
  pdf              bytea not null,
  result_refs      jsonb not null,
  change_note      text,
  issued_by        uuid not null,
  issued_at        timestamptz not null,
  issued_offline   boolean not null,
  unique (report_id, n)
);

-- Public report authenticity check (RPT-005): from a report version id, returns
-- only its status, time, hashes and the lab's name. No patient data.
create or replace function app_verify_report(p_id uuid) returns table (
  status text, issued_at timestamptz, content_sha256 text, pdf_sha256 text, superseded boolean, lab_name text
) language sql stable security definer set search_path = public as $$
  select rv.status, rv.issued_at, rv.content_sha256, rv.pdf_sha256, rv.n < r.current_n, t.name
    from report_version rv join report r on r.id = rv.report_id join tenant t on t.id = rv.tenant_id
   where rv.id = p_id
$$;
revoke all on function app_verify_report(uuid) from public;
grant execute on function app_verify_report(uuid) to lims_app;

-- ---------------------------------------------------------------------------
-- Row-level security and grants
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['catalog_draft','catalog_version','number_sequence','patient','lab_order','order_item',
    'specimen','specimen_item','result','result_version','critical_result','report','report_version'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy tenant_isolation on %I using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant())', t);
  end loop;
end $$;

grant select, insert, update on catalog_draft, number_sequence, patient, lab_order, order_item, specimen, result,
  critical_result, report to lims_app;
grant select, insert, delete on specimen_item to lims_app;
-- History is append-only: no update or delete for the runtime role.
grant select, insert on catalog_version, result_version, report_version to lims_app;
