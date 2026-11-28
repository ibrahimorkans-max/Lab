import { BadRequestException, ConflictException, ForbiddenException, HttpException, Inject, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { BillingService, PaymentMethod } from '../billing/billing.service';
import { CatalogDoc } from '../clinical/catalog';
import { CatalogService } from '../clinical/catalog.service';
import { APP_CONFIG, AppConfig } from '../config/config';
import { NotificationsService } from '../notifications/notifications.service';
import { OrdersService } from '../clinical/orders.service';
import { SpecimensService } from '../clinical/specimens.service';
import { newId } from '../common/ids';
import { DbService, Tx } from '../db/db.service';
import { ChangeLogService } from '../sync/change-log.service';
import { emitOwned } from '../sync/owned';
import { APPOINTMENT, APPOINTMENT_SCHEDULE, appointmentTransitionError } from './aggregate';

export type AppointmentKind = 'branch' | 'home';

export interface ScheduleRule {
  kind: AppointmentKind;
  /** ISO weekdays, 1 = Monday ... 7 = Sunday. */
  weekdays: number[];
  start: string;
  end: string;
  slot_minutes: number;
  capacity: number;
}

export interface BookingInput {
  kind: AppointmentKind;
  patient_id: string;
  starts_at: string;
  tests: string[];
  notes?: string;
  home?: {
    address: { line1: string; area?: string; city: string; landmark?: string };
    lat?: number;
    lng?: number;
    charge_minor?: number;
    assigned_to?: string;
  };
}

export type FieldActionType = 'arrive' | 'collect' | 'pay' | 'complete' | 'fail';
export const FIELD_ACTIONS: FieldActionType[] = ['arrive', 'collect', 'pay', 'complete', 'fail'];

export interface FieldAction {
  /** The PWA's id for the action; the upload is idempotent on it. */
  id: string;
  appointment_id: string;
  type: FieldActionType;
  /** When it happened in the field. */
  at: string;
  data?: Record<string, unknown>;
}

export interface FieldResult {
  id: string;
  outcome: 'applied' | 'rejected';
  detail: string | null;
  /** True when this action had already been uploaded before. */
  repeated: boolean;
  receipt_no?: string;
}

const ACTIVE = ['booked', 'checked_in', 'arrived', 'completed'];
/** A device's clock may drift; an action dated further ahead than this is refused. */
const MAX_FUTURE_MS = 10 * 60_000;

/** APT-001..003 on the branch server. */
@Injectable()
export class AppointmentsService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: DbService,
    private readonly changes: ChangeLogService,
    private readonly audit: AuditService,
    private readonly orders: OrdersService,
    private readonly specimens: SpecimensService,
    private readonly billing: BillingService,
    private readonly catalog: CatalogService,
    private readonly notifications: NotificationsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** On a branch server: book the portal's requests as they arrive from the cloud. */
  onModuleInit() {
    const id = this.config.nodeIdentity;
    if (this.config.deploymentMode !== 'node' || !id || !this.config.syncIntervalMs) return;
    this.timer = setInterval(() => void this.processBookingRequests(id.tenant_id, id.branch_id)
      .catch((e) => new Logger('Appointments').error(`Portal bookings: ${(e as Error).message}`)), Math.max(this.config.syncIntervalMs, 5000));
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  // ------------------------------------------------------------------ schedule (APT-001)

  schedule(tenantId: string, branchId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query('select id, branch_id, rules, version, updated_at from appointment_schedule where branch_id = $1', [branchId]);
      return rows[0] ?? { id: null, branch_id: branchId, rules: [], version: 0 };
    });
  }

  saveSchedule(tenantId: string, branchId: string, userId: string, rules: ScheduleRule[], ifVersion: number) {
    rules.forEach(checkRule);
    return this.db.tx(tenantId, async (tx) => {
      const cur = (await tx.query('select id, version from appointment_schedule where branch_id = $1 for update', [branchId])).rows[0];
      if ((cur?.version ?? 0) !== ifVersion) throw new ConflictException({ code: 'version_conflict', message: 'The schedule was changed by someone else; reload it' });
      let id = cur?.id as string | undefined;
      if (!id) {
        id = newId();
        await tx.query(
          `insert into appointment_schedule (id, tenant_id, branch_id, rules, version, origin_node_id, updated_by, created_at, updated_at)
           values ($1,$2,$3,$4,1,$5,$6,now(),now())`,
          [id, tenantId, branchId, JSON.stringify(rules), this.changes.nodeId, userId],
        );
        await emitOwned(tx, this.changes, APPOINTMENT_SCHEDULE, id, 'appointment_schedule.created', { baseVersion: null });
      } else {
        await tx.query('update appointment_schedule set rules = $2, version = version + 1, updated_by = $3, updated_at = now() where id = $1', [id, JSON.stringify(rules), userId]);
        await emitOwned(tx, this.changes, APPOINTMENT_SCHEDULE, id, 'appointment_schedule.updated', { baseVersion: cur.version });
      }
      await this.audit.record(tx, { tenantId, userId, branchId, action: 'appointment.schedule', recordType: 'appointment_schedule', recordId: id, after: { rules } });
      return (await tx.query('select id, branch_id, rules, version, updated_at from appointment_schedule where id = $1', [id])).rows[0];
    });
  }

  /** Slots of a day with how many places are left in each. */
  availability(tenantId: string, branchId: string, date: string, kind: AppointmentKind) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new BadRequestException({ code: 'invalid_date', message: 'Use YYYY-MM-DD' });
    return this.db.tx(tenantId, async (tx) => {
      const slots = await this.slotsOf(tx, branchId, date, kind);
      const booked = await this.bookedCounts(tx, branchId, kind, slots.map((s) => s.starts_at));
      return {
        date, kind,
        slots: slots.map((s) => ({ ...s, booked: booked.get(s.starts_at) ?? 0, free: Math.max(s.capacity - (booked.get(s.starts_at) ?? 0), 0) })),
      };
    });
  }

  // ------------------------------------------------------------------ bookings (APT-001/002)

  /**
   * A home collection creates its order and invoice at booking, so the tubes can
   * be labelled before the visit and the phlebotomist can take payment offline.
   */
  book(tenantId: string, branchId: string, userId: string, b: BookingInput) {
    if (!['branch', 'home'].includes(b.kind)) throw new BadRequestException({ code: 'invalid_kind', message: 'Kind must be branch or home' });
    if (!b.tests?.length) throw new BadRequestException({ code: 'no_tests', message: 'Choose at least one test' });
    if (b.kind === 'home' && (!b.home?.address?.line1?.trim() || !b.home.address.city?.trim())) {
      throw new BadRequestException({ code: 'address_required', message: 'A home collection needs an address' });
    }
    if (b.home?.lat !== undefined && (b.home.lat < -90 || b.home.lat > 90 || b.home.lng === undefined || b.home.lng < -180 || b.home.lng > 180)) {
      throw new BadRequestException({ code: 'invalid_location', message: 'Latitude and longitude are out of range' });
    }
    const start = new Date(b.starts_at);
    if (Number.isNaN(start.getTime())) throw new BadRequestException({ code: 'invalid_time', message: 'starts_at must be a date and time' });
    return this.db.tx(tenantId, (tx) => this.bookTx(tx, tenantId, branchId, userId, b, start));
  }

  private async bookTx(
    tx: Tx, tenantId: string, branchId: string, userId: string | null, b: BookingInput, start: Date,
    opts: { source: 'staff' | 'portal'; bookingRequestId?: string } = { source: 'staff' },
  ) {
    {
      // Bookings for a branch are serialized on its schedule row, so capacity can never be oversold.
      const sched = (await tx.query('select id from appointment_schedule where branch_id = $1 for update', [branchId])).rows[0];
      if (!sched) throw new ConflictException({ code: 'no_schedule', message: 'Set up the booking schedule for this branch first' });
      const patient = (await tx.query('select id, merged_into from patient where id = $1', [b.patient_id])).rows[0];
      if (!patient) throw new NotFoundException({ code: 'patient_not_found', message: 'Patient not found' });
      if (patient.merged_into) throw new ConflictException({ code: 'patient_merged', message: 'This patient record was merged into another' });
      const date = await this.localDate(tx, branchId, start);
      const slot = (await this.slotsOf(tx, branchId, date, b.kind)).find((s) => Date.parse(s.starts_at) === start.getTime());
      if (!slot) throw new ConflictException({ code: 'not_a_slot', message: 'That time is not a bookable slot' });
      if (start.getTime() < Date.now() - 60_000) throw new ConflictException({ code: 'slot_in_past', message: 'That slot has already started' });
      const taken = (await this.bookedCounts(tx, branchId, b.kind, [slot.starts_at])).get(slot.starts_at) ?? 0;
      if (taken >= slot.capacity) throw new ConflictException({ code: 'slot_full', message: 'That slot is full' });

      const cat = await this.catalog.current(tenantId, tx);
      const known = new Set([...cat.doc.tests.map((t) => t.code), ...cat.doc.profiles.map((p) => p.code)]);
      const tests = [...new Set(b.tests.map((t) => t.trim().toUpperCase()))];
      const unknown = tests.filter((t) => !known.has(t));
      if (unknown.length) throw new BadRequestException({ code: 'unknown_test', message: `Not in the catalog: ${unknown.join(', ')}` });

      let orderId: string | null = null;
      let charge: number | null = null;
      if (b.kind === 'home') {
        if (b.home!.assigned_to) await this.checkCollector(tx, branchId, b.home!.assigned_to);
        if (!userId) throw new BadRequestException({ code: 'staff_only', message: 'Home collections are booked by staff' });
        const order = await this.orders.createTx(tx, tenantId, userId, {
          patient_id: b.patient_id, items: tests, priority: 'routine', clinical: b.notes ? { notes: `Home collection. ${b.notes}` } : { notes: 'Home collection' },
        });
        orderId = (order as unknown as { id: string }).id;
        const settings = (await tx.query('select settings from tenant limit 1')).rows[0]?.settings ?? {};
        charge = b.home!.charge_minor ?? Number(settings.home_collection_charge_minor ?? 0);
        if (!Number.isSafeInteger(charge) || charge < 0) throw new BadRequestException({ code: 'invalid_amount', message: 'The charge must be zero or more' });
        if (charge > 0) await this.billing.addCharge(tx, tenantId, orderId, 'Home collection', charge);
      }

      const id = newId();
      await tx.query(
        `insert into appointment (id, tenant_id, branch_id, kind, patient_id, starts_at, ends_at, status, tests, notes, source, address, lat, lng, charge_minor,
           assigned_to, order_id, created_by, booking_request_id, version, origin_node_id, created_at, updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,'booked',$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,1,$19,now(),now())`,
        [id, tenantId, branchId, b.kind, b.patient_id, slot.starts_at, slot.ends_at, tests, b.notes?.trim() || null, opts.source,
          b.kind === 'home' ? JSON.stringify(b.home!.address) : null, b.home?.lat ?? null, b.home?.lng ?? null, charge, b.home?.assigned_to ?? null,
          orderId, userId, opts.bookingRequestId ?? null, this.changes.nodeId],
      );
      await emitOwned(tx, this.changes, APPOINTMENT, id, 'appointment.created', { baseVersion: null, transition: { action: 'book' } });
      await this.audit.record(tx, {
        tenantId, userId, branchId, action: 'appointment.book', recordType: 'appointment', recordId: id,
        after: { kind: b.kind, starts_at: slot.starts_at, tests, order_id: orderId, assigned_to: b.home?.assigned_to ?? null, source: opts.source },
      });
      await this.requestMessages(tx, tenantId, branchId, id, b.patient_id, slot.starts_at, tests, cat.doc);
      return this.view(tx, id);
    }
  }

  /**
   * APT-004: a confirmation now, and reminders before the visit (24 h and 2 h by
   * default, `appointment_reminder_hours` in tenant settings) with the
   * preparation the booked tests need.
   */
  private async requestMessages(tx: Tx, tenantId: string, branchId: string, id: string, patientId: string, startsAt: string, tests: string[], doc: CatalogDoc) {
    const codes = new Set(tests.flatMap((c) => doc.profiles.find((p) => p.code === c)?.tests ?? [c]));
    const preparation = [...new Set(doc.tests.filter((t) => codes.has(t.code)).map((t) => t.instructions).filter(Boolean))].join(' ');
    const settings = (await tx.query('select settings from tenant limit 1')).rows[0]?.settings ?? {};
    const hours: number[] = Array.isArray(settings.appointment_reminder_hours) ? settings.appointment_reminder_hours.map(Number) : [24, 2];
    const base = { tenantId, branchId, patientId, appointmentId: id, payload: { preparation } };
    await this.notifications.request(tx, { ...base, event: 'appointment_booked' });
    for (const h of hours.filter((x) => Number.isFinite(x) && x > 0)) {
      const at = Date.parse(startsAt) - h * 3600_000;
      if (at > Date.now()) await this.notifications.request(tx, { ...base, event: 'appointment_reminder', sendAfter: new Date(at), payload: { preparation, hours_before: h } });
    }
  }

  /**
   * Visits booked in the portal reach this node as requests; here they are booked
   * against the real capacity. A request that cannot be booked becomes a
   * cancelled appointment with the reason, so the patient sees the answer.
   */
  async processBookingRequests(tenantId: string, branchId: string): Promise<number> {
    const pending = await this.db.tx(tenantId, async (tx) => (await tx.query(
      `select r.* from booking_request r where r.branch_id = $1 and not exists (select 1 from appointment a where a.booking_request_id = r.id) order by r.created_at`,
      [branchId],
    )).rows);
    for (const r of pending) {
      const b: BookingInput = { kind: 'branch', patient_id: r.patient_id, starts_at: new Date(r.starts_at).toISOString(), tests: r.tests, notes: r.notes ?? undefined };
      try {
        await this.db.tx(tenantId, (tx) => this.bookTx(tx, tenantId, branchId, null, b, new Date(b.starts_at), { source: 'portal', bookingRequestId: r.id }));
      } catch (e) {
        const reason = (e as { response?: { message?: string } }).response?.message ?? (e as Error).message;
        await this.db.tx(tenantId, async (tx) => {
          const id = newId();
          await tx.query(
            `insert into appointment (id, tenant_id, branch_id, kind, patient_id, starts_at, ends_at, status, tests, notes, source, booking_request_id,
               version, origin_node_id, created_at, updated_at)
             values ($1,$2,$3,'branch',$4,$5,$5::timestamptz + interval '15 minutes','booked',$6,$7,'portal',$8,1,$9,now(),now())`,
            [id, tenantId, branchId, r.patient_id, b.starts_at, r.tests, r.notes, r.id, this.changes.nodeId],
          );
          await emitOwned(tx, this.changes, APPOINTMENT, id, 'appointment.created', { baseVersion: null, transition: { action: 'book' } });
          const a = await this.lock(tx, id, branchId);
          await this.setStatus(tx, a, 'cancelled', `Could not be booked: ${reason}`);
          await this.appendEvent(tx, tenantId, a, 'cancel', new Date(), null, { reason }, null, 'applied', null);
        }).catch(() => undefined);
      }
    }
    return pending.length;
  }

  list(tenantId: string, branchId: string, f: { date: string; kind?: string; status?: string }) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f.date)) throw new BadRequestException({ code: 'invalid_date', message: 'Use YYYY-MM-DD' });
    return this.db.tx(tenantId, async (tx) => {
      const [from, to] = await this.dayRange(tx, branchId, f.date);
      const { rows } = await tx.query(
        `select id from appointment where branch_id = $1 and starts_at >= $2 and starts_at < $3
            and ($4::text is null or kind = $4) and ($5::text is null or status = $5) order by starts_at, created_at`,
        [branchId, from, to, f.kind ?? null, f.status ?? null],
      );
      return { date: f.date, items: await Promise.all(rows.map((r) => this.view(tx, r.id))) };
    });
  }

  get(tenantId: string, id: string) {
    return this.db.tx(tenantId, (tx) => this.view(tx, id));
  }

  assign(tenantId: string, branchId: string, userId: string, id: string, collectorId: string) {
    return this.change(tenantId, branchId, userId, id, 'assign', async (tx, a) => {
      if (a.kind !== 'home') throw new ConflictException({ code: 'not_home', message: 'Only home collections are assigned' });
      if (!['booked'].includes(a.status)) throw new ConflictException({ code: 'invalid_transition', message: `This visit is ${a.status}` });
      await this.checkCollector(tx, branchId, collectorId);
      await tx.query('update appointment set assigned_to = $2 where id = $1', [id, collectorId]);
      return { data: { assigned_to: collectorId } };
    });
  }

  /** Cancelling a home visit cancels the tests booked with it, so nothing is billed for a visit that never happened. */
  cancel(tenantId: string, branchId: string, userId: string, id: string, reason: string) {
    return this.change(tenantId, branchId, userId, id, 'cancel', async (tx, a) => {
      await this.setStatus(tx, a, 'cancelled', reason);
      if (a.order_id) {
        const { rows } = await tx.query(
          `select i.id from order_item i where i.order_id = $1 and not i.cancelled
              and not exists (select 1 from specimen_item si join specimen s on s.id = si.specimen_id where si.order_item_id = i.id and s.status not in ('to_collect', 'cancelled'))`,
          [a.order_id],
        );
        for (const r of rows) await this.orders.cancelItemTx(tx, tenantId, userId, a.order_id, r.id, `Appointment cancelled: ${reason}`);
        // The visit charge goes too, unless a tube was already collected (then the visit did happen).
        const collected = await tx.query(`select 1 from specimen where order_id = $1 and status not in ('to_collect', 'cancelled') limit 1`, [a.order_id]);
        if (!collected.rowCount) await this.billing.creditCharges(tx, { tenantId, userId }, a.order_id, `Appointment cancelled: ${reason}`);
      }
      return { data: { reason } };
    });
  }

  checkIn(tenantId: string, branchId: string, userId: string, id: string) {
    return this.change(tenantId, branchId, userId, id, 'check_in', async (tx, a) => {
      if (a.kind !== 'branch') throw new ConflictException({ code: 'not_branch', message: 'Home visits are not checked in at the desk' });
      await this.setStatus(tx, a, 'checked_in');
      return {};
    });
  }

  /** A branch visit ends when its order is created; the order is linked here. */
  complete(tenantId: string, branchId: string, userId: string, id: string, orderId?: string) {
    return this.change(tenantId, branchId, userId, id, 'complete', async (tx, a) => {
      if (orderId && !a.order_id) {
        const o = (await tx.query('select patient_id from lab_order where id = $1', [orderId])).rows[0];
        if (!o || o.patient_id !== a.patient_id) throw new BadRequestException({ code: 'order_mismatch', message: 'That order is not for this patient' });
        await tx.query('update appointment set order_id = $2 where id = $1', [id, orderId]);
      }
      await this.setStatus(tx, a, 'completed');
      return { data: orderId ? { order_id: orderId } : {} };
    });
  }

  noShow(tenantId: string, branchId: string, userId: string, id: string) {
    return this.change(tenantId, branchId, userId, id, 'no_show', async (tx, a) => {
      if (Date.parse(a.starts_at) > Date.now()) throw new ConflictException({ code: 'too_early', message: 'The appointment has not started yet' });
      await this.setStatus(tx, a, 'no_show');
      return {};
    });
  }

  /** Staff who can collect specimens in this branch: the people a home visit can go to. */
  collectors(tenantId: string, branchId: string) {
    return this.db.tx(tenantId, async (tx) => ({
      items: (await tx.query(
        `select distinct u.id, u.display_name, u.username from app_user u join user_role ur on ur.user_id = u.id join role r on r.id = ur.role_id
          where u.status = 'active' and 'specimen:collect' = any(r.permissions) and (ur.all_branches or $1 = any(ur.branch_ids))
          order by u.display_name`,
        [branchId],
      )).rows,
    }));
  }

  // ------------------------------------------------------------------ field (APT-003)

  /**
   * Everything a phlebotomist needs for a day of home visits, to keep on the phone
   * and work from without a connection.
   */
  runSheet(tenantId: string, branchId: string, userId: string, date?: string) {
    return this.db.tx(tenantId, async (tx) => {
      const day = date ?? (await this.localDate(tx, branchId, new Date()));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new BadRequestException({ code: 'invalid_date', message: 'Use YYYY-MM-DD' });
      const [from, to] = await this.dayRange(tx, branchId, day);
      const { rows } = await tx.query(
        `select id from appointment where branch_id = $1 and kind = 'home' and assigned_to = $2 and starts_at >= $3 and starts_at < $4
            and status <> 'cancelled' order by starts_at`,
        [branchId, userId, from, to],
      );
      const b = (await tx.query('select b.name, t.name as lab, t.currency from branch b join tenant t on t.id = b.tenant_id where b.id = $1', [branchId])).rows[0];
      const me = (await tx.query('select display_name from app_user where id = $1', [userId])).rows[0];
      return {
        date: day, server_time: new Date().toISOString(), lab_name: b.lab, branch_name: b.name, currency: b.currency, collector: me?.display_name,
        visits: await Promise.all(rows.map((r) => this.view(tx, r.id, true))),
      };
    });
  }

  /**
   * Applies what the phlebotomist did offline, action by action, at the times they
   * happened. Each action is its own transaction and is stored with the PWA's id,
   * so an upload that is repeated (or cut off half way) is safe to send again.
   * A refused action is kept with its reason for a supervisor; it never blocks the rest.
   */
  async fieldSync(tenantId: string, branchId: string, userId: string, can: { collect: boolean; pay: boolean }, actions: FieldAction[]): Promise<{ results: FieldResult[] }> {
    const results: FieldResult[] = [];
    for (const act of actions) {
      const prior = await this.db.tx(tenantId, async (tx) => (await tx.query(
        `select e.outcome, e.detail, e.data from appointment_event e where e.client_action_id = $1`, [act.id],
      )).rows[0]);
      if (prior) {
        results.push({ id: act.id, outcome: prior.outcome, detail: prior.detail, repeated: true, ...(prior.data?.receipt_no ? { receipt_no: prior.data.receipt_no } : {}) });
        continue;
      }
      try {
        results.push(await this.db.tx(tenantId, (tx) => this.applyField(tx, tenantId, branchId, userId, can, act)));
      } catch (e) {
        if (!(e instanceof HttpException) || e.getStatus() >= 500) throw e;
        const r = e.getResponse() as { message?: string } | string;
        const detail = typeof r === 'string' ? r : String(r.message ?? e.message);
        results.push(await this.db.tx(tenantId, (tx) => this.rejectField(tx, tenantId, branchId, userId, act, detail)));
      }
    }
    return { results };
  }

  private async applyField(tx: Tx, tenantId: string, branchId: string, userId: string, can: { collect: boolean; pay: boolean }, act: FieldAction): Promise<FieldResult> {
    if (!FIELD_ACTIONS.includes(act.type)) throw new BadRequestException({ message: `Unknown action ${act.type}` });
    const at = new Date(act.at);
    if (Number.isNaN(at.getTime())) throw new BadRequestException({ message: 'The action has no valid time' });
    if (at.getTime() > Date.now() + MAX_FUTURE_MS) throw new BadRequestException({ message: "The action is dated in the future; check the phone's clock" });
    const a = await this.lock(tx, act.appointment_id, branchId);
    if (a.assigned_to !== userId) throw new ForbiddenException({ message: 'This visit is not assigned to you' });
    const data = act.data ?? {};
    const out: Record<string, unknown> = {};
    switch (act.type) {
      case 'arrive':
        if (a.status === 'cancelled') throw new ConflictException({ message: 'The visit was cancelled at the branch' });
        if (a.status === 'booked') await this.setStatus(tx, a, 'arrived');
        break;
      case 'collect': {
        if (!can.collect) throw new ForbiddenException({ message: 'You may not collect specimens' });
        if (a.status === 'cancelled') throw new ConflictException({ message: 'The visit was cancelled at the branch. Keep the tube and tell the branch.' });
        const s = (await tx.query('select id from specimen where id = $1 and order_id = $2', [data.specimen_id, a.order_id])).rows[0];
        if (!s) throw new BadRequestException({ message: 'That tube is not part of this visit' });
        await this.specimens.collectTx(tx, tenantId, userId, s.id, String(data.barcode ?? ''), at);
        out.specimen_id = s.id;
        break;
      }
      case 'pay': {
        if (!can.pay) throw new ForbiddenException({ message: 'You may not take payments' });
        const inv = (await tx.query('select id from invoice where order_id = $1', [a.order_id])).rows[0];
        if (!inv) throw new ConflictException({ message: 'This visit has no invoice' });
        const method = String(data.method) as PaymentMethod;
        const p = await this.billing.payTx(
          tx, tenantId, userId, inv.id, { method, amount_minor: Number(data.amount_minor), reference: data.reference as string | undefined },
          `field:${act.id}`, { receivedAt: at, field: true },
        );
        Object.assign(out, { payment_id: p.id, receipt_no: p.receipt_no, amount_minor: p.amount_minor, method });
        break;
      }
      case 'complete':
        if (a.status === 'cancelled') throw new ConflictException({ message: 'The visit was cancelled at the branch' });
        await this.setStatus(tx, a, 'completed');
        break;
      case 'fail': {
        const reason = String(data.reason ?? '').trim();
        if (reason.length < 3) throw new BadRequestException({ message: 'Say why the collection did not happen' });
        if (a.status === 'cancelled') throw new ConflictException({ message: 'The visit was cancelled at the branch' });
        await this.setStatus(tx, a, 'failed', reason);
        break;
      }
    }
    await this.appendEvent(tx, tenantId, a, act.type, at, userId, { ...data, ...out }, act.id, 'applied', null);
    await this.audit.record(tx, {
      tenantId, userId, branchId, action: `field.${act.type}`, recordType: 'appointment', recordId: a.id, after: { at: at.toISOString(), ...out },
    });
    return { id: act.id, outcome: 'applied', detail: null, repeated: false, ...(out.receipt_no ? { receipt_no: String(out.receipt_no) } : {}) };
  }

  private async rejectField(tx: Tx, tenantId: string, branchId: string, userId: string, act: FieldAction, detail: string): Promise<FieldResult> {
    const a = (await tx.query('select * from appointment where id = $1 and branch_id = $2 for update', [act.appointment_id, branchId])).rows[0];
    if (a) {
      const at = Number.isNaN(Date.parse(act.at)) ? new Date() : new Date(act.at);
      await this.appendEvent(tx, tenantId, a, String(act.type), at, userId, act.data ?? {}, act.id, 'rejected', detail);
    }
    await this.audit.record(tx, {
      tenantId, userId, branchId, action: 'field.rejected', recordType: 'appointment', recordId: act.appointment_id, after: { type: act.type, at: act.at, detail },
    });
    return { id: act.id, outcome: 'rejected', detail, repeated: false };
  }

  // ---------------------------------------------------------------------------

  private async change(
    tenantId: string, branchId: string, userId: string, id: string, action: string,
    fn: (tx: Tx, a: AppointmentRow) => Promise<{ data?: Record<string, unknown> }>,
  ) {
    return this.db.tx(tenantId, async (tx) => {
      const a = await this.lock(tx, id, branchId);
      const out = await fn(tx, a);
      await this.appendEvent(tx, tenantId, a, action, new Date(), userId, out.data ?? {}, null, 'applied', null);
      await this.audit.record(tx, { tenantId, userId, branchId, action: `appointment.${action}`, recordType: 'appointment', recordId: id, after: out.data });
      return this.view(tx, id);
    });
  }

  private async setStatus(tx: Tx, a: AppointmentRow, to: string, reason?: string) {
    const err = appointmentTransitionError(a.status, to);
    if (err) throw new ConflictException({ code: 'invalid_transition', message: err });
    await tx.query('update appointment set status = $2, status_reason = coalesce($3, status_reason) where id = $1', [a.id, to, reason ?? null]);
    a.status = to;
  }

  /** Every change to an appointment appends one event and moves its version once. */
  private async appendEvent(
    tx: Tx, tenantId: string, a: AppointmentRow, action: string, at: Date, userId: string | null, data: Record<string, unknown>,
    clientActionId: string | null, outcome: 'applied' | 'rejected', detail: string | null,
  ) {
    const eid = newId();
    await tx.query(
      `insert into appointment_event (id, tenant_id, appointment_id, action, at, by_user, data, client_action_id, outcome, detail)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [eid, tenantId, a.id, action, at.toISOString(), userId, JSON.stringify(data), clientActionId, outcome, detail],
    );
    await tx.query('update appointment set version = version + 1, updated_at = now() where id = $1', [a.id]);
    await emitOwned(tx, this.changes, APPOINTMENT, a.id, 'appointment.updated', {
      baseVersion: a.version, append: { appointment_event: [{ id: eid }] }, transition: { action, outcome },
    });
    a.version += 1;
  }

  private async lock(tx: Tx, id: string, branchId: string): Promise<AppointmentRow> {
    const { rows } = await tx.query('select * from appointment where id = $1 for update', [id]);
    if (!rows[0] || rows[0].branch_id !== branchId) throw new NotFoundException({ code: 'appointment_not_found', message: 'Appointment not found' });
    return { ...rows[0], starts_at: new Date(rows[0].starts_at).toISOString() };
  }

  private async checkCollector(tx: Tx, branchId: string, userId: string) {
    const ok = await tx.query(
      `select 1 from app_user u join user_role ur on ur.user_id = u.id join role r on r.id = ur.role_id
        where u.id = $1 and u.status = 'active' and 'specimen:collect' = any(r.permissions) and (ur.all_branches or $2 = any(ur.branch_ids)) limit 1`,
      [userId, branchId],
    );
    if (!ok.rowCount) throw new BadRequestException({ code: 'not_a_collector', message: 'That person cannot collect specimens in this branch' });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async view(tx: Tx, id: string, field = false): Promise<Record<string, any>> {
    const a = (await tx.query(
      `select a.*, p.mrn, p.given_name, p.family_name, p.sex, to_char(p.birth_date, 'YYYY-MM-DD') as birth_date, p.phone,
              u.display_name as assigned_name, o.order_no
         from appointment a join patient p on p.id = a.patient_id left join app_user u on u.id = a.assigned_to left join lab_order o on o.id = a.order_id
        where a.id = $1`,
      [id],
    )).rows[0];
    if (!a) throw new NotFoundException({ code: 'appointment_not_found', message: 'Appointment not found' });
    const events = (await tx.query(
      `select e.id, e.action, e.at, e.outcome, e.detail, e.data, e.client_action_id, u.display_name as by_name
         from appointment_event e left join app_user u on u.id = e.by_user where e.appointment_id = $1 order by e.at, e.id`,
      [id],
    )).rows;
    const view: Record<string, unknown> = {
      id: a.id, branch_id: a.branch_id, kind: a.kind, status: a.status, status_reason: a.status_reason, starts_at: a.starts_at, ends_at: a.ends_at,
      tests: a.tests, notes: a.notes, source: a.source, address: a.address, lat: a.lat === null ? null : Number(a.lat), lng: a.lng === null ? null : Number(a.lng),
      charge_minor: a.charge_minor === null ? null : Number(a.charge_minor), assigned_to: a.assigned_to, assigned_name: a.assigned_name,
      order_id: a.order_id, order_no: a.order_no, version: a.version,
      patient: { id: a.patient_id, mrn: a.mrn, given_name: a.given_name, family_name: a.family_name, sex: a.sex, birth_date: a.birth_date, phone: a.phone },
      events,
    };
    if (a.order_id) {
      view.specimens = (await tx.query(
        `select s.id, s.accession_no, s.specimen_type, s.container, s.status, s.collected_at,
                (select string_agg(i.test_name, ', ' order by i.test_name) from specimen_item si join order_item i on i.id = si.order_item_id
                  where si.specimen_id = s.id and not i.cancelled) as tests
           from specimen s where s.order_id = $1 order by s.accession_no`,
        [a.order_id],
      )).rows;
      const inv = (await tx.query('select id, currency from invoice where order_id = $1', [a.order_id])).rows[0];
      if (inv) view.invoice = { id: inv.id, currency: inv.currency, ...(await this.billing.totals(tx, inv.id)), total_minor: Number((await tx.query('select total_minor from invoice where id = $1', [inv.id])).rows[0].total_minor) };
    }
    if (field) delete view.events;
    return view;
  }

  /** Slot times of a local day, as UTC instants, from the branch's rules. */
  private async slotsOf(tx: Tx, branchId: string, date: string, kind: AppointmentKind) {
    const rules: ScheduleRule[] = (await tx.query('select rules from appointment_schedule where branch_id = $1', [branchId])).rows[0]?.rules ?? [];
    const iso = new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
    const [midnight] = await this.dayRange(tx, branchId, date);
    const base = Date.parse(midnight);
    const out: { starts_at: string; ends_at: string; capacity: number }[] = [];
    for (const r of rules.filter((x) => x.kind === kind && x.weekdays.includes(iso))) {
      for (let m = minutes(r.start); m + r.slot_minutes <= minutes(r.end); m += r.slot_minutes) {
        out.push({ starts_at: new Date(base + m * 60_000).toISOString(), ends_at: new Date(base + (m + r.slot_minutes) * 60_000).toISOString(), capacity: r.capacity });
      }
    }
    return out.sort((x, y) => x.starts_at.localeCompare(y.starts_at));
  }

  private async bookedCounts(tx: Tx, branchId: string, kind: string, starts: string[]): Promise<Map<string, number>> {
    if (!starts.length) return new Map();
    const { rows } = await tx.query(
      `select starts_at, count(*)::int as n from appointment where branch_id = $1 and kind = $2 and starts_at = any($3::timestamptz[]) and status = any($4)
        group by starts_at`,
      [branchId, kind, starts, ACTIVE],
    );
    return new Map(rows.map((r) => [new Date(r.starts_at).toISOString(), r.n]));
  }

  /** The UTC instants where a local day of the branch starts and ends. */
  private async dayRange(tx: Tx, branchId: string, date: string): Promise<[string, string]> {
    const { rows } = await tx.query(
      `select ($1::date::timestamp at time zone tz) as a, (($1::date + 1)::timestamp at time zone tz) as b
         from (select coalesce(b.timezone, t.timezone) as tz from branch b join tenant t on t.id = b.tenant_id where b.id = $2) z`,
      [date, branchId],
    );
    return [new Date(rows[0].a).toISOString(), new Date(rows[0].b).toISOString()];
  }

  private async localDate(tx: Tx, branchId: string, at: Date): Promise<string> {
    const { rows } = await tx.query(
      `select to_char($1::timestamptz at time zone coalesce(b.timezone, t.timezone), 'YYYY-MM-DD') as d from branch b join tenant t on t.id = b.tenant_id where b.id = $2`,
      [at.toISOString(), branchId],
    );
    return rows[0].d;
  }
}

interface AppointmentRow {
  id: string;
  branch_id: string;
  kind: string;
  status: string;
  patient_id: string;
  order_id: string | null;
  assigned_to: string | null;
  starts_at: string;
  version: number;
}

const minutes = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

function checkRule(r: ScheduleRule) {
  const bad = (m: string) => new BadRequestException({ code: 'invalid_schedule', message: m });
  if (!['branch', 'home'].includes(r.kind)) throw bad('kind must be branch or home');
  if (!Array.isArray(r.weekdays) || !r.weekdays.length || r.weekdays.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) throw bad('weekdays are 1 (Mon) to 7 (Sun)');
  if (![r.start, r.end].every((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t ?? ''))) throw bad('start and end are HH:MM');
  if (minutes(r.end) <= minutes(r.start)) throw bad('end must be after start');
  if (!Number.isInteger(r.slot_minutes) || r.slot_minutes < 5 || r.slot_minutes > 240) throw bad('slot_minutes is 5 to 240');
  if (!Number.isInteger(r.capacity) || r.capacity < 1 || r.capacity > 100) throw bad('capacity is 1 to 100');
}
