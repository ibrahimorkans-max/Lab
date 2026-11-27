-- M5: operations. Cash shifts and expenses (BIL-010/011/015), inventory
-- (INV-001..007), appointments and home collection (APT-001..003).
-- Everything here is owned by the Branch Node of its branch and works offline,
-- except the item master, which is tenant-wide reference data from the cloud.

-- ---------------------------------------------------------------------------
-- Cash shifts (BIL-010/011)
-- ---------------------------------------------------------------------------
create table cash_shift (
  id                  uuid primary key,
  tenant_id           uuid not null references tenant,
  branch_id           uuid not null references branch,
  shift_no            text not null,
  cashier_id          uuid not null,
  -- 'field': opened for a phlebotomist's home-collection cash.
  kind                text not null default 'desk' check (kind in ('desk', 'field')),
  currency            char(3) not null,
  opening_float_minor bigint not null check (opening_float_minor >= 0),
  opened_at           timestamptz not null,
  status              text not null default 'open' check (status in ('open', 'closed')),
  closed_at           timestamptz,
  closed_by           uuid,
  counted_minor       bigint check (counted_minor >= 0),
  -- Frozen at closing: what the drawer should have held, and how it was made up.
  expected_minor      bigint,
  breakdown           jsonb,
  note                text,
  version             int not null default 1,
  origin_node_id      uuid not null,
  created_at          timestamptz not null,
  updated_at          timestamptz not null,
  unique (tenant_id, shift_no),
  check ((status = 'open' and closed_at is null and counted_minor is null)
      or (status = 'closed' and closed_at is not null and counted_minor is not null and expected_minor is not null))
);
-- One open drawer per person per branch.
create unique index cash_shift_one_open on cash_shift (tenant_id, branch_id, cashier_id) where status = 'open';

-- BIL-011: a closed shift is corrected by adjusting entries, never edited.
create table shift_adjustment (
  id            uuid primary key,
  tenant_id     uuid not null references tenant,
  branch_id     uuid not null references branch,
  shift_id      uuid not null references cash_shift,
  amount_minor  bigint not null check (amount_minor <> 0),
  reason        text not null,
  created_by    uuid not null,
  created_at    timestamptz not null
);
create index shift_adjustment_shift on shift_adjustment (shift_id);

alter table payment add column shift_id uuid references cash_shift;
alter table refund add column shift_id uuid references cash_shift;
create index payment_shift on payment (shift_id) where shift_id is not null;
create index refund_shift on refund (shift_id) where shift_id is not null;

-- BIL-015
create table expense (
  id               uuid primary key,
  tenant_id        uuid not null references tenant,
  branch_id        uuid not null references branch,
  expense_no       text not null,
  category         text not null,
  description      text,
  amount_minor     bigint not null check (amount_minor > 0),
  currency         char(3) not null,
  payee            text not null,
  paid_from        text not null check (paid_from in ('drawer', 'bank', 'card', 'other')),
  shift_id         uuid references cash_shift,
  spent_on         date not null,
  attachment_name  text,
  attachment_type  text,
  attachment       bytea check (attachment is null or octet_length(attachment) <= 1048576),
  status           text not null default 'recorded' check (status in ('recorded', 'void')),
  void_reason      text,
  version          int not null default 1,
  origin_node_id   uuid not null,
  created_by       uuid not null,
  created_at       timestamptz not null,
  updated_at       timestamptz not null,
  unique (tenant_id, expense_no),
  check ((paid_from = 'drawer') = (shift_id is not null))
);
create index expense_branch_day on expense (branch_id, spent_on);

-- ---------------------------------------------------------------------------
-- Inventory (INV-001..007)
-- ---------------------------------------------------------------------------
-- Tenant-wide item master, edited in the cloud and copied to every node.
create table inv_item (
  id              uuid primary key,
  tenant_id       uuid not null references tenant,
  code            text not null,
  name            text not null,
  kind            text not null check (kind in ('reagent', 'consumable', 'equipment')),
  -- Stock is counted in this unit (e.g. "test", "mL", "pcs"); a pack holds pack_size of it.
  unit            text not null,
  pack_size       int not null check (pack_size > 0),
  default_min     int not null default 0 check (default_min >= 0),
  default_reorder int not null default 0 check (default_reorder >= 0),
  -- {branch_id: {"min": n, "reorder": n}} overrides per branch (INV-001).
  levels          jsonb not null default '{}',
  -- INV-004: [{"test_code": "GLUF", "qty": 1}] used each time that test is first resulted.
  consumption     jsonb not null default '[]',
  status          text not null default 'active' check (status in ('active', 'inactive')),
  version         int not null default 1,
  created_at      timestamptz not null,
  created_by      uuid,
  unique (tenant_id, code)
);

create table stock_lot (
  id             uuid primary key,
  tenant_id      uuid not null references tenant,
  branch_id      uuid not null references branch,
  item_id        uuid not null references inv_item,
  lot_no         text not null,
  expiry_date    date,
  location       text,
  received_at    timestamptz not null,
  version        int not null default 1,
  origin_node_id uuid not null,
  created_at     timestamptz not null,
  updated_at     timestamptz not null,
  unique (tenant_id, branch_id, item_id, lot_no)
);
create index stock_lot_item on stock_lot (branch_id, item_id, expiry_date);

-- INV-002: the stock of a lot is the sum of its movements; there is no stored counter.
create table stock_movement (
  id               uuid primary key,
  tenant_id        uuid not null references tenant,
  branch_id        uuid not null references branch,
  lot_id           uuid not null references stock_lot,
  item_id          uuid not null references inv_item,
  -- 1, 2, 3... per lot: the order the movements happened in on the owning node.
  seq              int not null,
  type             text not null check (type in ('receive', 'issue', 'consume', 'transfer_out', 'transfer_in', 'adjust', 'waste', 'expire')),
  qty              int not null,
  -- Snapshot of the lot's balance after this movement, used for the INV-005 flag.
  balance_after    int not null,
  negative_balance boolean not null default false,
  reason           text,
  order_item_id    uuid,
  po_id            uuid,
  transfer_no      text,
  created_by       uuid,
  at               timestamptz not null,
  check (case when type in ('receive', 'transfer_in') then qty > 0
              when type = 'adjust' then qty <> 0
              else qty < 0 end),
  check (negative_balance = (balance_after < 0)),
  unique (lot_id, seq)
);
-- INV-004: a test's reagents are consumed once, however often its result is saved.
create unique index stock_movement_consume_once on stock_movement (order_item_id, item_id) where type = 'consume';

-- INV-006: request -> purchase order -> goods receipt (full or partial).
create table purchase_order (
  id             uuid primary key,
  tenant_id      uuid not null references tenant,
  branch_id      uuid not null references branch,
  po_no          text not null,
  status         text not null default 'requested'
                 check (status in ('requested', 'ordered', 'partially_received', 'received', 'cancelled')),
  supplier       text,
  note           text,
  requested_by   uuid not null,
  requested_at   timestamptz not null,
  ordered_by     uuid,
  ordered_at     timestamptz,
  cancel_reason  text,
  version        int not null default 1,
  origin_node_id uuid not null,
  created_at     timestamptz not null,
  updated_at     timestamptz not null,
  unique (tenant_id, po_no)
);

create table purchase_order_line (
  id              uuid primary key,
  tenant_id       uuid not null references tenant,
  po_id           uuid not null references purchase_order,
  item_id         uuid not null references inv_item,
  packs           int not null check (packs > 0),
  received_packs  int not null default 0 check (received_packs >= 0),
  unit_cost_minor bigint check (unit_cost_minor >= 0),
  sort            int not null
);
create index purchase_order_line_po on purchase_order_line (po_id);

create table goods_receipt (
  id           uuid primary key,
  tenant_id    uuid not null references tenant,
  po_id        uuid not null references purchase_order,
  line_id      uuid not null references purchase_order_line,
  lot_id       uuid not null references stock_lot,
  packs        int not null check (packs > 0),
  received_by  uuid not null,
  received_at  timestamptz not null
);
create index goods_receipt_po on goods_receipt (po_id);

-- ---------------------------------------------------------------------------
-- Appointments and home collection (APT-001..003)
-- ---------------------------------------------------------------------------
create table appointment_schedule (
  id             uuid primary key,
  tenant_id      uuid not null references tenant,
  branch_id      uuid not null references branch,
  -- [{"kind": "branch"|"home", "weekdays": [1..7], "start": "08:00", "end": "13:00", "slot_minutes": 15, "capacity": 3}]
  rules          jsonb not null default '[]',
  version        int not null default 1,
  origin_node_id uuid not null,
  updated_by     uuid,
  created_at     timestamptz not null,
  updated_at     timestamptz not null,
  unique (tenant_id, branch_id)
);

create table appointment (
  id             uuid primary key,
  tenant_id      uuid not null references tenant,
  branch_id      uuid not null references branch,
  kind           text not null check (kind in ('branch', 'home')),
  patient_id     uuid not null references patient,
  starts_at      timestamptz not null,
  ends_at        timestamptz not null,
  status         text not null default 'booked'
                 check (status in ('booked', 'checked_in', 'arrived', 'completed', 'failed', 'cancelled', 'no_show')),
  tests          text[] not null default '{}',
  notes          text,
  source         text not null default 'staff' check (source in ('staff', 'portal')),
  -- Home collection (APT-002)
  address        jsonb,
  lat            numeric(9, 6),
  lng            numeric(9, 6),
  charge_minor   bigint check (charge_minor >= 0),
  assigned_to    uuid,
  order_id       uuid references lab_order,
  status_reason  text,
  created_by     uuid,
  version        int not null default 1,
  origin_node_id uuid not null,
  created_at     timestamptz not null,
  updated_at     timestamptz not null,
  check (ends_at > starts_at),
  check (kind = 'branch' or (address is not null and order_id is not null))
);
create index appointment_day on appointment (branch_id, starts_at);
create index appointment_assignee on appointment (assigned_to, starts_at) where assigned_to is not null;

-- What happened at a visit, in the order it happened in the field.
create table appointment_event (
  id               uuid primary key,
  tenant_id        uuid not null references tenant,
  appointment_id   uuid not null references appointment,
  action           text not null,
  at               timestamptz not null,
  by_user          uuid,
  data             jsonb not null default '{}',
  -- The PWA's own id for the action: an upload that is repeated is applied once.
  client_action_id uuid unique,
  outcome          text not null default 'applied' check (outcome in ('applied', 'rejected')),
  detail           text
);
create index appointment_event_appt on appointment_event (appointment_id, at);

-- ---------------------------------------------------------------------------
-- Row-level security and grants
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['cash_shift', 'shift_adjustment', 'expense', 'inv_item', 'stock_lot', 'stock_movement', 'purchase_order',
                           'purchase_order_line', 'goods_receipt', 'appointment_schedule', 'appointment', 'appointment_event'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy tenant_isolation on %I using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant())', t);
  end loop;
end $$;

grant select, insert, update on cash_shift, expense, inv_item, stock_lot, purchase_order, purchase_order_line,
  appointment_schedule, appointment to lims_app;
-- History is append-only for the runtime role.
grant select, insert on shift_adjustment, stock_movement, goods_receipt, appointment_event to lims_app;
