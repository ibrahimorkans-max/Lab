-- M3: billing (spec module 11). Money is integer minor units plus a currency code
-- (BIL-002). Payments, refunds and credit notes are append-only: an invoice is
-- corrected by a credit note and a payment by a refund, never by editing.
-- Like orders, billing records are owned by the Branch Node of their branch.

create table invoice (
  id                   uuid primary key,
  tenant_id            uuid not null references tenant,
  branch_id            uuid not null references branch,
  invoice_no           text not null,
  order_id             uuid not null unique references lab_order,
  patient_id           uuid not null references patient,
  currency             char(3) not null,
  subtotal_minor       bigint not null check (subtotal_minor >= 0),
  discount_minor       bigint not null default 0 check (discount_minor >= 0),
  tax_minor            bigint not null default 0 check (tax_minor >= 0),
  total_minor          bigint not null check (total_minor >= 0),
  discount_reason      text,
  discount_approved_by uuid,
  status               text not null default 'open' check (status in ('open', 'void')),
  issued_offline       boolean not null default false,
  version              int not null default 1,
  origin_node_id       uuid not null,
  created_by           uuid,
  created_at           timestamptz not null,
  updated_at           timestamptz not null,
  unique (tenant_id, invoice_no),
  check (total_minor = subtotal_minor - discount_minor + tax_minor)
);
create index invoice_patient on invoice (patient_id);

create table invoice_line (
  id               uuid primary key,
  tenant_id        uuid not null references tenant,
  invoice_id       uuid not null references invoice,
  order_item_id    uuid references order_item,
  description      text not null,
  qty              int not null default 1 check (qty > 0),
  unit_minor       bigint not null check (unit_minor >= 0),
  discount_minor   bigint not null default 0 check (discount_minor >= 0),
  tax_minor        bigint not null default 0 check (tax_minor >= 0),
  line_total_minor bigint not null check (line_total_minor >= 0),
  sort             int not null
);
create index invoice_line_invoice on invoice_line (invoice_id);

create table payment (
  id              uuid primary key,
  tenant_id       uuid not null references tenant,
  branch_id       uuid not null references branch,
  invoice_id      uuid not null references invoice,
  -- From the client (Idempotency-Key): a retried or re-synced payment is stored once (BIL-004).
  idempotency_key text not null,
  receipt_no      text not null,
  method          text not null check (method in ('cash', 'card', 'bank_transfer', 'wallet')),
  amount_minor    bigint not null check (amount_minor > 0),
  currency        char(3) not null,
  reference       text,
  received_by     uuid not null,
  received_at     timestamptz not null,
  issued_offline  boolean not null,
  unique (tenant_id, idempotency_key),
  unique (tenant_id, receipt_no)
);
create index payment_invoice on payment (invoice_id);
create index payment_day on payment (branch_id, received_at);

create table refund (
  id              uuid primary key,
  tenant_id       uuid not null references tenant,
  branch_id       uuid not null references branch,
  invoice_id      uuid not null references invoice,
  payment_id      uuid not null references payment,
  idempotency_key text not null,
  refund_no       text not null,
  amount_minor    bigint not null check (amount_minor > 0),
  reason          text not null,
  approved_by     uuid not null,
  refunded_at     timestamptz not null,
  issued_offline  boolean not null,
  unique (tenant_id, idempotency_key),
  unique (tenant_id, refund_no)
);

create table credit_note (
  id             uuid primary key,
  tenant_id      uuid not null references tenant,
  branch_id      uuid not null references branch,
  invoice_id     uuid not null references invoice,
  credit_no      text not null,
  order_item_id  uuid references order_item,
  amount_minor   bigint not null check (amount_minor > 0),
  reason         text not null,
  created_by     uuid not null,
  created_at     timestamptz not null,
  unique (tenant_id, credit_no)
);

-- ---------------------------------------------------------------------------
-- Audit chains of Branch Nodes reach the cloud (AUD-001). The cloud tracks how
-- far each node's chain has been received; the node tracks how far it has sent.
-- ---------------------------------------------------------------------------
alter table node add column audit_seq bigint not null default 0;
alter table node add column audit_hash bytea;
alter table node_sync_state add column audit_pushed_seq bigint not null default 0;

-- ---------------------------------------------------------------------------
-- Row-level security and grants
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['invoice', 'invoice_line', 'payment', 'refund', 'credit_note'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy tenant_isolation on %I using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant())', t);
  end loop;
end $$;

grant select, insert, update on invoice, invoice_line to lims_app;
-- Money movements are append-only for the runtime role (BIL-008/009).
grant select, insert on payment, refund, credit_note to lims_app;
