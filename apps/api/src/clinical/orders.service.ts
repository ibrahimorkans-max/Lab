import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { BillingService, DiscountInput } from '../billing/billing.service';
import { newId } from '../common/ids';
import { DbService, Tx } from '../db/db.service';
import { ChangeLogService } from '../sync/change-log.service';
import { emitOwned } from '../sync/owned';
import { ORDER, SPECIMEN } from './aggregates';
import { CatalogDoc, CatalogTest, priceOf } from './catalog';
import { CatalogService } from './catalog.service';
import { ageInDays } from './interpret';
import { formatAccession, formatOrderNo, nextNumber } from './numbers';
import { PatientsService } from './patients.service';

export interface OrderInput {
  patient_id: string;
  /** Test or profile codes. */
  items: string[];
  priority: 'routine' | 'urgent' | 'stat';
  referring_doctor?: string;
  /** Visit-level clinical facts (PAT-009): pregnant, fasting_hours, medications, notes. */
  clinical?: { pregnant?: boolean; fasting_hours?: number; medications?: string; notes?: string };
  /** Invoice discount (BIL-007); above the user's limit it needs a supervisor. */
  discount?: DiscountInput;
}

export type ItemStatus = 'registered' | 'collected' | 'in_process' | 'resulted' | 'verified' | 'authorized' | 'reported' | 'cancelled';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRow = Record<string, any>;

export type OrderItemView = AnyRow & { status: ItemStatus; due_at: string | null; results: AnyRow[] };
export type OrderView = AnyRow & { total_minor: number; items: OrderItemView[]; specimens: AnyRow[]; report: AnyRow | null };

interface PlannedItem {
  id: string;
  test: CatalogTest;
  profile: string | null;
  price: number;
}

@Injectable()
export class OrdersService {
  constructor(
    private readonly db: DbService,
    private readonly changes: ChangeLogService,
    private readonly audit: AuditService,
    private readonly catalog: CatalogService,
    private readonly patients: PatientsService,
    private readonly billing: BillingService,
  ) {}

  /**
   * Creates the order, its items with frozen prices, and one specimen per
   * container type, with accession numbers from this node's own sequence (works offline).
   */
  create(tenantId: string, userId: string, input: OrderInput, opts: { canApproveDiscount: (branchId: string) => boolean } = { canApproveDiscount: () => false }) {
    return this.db.tx(tenantId, (tx) => this.createTx(tx, tenantId, userId, input, opts));
  }

  /** The same, inside a caller's transaction (e.g. a home-collection booking, APT-002). */
  async createTx(
    tx: Tx, tenantId: string, userId: string, input: OrderInput, opts: { canApproveDiscount: (branchId: string) => boolean } = { canApproveDiscount: () => false },
  ) {
    const branchId = this.patients.nodeBranch();
    if (!input.items?.length) throw new BadRequestException({ code: 'no_tests', message: 'Choose at least one test' });
    {
      const patient = await this.patients.read(tx, input.patient_id);
      if (!patient) throw new NotFoundException({ code: 'patient_not_found', message: 'Patient not found' });
      if (patient.merged_into) throw new ConflictException({ code: 'patient_merged', message: 'This patient record was merged into another' });
      const catalog = await this.catalog.current(tenantId, tx);
      const branchCode = await this.patients.branchCode(tx, branchId);
      const now = new Date();

      const planned = planItems(catalog.doc, input.items, branchCode, now);
      const warnings = await this.recentDuplicates(tx, input.patient_id, planned.map((p) => p.test.code));

      const id = newId();
      const orderNo = formatOrderNo(branchCode, now, await nextNumber(tx, tenantId, `order:${branchCode}`));
      const snapshot = {
        mrn: patient.mrn, given_name: patient.given_name, family_name: patient.family_name, sex: patient.sex,
        birth_date: patient.birth_date, birth_date_estimated: patient.birth_date_estimated,
      };
      await tx.query(
        `insert into lab_order (id, tenant_id, branch_id, order_no, patient_id, patient_snapshot, patient_age_days, priority, referring_doctor,
           clinical, catalog_version_id, currency, status, version, origin_node_id, created_by, created_at, updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'active',1,$13,$14,$15,$15)`,
        [id, tenantId, branchId, orderNo, patient.id, JSON.stringify(snapshot), patient.birth_date ? ageInDays(patient.birth_date, now) : null,
          input.priority, input.referring_doctor?.trim() || null, JSON.stringify(input.clinical ?? {}), catalog.id, catalog.doc.currency,
          this.changes.nodeId, userId, now.toISOString()],
      );
      await this.insertItems(tx, tenantId, id, planned, now, 0);
      await emitOwned(tx, this.changes, ORDER, id, 'order.created', { baseVersion: null });
      await this.createSpecimens(tx, tenantId, branchId, branchCode, id, planned, now, null);
      // BIL-001: the invoice is issued with the order, in the same transaction.
      await this.billing.createForOrder(
        tx, { tenantId, userId, canApproveDiscount: opts.canApproveDiscount(branchId) },
        { id, branchId, branchCode, patientId: patient.id, currency: catalog.doc.currency }, billable(planned), input.discount,
      );

      await this.audit.record(tx, {
        tenantId, userId, branchId, action: 'order.create', recordType: 'lab_order', recordId: id,
        after: { order_no: orderNo, patient_id: patient.id, items: planned.map((p) => p.test.code), priority: input.priority },
      });
      return { ...(await this.view(tx, id)), warnings };
    }
  }

  /** Add-on tests (ORD-005): reuse a specimen of the same container that is still in the lab, else add a new one. */
  addTests(tenantId: string, userId: string, orderId: string, codes: string[]) {
    return this.db.tx(tenantId, async (tx) => {
      const order = await this.lockOrder(tx, orderId);
      const catalog = await this.catalog.byId(tx, order.catalog_version_id);
      const branchCode = await this.patients.branchCode(tx, order.branch_id);
      const now = new Date();
      const existing = await tx.query('select test_code, sort from order_item where order_id = $1 and not cancelled', [orderId]);
      const have = new Set(existing.rows.map((r) => r.test_code));
      const planned = planItems(catalog.doc, codes, branchCode, now).filter((p) => !have.has(p.test.code));
      if (!planned.length) throw new BadRequestException({ code: 'nothing_to_add', message: 'These tests are already on the order' });

      await this.insertItems(tx, tenantId, orderId, planned, now, existing.rows.length);
      await tx.query('update lab_order set version = version + 1, updated_at = now() where id = $1', [orderId]);
      await emitOwned(tx, this.changes, ORDER, orderId, 'order.updated', { baseVersion: order.version, transition: { action: 'add_tests' } });

      const reusable = await tx.query(
        `select id, container, version from specimen where order_id = $1 and status in ('collected', 'received', 'in_process') for update`,
        [orderId],
      );
      const fresh: PlannedItem[] = [];
      for (const p of planned) {
        const s = reusable.rows.find((r) => r.container === p.test.container);
        if (!s) {
          fresh.push(p);
          continue;
        }
        await tx.query('insert into specimen_item (tenant_id, specimen_id, order_item_id) values ($1, $2, $3)', [tenantId, s.id, p.id]);
        await tx.query('update specimen set version = version + 1, updated_at = now() where id = $1', [s.id]);
        await emitOwned(tx, this.changes, SPECIMEN, s.id, 'specimen.updated', { baseVersion: s.version, transition: { action: 'add_item' } });
        s.version++;
      }
      await this.createSpecimens(tx, tenantId, order.branch_id, branchCode, orderId, fresh, now, null);
      await this.billing.addLines(tx, tenantId, orderId, billable(planned));
      await this.audit.record(tx, { tenantId, userId, branchId: order.branch_id, action: 'order.add_tests', recordType: 'lab_order', recordId: orderId, after: { added: planned.map((p) => p.test.code) } });
      return this.view(tx, orderId);
    });
  }

  /** ORD-006: needs a reason; impossible once any of the item's results is authorized. */
  cancelItem(tenantId: string, userId: string, orderId: string, itemId: string, reason: string) {
    return this.db.tx(tenantId, (tx) => this.cancelItemTx(tx, tenantId, userId, orderId, itemId, reason));
  }

  async cancelItemTx(tx: Tx, tenantId: string, userId: string, orderId: string, itemId: string, reason: string) {
    {
      const order = await this.lockOrder(tx, orderId);
      const item = await tx.query('select cancelled from order_item where id = $1 and order_id = $2', [itemId, orderId]);
      if (!item.rows[0]) throw new NotFoundException();
      if (item.rows[0].cancelled) throw new ConflictException({ code: 'already_cancelled', message: 'This test is already cancelled' });
      const locked = await tx.query(`select 1 from result where order_item_id = $1 and status = 'authorized' limit 1`, [itemId]);
      if (locked.rowCount) throw new ConflictException({ code: 'result_authorized', message: 'A test with an authorized result cannot be cancelled' });
      await tx.query('update order_item set cancelled = true, cancel_reason = $2 where id = $1', [itemId, reason]);
      const live = await tx.query('select count(*)::int as n from order_item where order_id = $1 and not cancelled', [orderId]);
      await tx.query(
        `update lab_order set version = version + 1, updated_at = now(), status = case when $2 then 'cancelled' else status end,
                cancel_reason = case when $2 then $3 else cancel_reason end where id = $1`,
        [orderId, live.rows[0].n === 0, reason],
      );
      await emitOwned(tx, this.changes, ORDER, orderId, 'order.updated', { baseVersion: order.version, transition: { action: 'cancel_item', reason } });
      // BIL-009: the charge for a cancelled test is credited; the invoice itself is not edited.
      await this.billing.creditForCancelledItem(tx, { tenantId, userId }, orderId, itemId, reason);
      await this.audit.record(tx, { tenantId, userId, branchId: order.branch_id, action: 'order.cancel_item', recordType: 'order_item', recordId: itemId, reason });
      return this.view(tx, orderId);
    }
  }

  get(tenantId: string, id: string) {
    return this.db.tx(tenantId, (tx) => this.view(tx, id));
  }

  list(tenantId: string, filter: { patientId?: string; status?: string; limit?: number }) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select o.id, o.branch_id, o.order_no, o.patient_id, o.patient_snapshot, o.priority, o.status, o.created_at,
                (select count(*)::int from order_item i where i.order_id = o.id and not i.cancelled) as tests,
                r.status as report_status
           from lab_order o left join report r on r.order_id = o.id
          where ($1::uuid is null or o.patient_id = $1) and ($2::text is null or o.status = $2)
          order by o.created_at desc limit $3`,
        [filter.patientId ?? null, filter.status ?? null, Math.min(filter.limit ?? 50, 200)],
      );
      return rows;
    });
  }

  /** The order with items, their derived status, specimens and results. */
  async view(tx: Tx, id: string): Promise<OrderView> {
    const o = await tx.query(
      `select id, branch_id, order_no, patient_id, patient_snapshot, patient_age_days, priority, referring_doctor, clinical,
              catalog_version_id, currency, status, cancel_reason, version, created_at, updated_at
         from lab_order where id = $1`,
      [id],
    );
    if (!o.rows[0]) throw new NotFoundException();
    const order = o.rows[0] as AnyRow;
    const items = (await tx.query(
      `select id, test_code, test_name, department, profile_code, approval_mode, tat_minutes, unit_price_minor::int as unit_price_minor,
              discount_minor::int as discount_minor, cancelled, cancel_reason, added_at
         from order_item where order_id = $1 order by sort`,
      [id],
    )).rows as AnyRow[];
    const specimens = (await tx.query(
      `select s.id, s.accession_no, s.specimen_type, s.container, s.status, s.location, s.collected_at, s.received_at, s.rejected_reason,
              s.parent_specimen_id, s.version, array_agg(si.order_item_id) as item_ids
         from specimen s join specimen_item si on si.specimen_id = s.id
        where s.order_id = $1 group by s.id order by s.created_at`,
      [id],
    )).rows as AnyRow[];
    const results = (await tx.query(
      `select id, order_item_id, parameter_code, parameter_name, status, value_numeric::float8 as value_numeric, value_text, unit, flag, critical,
              interval, delta, note, comment, amended, current_n, version, entered_by, verified_by, authorized_by, authorized_at
         from result where order_id = $1 order by created_at`,
      [id],
    )).rows as AnyRow[];
    const report = (await tx.query('select id, status, current_n, version from report where order_id = $1', [id])).rows[0] ?? null;
    const catalog = await this.catalog.byId(tx, order.catalog_version_id);

    const viewItems: OrderItemView[] = items.map((i) => {
      const test = catalog.doc.tests.find((t) => t.code === i.test_code);
      const live = specimens.filter((s) => s.item_ids.includes(i.id) && s.status !== 'rejected' && s.status !== 'cancelled');
      const itemResults = results.filter((r) => r.order_item_id === i.id);
      const status = itemStatus(i.cancelled, live.map((s) => s.status), itemResults as { parameter_code: string; status: string }[], requiredParameters(test), report);
      const base = live.find((s) => s.received_at)?.received_at;
      const tat = order.priority === 'stat' ? (test?.stat_tat_minutes ?? i.tat_minutes) : i.tat_minutes;
      // The test definition from the order's own catalog version, for the result-entry screen.
      const parameters = (test?.parameters ?? []).map((p) => ({
        code: p.code, name: p.name, type: p.type, unit: p.unit ?? null, decimals: p.decimals ?? null, coded_values: p.coded_values ?? null,
        abs_low: p.abs_low ?? null, abs_high: p.abs_high ?? null, formula: p.formula ?? null,
      }));
      return {
        ...i, status, parameters, instructions: test?.instructions ?? null,
        due_at: base ? new Date(new Date(base).getTime() + tat * 60_000).toISOString() : null, results: itemResults,
      };
    });
    // Spec section 9: screens show whether a record is only saved locally or already in the cloud.
    const aggregateIds = [id, order.patient_id, ...specimens.map((s) => s.id), ...results.map((r) => r.id), ...(report ? [report.id] : [])];
    const unsynced = await tx.query(
      `select count(*)::int as n from change_event where aggregate_id = any($1) and sync_status = 'pending'`,
      [aggregateIds],
    );
    return {
      ...order,
      total_minor: viewItems.filter((i) => !i.cancelled).reduce((s, i) => s + i.unit_price_minor - i.discount_minor, 0),
      items: viewItems,
      specimens,
      report,
      unsynced_changes: unsynced.rows[0].n,
    };
  }

  async lockOrder(tx: Tx, id: string) {
    const { rows } = await tx.query('select id, branch_id, status, version, catalog_version_id from lab_order where id = $1 for update', [id]);
    if (!rows[0]) throw new NotFoundException();
    if (rows[0].status === 'cancelled') throw new ConflictException({ code: 'order_cancelled', message: 'This order is cancelled' });
    return rows[0];
  }

  private async insertItems(tx: Tx, tenantId: string, orderId: string, planned: PlannedItem[], now: Date, sortFrom: number) {
    for (const [i, p] of planned.entries()) {
      await tx.query(
        `insert into order_item (id, tenant_id, order_id, test_code, test_name, department, profile_code, approval_mode, tat_minutes,
           unit_price_minor, discount_minor, cancelled, added_at, sort)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,false,$11,$12)`,
        [p.id, tenantId, orderId, p.test.code, p.test.name, p.test.department, p.profile, p.test.approval, p.test.tat_minutes, p.price,
          now.toISOString(), sortFrom + i],
      );
    }
  }

  /** One specimen per specimen type and container (ORD-003). */
  async createSpecimens(tx: Tx, tenantId: string, branchId: string, branchCode: string, orderId: string, planned: PlannedItem[], now: Date, parentId: string | null) {
    const groups = new Map<string, PlannedItem[]>();
    for (const p of planned) {
      const key = `${p.test.specimen_type}|${p.test.container}`;
      groups.set(key, [...(groups.get(key) ?? []), p]);
    }
    const ids: string[] = [];
    for (const [key, group] of groups) {
      const [type, container] = key.split('|');
      const id = await this.insertSpecimen(tx, tenantId, branchId, branchCode, orderId, type, container, group.map((g) => g.id), now, parentId);
      ids.push(id);
    }
    return ids;
  }

  async insertSpecimen(tx: Tx, tenantId: string, branchId: string, branchCode: string, orderId: string, type: string, container: string,
    itemIds: string[], now: Date, parentId: string | null): Promise<string> {
    const id = newId();
    const accession = formatAccession(branchCode, now, await nextNumber(tx, tenantId, `acc:${branchCode}:${now.getUTCFullYear()}`));
    await tx.query(
      `insert into specimen (id, tenant_id, branch_id, order_id, accession_no, specimen_type, container, status, location, parent_specimen_id,
         version, origin_node_id, created_at, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,'to_collect','collection',$8,1,$9,$10,$10)`,
      [id, tenantId, branchId, orderId, accession, type, container, parentId, this.changes.nodeId, now.toISOString()],
    );
    for (const itemId of itemIds) {
      await tx.query('insert into specimen_item (tenant_id, specimen_id, order_item_id) values ($1, $2, $3)', [tenantId, id, itemId]);
    }
    await emitOwned(tx, this.changes, SPECIMEN, id, 'specimen.created', { baseVersion: null, transition: { action: 'create' } });
    return id;
  }

  /** ORD-002: same test for this patient in the last 24 h. A warning, not a block. */
  private async recentDuplicates(tx: Tx, patientId: string, codes: string[]) {
    const { rows } = await tx.query(
      `select distinct i.test_code, o.order_no from order_item i join lab_order o on o.id = i.order_id
        where o.patient_id = $1 and i.test_code = any($2) and not i.cancelled and o.status = 'active'
          and o.created_at > now() - interval '24 hours'`,
      [patientId, codes],
    );
    return rows.map((r) => ({ code: 'recent_duplicate_test', message: `${r.test_code} was already ordered in the last 24 hours (${r.order_no})` }));
  }
}

/**
 * Expands profiles, removes repeats and freezes prices (CAT-008). A profile's
 * price is spread over its tests in proportion to their own prices, so the items
 * always add up to the profile price.
 */
export function planItems(doc: CatalogDoc, codes: string[], branchCode: string, at: Date): PlannedItem[] {
  const out: PlannedItem[] = [];
  const seen = new Set<string>();
  const testByCode = new Map(doc.tests.map((t) => [t.code, t]));
  const usable = (t: CatalogTest | undefined, code: string) => {
    if (!t) throw new BadRequestException({ code: 'unknown_test', message: `Unknown test or profile ${code}` });
    if (t.status !== 'active') throw new ConflictException({ code: 'test_unavailable', message: `${t.name} is ${t.status}` });
    return t;
  };
  for (const raw of codes) {
    const code = raw.trim().toUpperCase();
    const profile = doc.profiles.find((p) => p.code === code);
    if (profile) {
      const tests = profile.tests.map((c) => usable(testByCode.get(c), c)).filter((t) => !seen.has(t.code));
      const total = priceOf(doc, 'profile', code, branchCode, at);
      if (total === null) throw new ConflictException({ code: 'no_price', message: `No price is set for ${profile.name}` });
      const own = tests.map((t) => priceOf(doc, 'test', t.code, branchCode, at) ?? 0);
      const ownSum = own.reduce((a, b) => a + b, 0);
      let left = total;
      tests.forEach((t, i) => {
        const share = i === tests.length - 1 ? left : ownSum ? Math.round((total * own[i]) / ownSum) : Math.floor(total / tests.length);
        left -= share;
        seen.add(t.code);
        out.push({ id: newId(), test: t, profile: code, price: share });
      });
      continue;
    }
    const test = usable(testByCode.get(code), code);
    if (seen.has(test.code)) continue;
    const price = priceOf(doc, 'test', test.code, branchCode, at);
    if (price === null) throw new ConflictException({ code: 'no_price', message: `No price is set for ${test.name}` });
    seen.add(test.code);
    out.push({ id: newId(), test, profile: null, price });
  }
  return out;
}

const billable = (planned: PlannedItem[]) =>
  planned.map((p) => ({ orderItemId: p.id, description: p.profile ? `${p.test.name} (${p.profile})` : p.test.name, unitMinor: p.price, taxBp: p.test.tax_bp ?? 0 }));

/** Measured parameters must all have a value; calculated ones may stay empty (e.g. LDL with TG > 400). */
export function requiredParameters(test: CatalogTest | undefined): string[] {
  return (test?.parameters ?? []).filter((p) => p.type !== 'calculated').map((p) => p.code);
}

const LIVE = new Set(['entered', 'verified', 'authorized']);

/** Spec section 10, order item lane: derived from what actually happened. */
export function itemStatus(
  cancelled: boolean,
  specimenStatuses: string[],
  results: { parameter_code: string; status: string }[],
  required: string[],
  report: { status: string } | null,
): ItemStatus {
  if (cancelled) return 'cancelled';
  const live = results.filter((r) => LIVE.has(r.status));
  const have = new Set(live.map((r) => r.parameter_code));
  const complete = required.length > 0 && required.every((c) => have.has(c));
  if (complete && live.every((r) => r.status === 'authorized')) return report && report.status !== 'preliminary' ? 'reported' : 'authorized';
  if (complete && live.every((r) => r.status !== 'entered')) return 'verified';
  if (complete) return 'resulted';
  if (live.length || specimenStatuses.some((s) => s === 'received' || s === 'in_process' || s === 'stored')) return 'in_process';
  if (specimenStatuses.some((s) => s === 'collected' || s === 'in_transit')) return 'collected';
  return 'registered';
}
