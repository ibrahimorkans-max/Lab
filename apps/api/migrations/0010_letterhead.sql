-- RPT-008: each lab designs its own letterhead in the app; reports print on it.
-- Designed in the cloud, copied to every Branch Node (reports are rendered
-- where they are issued, offline too). A letterhead for a branch wins over the
-- lab's general one.
create table letterhead (
  id               uuid primary key,
  tenant_id        uuid not null references tenant,
  branch_id        uuid references branch,
  name             text not null,
  design           jsonb not null,
  -- The lab also prints on paper that already carries its letterhead: each
  -- report is then stored a second time with the same layout but no letterhead.
  preprinted_paper boolean not null default false,
  active           boolean not null default false,
  version          int not null default 1,
  updated_by       uuid,
  created_at       timestamptz not null,
  updated_at       timestamptz not null
);
create unique index letterhead_one_active on letterhead (tenant_id, coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid)) where active;

-- The same report without the letterhead, for pre-printed paper. Stored at issue
-- time like the main PDF: reprints never re-render (RPT-004).
alter table report_version add column pdf_plain bytea;

alter table letterhead enable row level security;
alter table letterhead force row level security;
create policy tenant_isolation on letterhead using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant());
grant select, insert, update on letterhead to lims_app;
