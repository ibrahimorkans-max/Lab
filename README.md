# LIMS

Offline-first laboratory management SaaS. The design lives in **LIMS Developer Specification v1.0**; requirement IDs such as `IAM-007` in code comments refer to it.

Built so far:

- **M0 Foundations**: tenancy, authentication, RBAC, row-level security, the audit trail, CI and the Branch Node installer.
- **M1 Sync core**: the change-event outbox, signed push and ordered pull between Branch Nodes and the cloud, exactly-once ingest, conflict detection and resolution, reference-data replication for offline login, and the Sync Center API.
- **M2 Clinical core (API)**: versioned test catalog and interpretation engine, patients, orders, specimens and barcodes, result entry, verification and pathologist authorization, critical values, amendments, and PDF reports. All of it works offline on a Branch Node and syncs to the cloud.
- **M2 Web screens**: sign-in, patients, new order, collection and reception by barcode scan, worklist, result entry, pathologist sign-off, critical values, order and report view, and Sync Center. The API serves the app, so every branch server ships the UI on its LAN.
- **M3 Billing and hardening**:
  - Every order issues an invoice with frozen prices.
  - Discounts above the lab's limit need a supervisor's password at the desk.
  - Payments are idempotent, with gapless receipt numbers and receipts marked "Issued offline" when the branch was offline.
  - Refunds need a password re-entry, and a cancelled test is credited by a credit note instead of editing the invoice.
  - Outstanding balances by age, and a daily report that is marked provisional until the branch syncs.
  - Branch audit chains reach the cloud and are checked link by link.
  - On a full disk the branch server refuses new writes instead of failing halfway.
  - The database pool survives PostgreSQL restarts.

> **Clinical note.** New labs start with a starter catalog (`apps/api/src/clinical/seed-catalog.ts`) whose reference intervals and critical limits are common textbook adult values. They are not validated for any lab. Each lab must verify or replace them for its own analyzers, methods and population before clinical use.

## Layout

| Path | What |
| --- | --- |
| `apps/api` | NestJS API. The same build runs in the cloud and on each Branch Node (`DEPLOYMENT_MODE=cloud\|node`). |
| `apps/api/migrations` | Ordered SQL migrations, applied by `src/db/migrator.ts`. Never edit one that has been applied anywhere that matters. |
| `apps/agent` | Device Agent (Go): runs on a lab PC next to the analyzers and label printers, and talks only to its Branch Node, over mutual TLS. |
| `apps/web` | Next.js web app, exported as static files that the API serves. Routes use query strings (`/orders/view/?id=…`). |
| `apps/api/test` | Integration tests against a real PostgreSQL 16 (embedded locally, a service container in CI). |
| `deploy/branch-node` | Docker Compose stack and one-command installers for a branch server. |
| `scripts/dev-db.mjs` | Local PostgreSQL for development, no Docker needed. |
| `scripts/dev-seed.mjs` | Demo lab with one user per role and a registered branch server. |

## Run it locally

Needs Node 22 or later.

```bash
npm install
cp .env.example .env          # already done if .env exists
npm run db:dev                # terminal 1: PostgreSQL on port 54329, data in .data/pg
npm run migrate               # terminal 2
npm run build                 # API and web app
npm start -w apps/api         # cloud on http://localhost:3000 (UI and /api/v1)
```

Then, in a third terminal, create the demo lab. It has one user per role and registers a branch server; the script prints the logins:

```bash
npm run db:seed
```

Demo logins (lab code `demo`):

| Username | Password | Role |
|---|---|---|
| `owner` | `demo-owner-pass` | Lab owner (all permissions) |
| `reception` | `demo-staff-pass` | Receptionist |
| `phleb` | `demo-staff-pass` | Phlebotomist (also the field app at `/field/`) |
| `tech`, `tech2` | `demo-staff-pass` | Laboratory technicians (one enters, the other verifies) |
| `path` | `demo-staff-pass` | Pathologist (signs reports) |
| `cashier` | `demo-staff-pass` | Cashier / accountant |
| `stores` | `demo-staff-pass` | Inventory manager |

The patient portal is at http://localhost:3000/portal/?lab=demo: sign in with a registered patient's phone number. In development the one-time code is printed in the cloud's log when it runs with `NOTIFY_LOG_BODIES=1`.

Create and migrate the branch server's own database (`lims_node`; see "Run a cloud and a node locally" below), then start the branch server:

```bash
DEPLOYMENT_MODE=node PORT=3100 DATABASE_URL=postgres://lims_app:lims_app_dev@localhost:54329/lims_node npm start -w apps/api
```

Open http://localhost:3100 and sign in with lab code `demo`. Clinical work happens on the branch server; the cloud at :3000 shows the same records read-only once they sync.

To work on the UI with hot reload, run the web dev server against an API. The API must allow its origin:

```bash
CORS_ORIGINS=http://localhost:3001 npm start -w apps/api
```

```bash
NEXT_PUBLIC_API_BASE=http://localhost:3000 npm run dev:web
```

## Tests

```bash
npm test
```

Starts a throwaway PostgreSQL, applies the migrations and runs every suite. Set `TEST_OWNER_DATABASE_URL` to use an existing server instead (CI does). The M0 exit gate is `test/rls.spec.ts` + `test/tenant-isolation.spec.ts`.

## How tenant isolation works

1. Every tenant-owned table has `tenant_id` and a forced RLS policy `tenant_id = app_current_tenant()`.
2. The API connects as `lims_app`, which is neither superuser nor `BYPASSRLS`, and has no `UPDATE`/`DELETE` on `audit_event`.
3. All data access goes through `DbService.tx(tenantId, fn)`, which sets `app.tenant_id` for that transaction only. With no tenant set, every table reads as empty.
4. The tenant id comes only from the verified access token, never from the request.

## API

All under `/api/v1`. Errors are RFC 9457 `application/problem+json` with a stable `code`.

| Endpoint | Permission |
| --- | --- |
| `GET /health` | public |
| `POST /tenants/signup` | public |
| `POST /auth/login`, `/auth/refresh` | public |
| `POST /auth/logout`, `/auth/reauth`, `/auth/mfa/enroll`, `/auth/mfa/activate`; `GET /auth/me` | any signed-in user |
| `GET /tenant` | `tenant:read` |
| `GET /branches`, `GET /branches/:branchId` | `branch:read` (branch-scoped) |
| `POST /branches`, `PATCH /branches/:branchId` (`If-Match`) | `branch:manage` |
| `GET /users`, `GET /users/:id`, `GET /roles` | `user:read` |
| `POST /users` | `user:manage` |
| `POST /users/:id/disable` | `user:manage` + re-auth |
| `POST /users/:id/roles`, `DELETE /users/:id/roles/:roleId` | `role:manage` + re-auth |
| `POST /roles` | `role:manage` |
| `PATCH /roles/:id` (`If-Match`) | `role:manage` + re-auth |
| `GET /audit`, `GET /audit/verify` | `audit:read` |

| `GET /sync/status`, `GET /sync/events`, `GET /sync/conflicts` | `sync:read` |
| `POST /sync/run` (node: sync now) | `sync:read` |
| `POST /sync/events/:id/retry` (node: resend a rejected event) | `sync:resolve` |
| `POST /sync/conflicts/:id/resolve` (cloud) | `sync:resolve` + re-auth |
| `GET /sync/nodes` (cloud) | `sync:read` |
| `POST /sync/nodes` (enrol, returns a one-time token), `POST /sync/nodes/:id/revoke` (cloud) | `device:manage` + re-auth |
| `GET /sync/probes` / `POST /sync/probes`, `PATCH /sync/probes/:id` (`If-Match`) | `sync:read` / `sync:resolve` |

### Clinical endpoints (M2)

Writes happen on the Branch Node that owns the branch (spec 11.1); in the cloud they answer `409 node_only`. Reads work in both modes.

| Endpoint | Permission |
| --- | --- |
| `GET /catalog`; `GET`/`PUT /catalog/draft`, `POST /catalog/publish` (cloud, publish needs re-auth) | `catalog:read` / `catalog:manage` |
| `GET /patients?q=`, `GET /patients/:id`; `POST /patients`, `PATCH /patients/:id` (`If-Match`, reason for name/sex/DOB) | `patient:read` / `patient:create` / `patient:update` |
| `POST /orders`, `GET /orders`, `GET /orders/:id`, `POST /orders/:id/tests` (add-on), `POST /orders/:id/items/:itemId/cancel` | `order:*` |
| `POST /specimens/:id/collect` (scan), `POST /specimens/receive` (scan), `POST /specimens/:id/reject`, `GET /specimens/by-accession/:no` | `specimen:*` |
| `GET /worklist`, `POST /order-items/:id/results`, `POST /order-items/:id/verify`, `POST /order-items/:id/reject` | `result:read` / `result:enter` / `result:verify` |
| `GET /results/queue`, `POST /results/authorize` (re-auth), `POST /order-items/:id/amend` (re-auth) | `result:authorize` / `result:amend` |
| `GET /criticals`, `POST /criticals/:id/acknowledge` | `result:read` / `result:critical_ack` |
| `POST /orders/:id/report`, `GET /orders/:id/report`, `GET /reports/versions/:id/pdf` | `report:issue` / `report:read` |
| `GET /reports/verify/:id?h=` (behind the QR code; no patient data) | public |
| `PATCH /tenant/settings` (`offline_authorization`, `single_person_departments`, `discount_limit_pct`) | `tenant:manage` + re-auth |
| `GET /orders/:id/invoice`, `GET /payments/:id/receipt`, `GET /billing/outstanding`, `GET /billing/daily?date=` | `billing:read` |
| `POST /invoices/:id/payments` (requires `Idempotency-Key`) | `billing:collect` |
| `POST /payments/:id/refunds` (requires `Idempotency-Key`) | `billing:refund` + re-auth |

PDF reports need Chromium, Chrome or Edge on the machine. It's found automatically, or set `CHROMIUM_PATH`. The Docker image includes Chromium.

Send `X-Branch-Id` to check a permission against a specific branch. On a Branch Node, cloud-only actions (signup, user and role admin, branches, MFA setup, conflict resolution) answer `409 online_only`.

The node-to-cloud protocol lives outside `/api/v1` and authenticates with the node credential (`Authorization: Node <tenant>.<node>.<secret>`): `GET /sync/v1/health`, `POST /sync/v1/register`, `POST /sync/v1/push`, `GET /sync/v1/pull?cursor=`.

## How sync works

Spec section 11 has the full design. In short:

1. Every write on a node commits its domain rows and one `change_event` (the outbox) in the same transaction. Nothing counts as saved until that commit.
2. The sync worker signs pending events with the node's Ed25519 key and pushes them in `node_seq` order. It marks them done only when the cloud answers. A lost answer means the event is sent again, and the cloud reports it as `duplicate`.
3. The cloud checks the tenant, node, branch and signature, then applies each event in its own transaction, keyed by `event_id`. If the event's `base_version` is not the record's current version, it becomes a `sync_conflict` and never overwrites anything.
4. Accepted events get a per-tenant feed position in commit order. Nodes pull the feed and apply each page in one transaction together with the cursor.
5. Reference data (tenant, branches, roles, users, grants) is owned by the cloud and flows down the same feed, so users can log in on a node while it is offline.
6. A person resolves conflicts in the cloud. The decision goes out as a `*.resolved` snapshot that every node applies over its local copy.

`sync_probe` is a small aggregate that exercises all of this. Later milestones register their aggregates in `src/sync/registry.ts`.

### Run a cloud and a node locally

Start the database in its own terminal:

```bash
npm run db:dev
```

Then migrate and start the cloud on port 3000:

```bash
npm run migrate && npm run dev
```

Create a second database named `lims_node`, migrate it with `MIGRATION_DATABASE_URL=postgres://postgres:postgres@localhost:54329/lims_node npm run migrate`, and enrol a node in the cloud (`POST /api/v1/sync/nodes`). Then register the node:

```bash
npm run node:register -w apps/api -- --cloud http://localhost:3000 --token <enrollment token>
```

Start the node on port 3100:

```bash
DEPLOYMENT_MODE=node PORT=3100 DATABASE_URL=postgres://lims_app:lims_app_dev@localhost:54329/lims_node npm run dev
```

## Branch Node install

First enrol the node in the cloud (`POST /api/v1/sync/nodes`). The enrolment token it returns is valid for 24 hours and works once. Then, from a checkout of this repository on the branch server, on Ubuntu:

```bash
sudo ./deploy/branch-node/install.sh --cloud https://<cloud> --token <enrollment token>
```

On Windows, in an elevated PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\branch-node\install.ps1 -Cloud https://<cloud> -Token <enrollment token>
```

The installer does the following:

1. Writes `deploy/branch-node/.env` with fresh secrets.
2. Builds the image and migrates the database.
3. Registers the node with the cloud. This happens on the first run only, and the identity is kept in the `nodedata` volume.
4. Starts PostgreSQL 16 and the API on port 8080.

Running it again later upgrades the node in place, and needs no token.

## Analyzers and label printers (M4)

The **Device Agent** (`apps/agent`) is a single Go program (`lims-agent`) that runs on a PC on the lab network, as a Windows service or a systemd unit. It speaks ASTM E1381/E1394 and HL7 v2 (MLLP) to analyzers over TCP (as server or client), a serial port, or a watched folder. Every message is written to its SQLite buffer (synchronous writes) before the analyzer gets its ACK, so nothing is lost when the branch server is down or the PC restarts. It sends the buffer to the Branch Node in order and retries until it gets an answer.

The agent talks to the branch server only over **mutual TLS** on the agent port (8443, `AGENT_TLS_PORT`). Each branch server is a small certificate authority for its own agents. An agent creates its own key, which never leaves its computer, and enrols once with a one-time code to get a certificate. The code ends with the branch server's CA fingerprint, and the agent refuses to send anything to a server that does not match it. Revoking an agent, or giving it a new code, ends its certificate at once.

1. Build the agent (needs Go 1.23+). `npm run build -w apps/agent` builds for this machine; `npm run build:all -w apps/agent` builds `dist/lims-agent-windows-amd64.exe` and the Linux binaries.
2. In the web app, open **Instruments**, choose **Add agent**, and copy the command it shows. It works once, for 24 hours. On the agent's PC:

```powershell
lims-agent enroll -node https://<branch server>:8443 -data C:\ProgramData\LIMS\agent -code <code>
```

3. Add each analyzer with a code and a model preset, then map the analyzer's test codes to catalog parameters (**Test codes…**). A factor converts units where they differ.
4. Copy `apps/agent/agent.example.json` to `agent.json`, set `node.url`, `data_dir` and the analyzers' connections (the `code` must match). Then install the service from an administrator prompt; on Linux use `apps/agent/deploy/lims-agent.service`.

```powershell
lims-agent install -config C:\ProgramData\LIMS\agent\agent.json
```

`status_addr` (loopback only) serves the agent's status as JSON at `/status`: analyzers connected, messages waiting and the last error.

What happens to a result:

- It is stored as **entered**, with `source = analyzer`. It is never verified or authorized automatically.
- A result that is already verified is not overwritten. The message waits for a person instead.
- A message that cannot be imported (unknown barcode, unmapped code, specimen not received) is **quarantined**. It appears under *Waiting for a person*. Fix the cause and choose **Process again**, or **Discard** it with a reason.
- A resend of the same message within 7 days is recorded as a duplicate and imported once.
- Host queries (bidirectional analyzers asking for a barcode's tests) are answered with the mapped test codes.

Label printers are listed in the agent configuration (ZPL over TCP 9100, or a device path). **Print labels** on an order sends ZPL to the branch's first label printer, through the agent. With no printer, it falls back to the browser print dialog.

> **The analyzer presets are starting points, not validated drivers.** Sysmex XN, Mindray BC-5000, Roche cobas c111, Beckman AU480 and Snibe Maglumi pass the simulator conformance tests in `apps/api/test/instruments.spec.ts`. The field positions come from the general ASTM/HL7 layout and must be checked against real messages from each instrument during installation, before results are used for patients.

## Operations (M5)

**Cash drawer** (`/cash/`, BIL-010/011/015). A cashier opens a shift with the float in the drawer before taking cash; cash payments and cash refunds go into the open shift of the person handling them (the API refuses cash with `shift_required` otherwise). Closing records the counted amount and freezes the expected amount (float + cash in − cash refunded − expenses paid from the drawer) with a per-method breakdown. A closed shift is locked: corrections are adjustments, which need `billing:adjust_shift` and a fresh password. Expenses are recorded with a category, payee and an optional receipt (PDF or image, up to 1 MB); expenses paid from the drawer count against the shift.

**Inventory** (`/inventory/`, INV-001..007). The item master (unit, pack size, minimum and reorder levels, and which tests use the item) is kept in the cloud and copied to every branch server. Each branch holds stock in lots; a lot's stock is the sum of its append-only movements, never a stored counter. When a test's result is first entered, the reagents mapped to it are consumed once from the lot that expires first. A movement may take a lot below zero (for example offline); it is accepted and flagged for a stock count. Purchases go request → order → receipt (full or partial) against the order. Alerts show low stock, lots expiring within 30 days (`inventory_expiry_alert_days` in tenant settings), expired stock and lots below zero.

**Appointments** (`/appointments/`, APT-001/002). Set the opening hours and places per slot for branch visits and home collections. Booking a home collection creates its order and invoice right away (with the home-collection charge, `home_collection_charge_minor` in tenant settings by default), so tubes can be labelled before the visit. Cancelling a visit cancels and credits its tests and charge.

**Phlebotomist app** (`/field/`, APT-003). On a phone, sign in at the branch and download the day's visits. After that the app works without a connection: arrive, scan each tube (a tube that does not belong to the patient is refused on the phone), take payment, finish or record why the sample could not be collected. Everything is stored on the phone (IndexedDB) and uploaded when there is a connection, with the times it happened. The upload is idempotent: sending it again, or after it was cut off half way, changes nothing. Field cash goes into a field shift for the phlebotomist, who hands it in and closes the shift at the branch. Anything the branch could not accept (for example a visit cancelled meanwhile) is shown on the phone and on the appointment.

> The app opens offline only from a secure origin: serve the branch server over HTTPS on the LAN (or use `localhost`) so the browser allows its service worker. Over plain HTTP it still keeps the day's work on the phone, but the page itself must stay open.

## Patient messages and portal (M6)

**How a message is sent** (NTF-002/003). When something happens on a branch server (a final or corrected report is issued, an appointment is booked, a critical value is found), a *notification request* is written in the same transaction and syncs to the cloud with everything else. Only the cloud sends. Before sending, it checks the event against its own copy of the data: a report must be in the cloud and final, and no authorization behind it may be under review (AUT-007); a reminder is dropped if the appointment was cancelled. Each (request, channel, recipient) has a unique key, so a message is sent at most once — even when events are pushed twice or several workers run. A delivery that was interrupted while the gateway was being called is marked failed and never retried automatically, because it may already have gone out.

**Channels and gateway.** SMS and email by default; add WhatsApp with `notify_channels` in tenant settings (`["sms","whatsapp","email"]`). With `NOTIFY_PROVIDER=log` (the default) nothing leaves the machine. With `NOTIFY_PROVIDER=http` each message is POSTed as JSON (`channel`, `to`, `subject`, `body`, `reference`, plus an `Idempotency-Key` header) to `NOTIFY_HTTP_URL`, which answers with `{ "id": "..." }`. Failed sends are retried 5 times (after 1, 2, 4, 8 and 16 minutes); a 4xx answer is final. Delivery receipts go to `POST /api/v1/notifications/receipts/http` with `Authorization: Bearer $NOTIFY_CALLBACK_TOKEN` and `{ "message_id", "status": "delivered" | "undelivered" }`.

**Templates** (NTF-001) are per lab, message, channel and language (English and Urdu built in) and are edited under **Messages → Templates** in the cloud. Only the message's own variables are allowed. Appointment reminders go out 24 and 2 hours before (`appointment_reminder_hours` in tenant settings) with the booked tests' preparation instructions. Critical values email the staff who can acknowledge them in that branch (and `critical_alert_phones` by SMS); patient opt-outs never apply to them.

**Patient portal** (`/portal/?lab=<lab address>`, POR-001..003). A patient enters the mobile number or email on their record and gets a 6-digit code (valid 10 minutes; 3 codes per 15 minutes; 5 wrong tries end a code, 10 per hour lock the number for an hour). The answer is the same whether or not the number belongs to a patient. A session sees only the patients whose record carries that number or email; a family sharing one number sees each other's records. Patients see test status in plain words, download reports through a link with a random 128-bit token that expires (30 minutes from the portal, 7 days from a message), see bills and payments, choose which channels the lab may use and their language, and request a visit. A requested visit is copied to the branch server, which books it against the real capacity and answers; if the time was taken meanwhile, the patient sees it cancelled with the reason. Codes, sessions and links are stored only as hashes. Portal sessions and staff sessions are separate: neither token works on the other side.

> Use a UTF-8 database (`initdb --encoding=UTF8`). Patient names and Urdu templates cannot be stored in a database created with a Windows code page. `npm run db:dev` creates new local clusters as UTF-8.

## Administration

In the cloud, **Administration** holds:
- **Users**: create, edit, roles per branch with optional end dates, disable and enable, and a new password set by an administrator (it signs the user out everywhere).
- **Roles**: you can give only permissions you hold.
- **Branches**: includes **Enrol server**, which gives the one-time token for the branch server installer.
- **Test catalog**: edit a draft (tests, parameters, reference intervals, panels, prices, categories, or the whole JSON), save it, and publish it as a new version. Existing orders keep the version they were made with. Each test has a category (Haematology, Clinical Chemistry, ...) and an optional subcategory (Liver function, Thyroid, ...).
- **Report letterhead**: design the lab's own letterhead (see below).
- **Lab settings**: offline authorization, discount limit, home-collection charge, reminder hours, message channels and language, critical-value phones, expiry warning.
- **Audit log**: filter by area or record, and check that the hash chain is intact.

On a branch server these pages are read-only; changes arrive with the next sync. In the cloud, the daily billing report has a branch picker.

### Catalog from a spreadsheet (CAT-009)

**Test catalog → Import from Excel / CSV** loads a whole catalog in one go:

1. Download the **starter catalog** (87 common tests in 6 categories and 26 subcategories, 8 panels, prices), or export the current catalog to Excel or CSV.
2. Edit it. One row per reference interval; rows with the same `test_code` belong to one test. `category` is the main group, `subcategory` the group inside it. The *Panels* sheet lists panels with their test codes. Every column header has a note, and the *How to fill* sheet explains the rest.
3. **Check the file**: every problem is listed with its sheet and row, and nothing is saved until the file is clean.
4. **Import into draft** (or **Import and publish**). *Add and update* keeps tests that are not in the file; *Replace* makes the file the whole catalog.

A CSV has a `kind` column (`test` or `panel`) and may use commas or semicolons. API: `POST /api/v1/catalog/import` (`dry_run` defaults to true) and `GET /api/v1/catalog/export?source=draft|current|starter&format=xlsx|csv`.

### Report letterhead (RPT-008)

**Administration → Report letterhead** is a drag-and-drop designer for the top and bottom of every report page:

- Start from a template (blank, classic, banner, logo on the left), then add text, images (logo, signature, stamp), lines and boxes. Drag to move, drag the corner to resize, arrow keys to nudge, Ctrl+Z to undo.
- Lab details are fields such as `{{lab_name}}`, `{{branch_name}}`, `{{address}}`, `{{phone}}`, `{{email}}`, `{{page}}` and `{{pages}}`, so one design serves every branch.
- Set the header and footer heights, the side margins and an optional watermark. **Preview PDF** renders a sample report.
- One letterhead for the whole lab, and optionally one per branch, which takes precedence. **Use for reports** makes it active. It reaches branch servers with the next sync, and reports issued before the change keep the letterhead they were printed with.
- **Pre-printed paper**: the lab also gets a copy with the same layout but no letterhead drawn, for paper that already has it printed. It is under **Print on letterhead paper** on the order's report.

## Degraded mode (SYN-041/042)

If a workstation cannot reach its branch server, the web app keeps working for **patient registration**, **specimen collection** and **result entry**. A red bar says so. Captures are kept on that computer (IndexedDB) with a red *Not saved to server* badge, and are sent in order as soon as the server answers.

- A replayed registration cannot create the patient twice: the workstation chooses its id.
- A replayed collection keeps the time the tube was drawn.
- Result entry is replayed as entered; critical-value checks run when it reaches the server.
- Anything the server refuses, such as a possible duplicate patient, waits under **Sync Center → On this computer** with *Register anyway*, *Send again* or *Discard*.

To work in Degraded mode, a workstation keeps a copy of the catalog, the worklist with its orders, and the tubes waiting to be drawn, refreshed every two minutes while online. The app asks the browser to keep its storage, warns at 80 % of the quota and blocks new captures at 95 %. Orders, payments and reports still need the branch server.

> Like the field app, the app can open while the server is down only from a secure origin: serve the branch server over HTTPS on the LAN. Over plain HTTP, a page that is already open keeps working.
