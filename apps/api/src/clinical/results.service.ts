import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { canonicalJson } from '../audit/canonical-json';
import { newId } from '../common/ids';
import { DbService, Tx } from '../db/db.service';
import { ChangeLogService } from '../sync/change-log.service';
import { emitOwned, Row } from '../sync/owned';
import { SyncWorkerService } from '../sync/sync-worker.service';
import { CRITICAL, RESULT } from './aggregates';
import { CatalogTest } from './catalog';
import { CatalogService } from './catalog.service';
import { ageInDays, interpretTest, ParameterResult, PatientFacts, PreviousValue, ResultValueError } from './interpret';
import { requiredParameters } from './orders.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ResultAction, ResultStatus } from './states';
import { SpecimensService } from './specimens.service';

type Values = Record<string, string | number | null>;

interface ItemContext {
  item: Row & { id: string; test_code: string; department: string; approval_mode: 'technical' | 'medical'; order_id: string };
  order: Row & { id: string; branch_id: string; patient_id: string; priority: string; catalog_version_id: string };
  test: CatalogTest;
  facts: PatientFacts;
  specimenId: string | null;
  results: Map<string, ResultRow>;
}

interface ResultRow {
  id: string;
  parameter_code: string;
  status: ResultStatus;
  value_numeric: string | null;
  value_text: string | null;
  flag: string | null;
  current_n: number;
  version: number;
  entered_by: string | null;
  approval_mode: 'technical' | 'medical';
}

@Injectable()
export class ResultsService {
  constructor(
    private readonly db: DbService,
    private readonly changes: ChangeLogService,
    private readonly audit: AuditService,
    private readonly catalog: CatalogService,
    private readonly specimens: SpecimensService,
    private readonly sync: SyncWorkerService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * Called in the same transaction each time results of a test are entered or
   * imported, e.g. inventory consumes the test's reagents (INV-004). Listeners
   * must be idempotent: a test's results can be saved many times.
   */
  readonly onEntered: ((tx: Tx, e: { tenantId: string; branchId: string; orderItemId: string; testCode: string; userId: string | null }) => Promise<void>)[] = [];

  /** Department worklist (ORD-010): received specimens whose tests are not yet authorized. */
  worklist(tenantId: string, filter: { department?: string; status?: string }) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select i.id as order_item_id, i.test_code, i.test_name, i.department, i.tat_minutes, o.id as order_id, o.order_no, o.priority,
                o.patient_snapshot, s.accession_no, s.status as specimen_status, s.received_at,
                s.received_at + make_interval(mins => i.tat_minutes) as due_at,
                coalesce(json_agg(json_build_object('code', r.parameter_code, 'status', r.status, 'flag', r.flag, 'critical', r.critical))
                         filter (where r.id is not null), '[]') as results
           from order_item i
           join lab_order o on o.id = i.order_id and o.status = 'active'
           join specimen_item si on si.order_item_id = i.id
           join specimen s on s.id = si.specimen_id and s.status in ('received', 'in_process')
           left join result r on r.order_item_id = i.id and r.status <> 'cancelled'
          where not i.cancelled and ($1::text is null or i.department = $1)
          group by i.id, o.id, s.id
         having count(r.id) = 0 or bool_or(r.status <> 'authorized')
          order by case o.priority when 'stat' then 0 when 'urgent' then 1 else 2 end, s.received_at`,
        [filter.department ?? null],
      );
      const now = Date.now();
      return rows
        .map((r) => ({ ...r, overdue: r.due_at ? new Date(r.due_at).getTime() < now : false }))
        .filter((r) => !filter.status || r.results.some((x: { status: string }) => x.status === filter.status) || (filter.status === 'pending' && !r.results.length));
    });
  }

  /** Pathologist queue (AUT-001): complete, verified tests; critical and delta-flagged first. */
  authorizationQueue(tenantId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select o.id as order_id, o.order_no, o.priority, o.patient_snapshot, i.id as order_item_id, i.test_code, i.test_name,
                bool_or(r.critical) as critical, bool_or((r.delta->>'exceeded')::boolean) as delta_exceeded,
                min(r.verified_at) as verified_at
           from result r join order_item i on i.id = r.order_item_id join lab_order o on o.id = r.order_id
          where r.status = 'verified' and o.status = 'active' and not i.cancelled
          group by o.id, i.id
          order by bool_or(r.critical) desc, case o.priority when 'stat' then 0 when 'urgent' then 1 else 2 end,
                   bool_or((r.delta->>'exceeded')::boolean) desc nulls last, min(r.verified_at)`,
      );
      return rows;
    });
  }

  /**
   * Result entry (RES-001..006). Values are checked against impossible ranges,
   * calculated parameters are recomputed, intervals and flags come from the order's
   * catalog version, and every save is a new result version. Critical values open a
   * call-back case (RES-009).
   */
  enter(tenantId: string, userId: string, orderItemId: string, values: Values, comments: Record<string, string> = {}) {
    return this.db.tx(tenantId, (tx) => this.enterTx(tx, tenantId, userId, orderItemId, values, comments));
  }

  /**
   * The same entry inside a caller's transaction. Analyzer imports use it so a
   * message's results are imported all together or not at all; their versions
   * record the analyzer as the source and no person as "entered by" (INS-007).
   */
  async enterTx(
    tx: Tx, tenantId: string, userId: string | null, orderItemId: string, values: Values, comments: Record<string, string> = {},
    source: { analyzer: true; messageId: string } | null = null,
  ) {
    {
      const ctx = await this.context(tx, orderItemId);
      if (!ctx.specimenId) throw new ConflictException({ code: 'specimen_not_received', message: 'The specimen for this test has not been received in the lab' });
      for (const code of Object.keys(values)) {
        const p = ctx.test.parameters.find((x) => x.code === code);
        if (!p) throw new BadRequestException({ code: 'unknown_parameter', message: `${code} is not a parameter of ${ctx.test.name}` });
        if (p.type === 'calculated') throw new BadRequestException({ code: 'calculated_parameter', message: `${p.name} is calculated, not entered` });
        const r = ctx.results.get(code);
        if (r?.status === 'authorized') throw new ConflictException({ code: 'result_locked', message: `${p.name} is authorized. Use an amendment to change it.` });
        if (r?.status === 'verified') throw new ConflictException({ code: 'result_verified', message: `${p.name} is verified. Reject it for rerun before changing it.` });
      }

      const raw = this.currentValues(ctx);
      Object.assign(raw, values);
      const interpreted = this.interpret(ctx, raw, await this.previousValues(tx, ctx));

      const touched = new Set([...Object.keys(values), ...ctx.test.parameters.filter((p) => p.type === 'calculated').map((p) => p.code)]);
      const criticals: string[] = [];
      for (const r of interpreted) {
        if (!touched.has(r.code)) continue;
        const existing = ctx.results.get(r.code);
        if (existing && (existing.status === 'authorized' || existing.status === 'verified')) continue;
        if (existing && sameValue(existing, r) && !comments[r.code]) continue;
        const id = await this.writeResult(tx, tenantId, userId, ctx, r, existing, 'enter', 'entered', { comment: comments[r.code], instrumentMessageId: source?.messageId });
        if (r.critical) criticals.push(await this.openCritical(tx, tenantId, ctx, id, r));
      }
      if (ctx.specimenId) await this.specimens.startProcessing(tx, tenantId, userId, ctx.specimenId);
      for (const listener of this.onEntered) {
        await listener(tx, { tenantId, branchId: ctx.order.branch_id, orderItemId, testCode: ctx.test.code, userId });
      }
      await this.audit.record(tx, {
        tenantId, userId, branchId: ctx.order.branch_id, action: source ? 'result.import' : 'result.enter', recordType: 'order_item', recordId: orderItemId,
        after: source ? { values, instrument_message_id: source.messageId } : values,
      });
      return { ...(await this.itemResults(tx, orderItemId)), critical_result_ids: criticals };
    }
  }

  /**
   * Technical verification by a second person (RES-007). Tests released by
   * technical verification (AUT-005) become authorized here, signed by the verifier.
   */
  verify(tenantId: string, userId: string, orderItemId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const ctx = await this.context(tx, orderItemId);
      this.requireComplete(ctx, ['entered']);
      const settings = await this.settings(tx);
      const solo = (settings.single_person_departments ?? []).includes(ctx.item.department);
      const toVerify = [...ctx.results.values()].filter((r) => r.status === 'entered');
      if (!solo && toVerify.some((r) => r.entered_by === userId)) {
        throw new ConflictException({ code: 'same_person', message: 'Results must be verified by someone other than the person who entered them' });
      }
      const releases = ctx.item.approval_mode === 'technical';
      const signature = releases ? await this.sign(tx, userId, ctx, toVerify) : null;
      for (const r of toVerify) {
        await this.transition(tx, userId, r, 'verify', releases ? 'authorized' : 'verified', {
          verified_by: userId, verified_at: 'now', ...(releases ? { authorized_by: userId, authorized_at: 'now', signature } : {}),
        });
      }
      await this.audit.record(tx, { tenantId, userId, branchId: ctx.order.branch_id, action: releases ? 'result.verify_release' : 'result.verify', recordType: 'order_item', recordId: orderItemId });
      return this.itemResults(tx, orderItemId);
    });
  }

  /**
   * Medical authorization with an electronic signature (AUT-003/004). While the
   * branch server is offline this is allowed only if the lab's policy permits it
   * (AUT-006); the cloud re-checks the signer's rights when it syncs (AUT-007).
   */
  authorize(tenantId: string, userId: string, orderItemIds: string[]) {
    return this.db.tx(tenantId, async (tx) => {
      const settings = await this.settings(tx);
      const offline = !this.sync.online;
      if (offline && !settings.offline_authorization) {
        throw new ConflictException({
          code: 'offline_authorization_disabled',
          message: 'The branch server is offline and this lab does not allow offline authorization. Results stay verified; reports print as preliminary.',
        });
      }
      const out = [];
      for (const itemId of orderItemIds) {
        const ctx = await this.context(tx, itemId);
        this.requireComplete(ctx, ['verified']);
        const toSign = [...ctx.results.values()].filter((r) => r.status === 'verified');
        const signature = await this.sign(tx, userId, ctx, toSign, offline);
        for (const r of toSign) await this.transition(tx, userId, r, 'authorize', 'authorized', { authorized_by: userId, authorized_at: 'now', signature });
        await this.audit.record(tx, {
          tenantId, userId, branchId: ctx.order.branch_id, action: 'result.authorize', recordType: 'order_item', recordId: itemId,
          after: { signature_sha256: signature.sha256, offline },
        });
        out.push(await this.itemResults(tx, itemId));
      }
      return out;
    });
  }

  /** Rejects entered or verified results for a rerun (AUT-003, ORD-007). */
  reject(tenantId: string, userId: string, orderItemId: string, reason: string) {
    return this.db.tx(tenantId, async (tx) => {
      const ctx = await this.context(tx, orderItemId);
      const open = [...ctx.results.values()].filter((r) => r.status === 'entered' || r.status === 'verified');
      if (!open.length) throw new ConflictException({ code: 'nothing_to_reject', message: 'There are no entered or verified results to reject' });
      for (const r of open) {
        await this.transition(tx, userId, r, 'reject', 'pending', { verified_by: null, verified_at: null }, reason, true);
      }
      await this.audit.record(tx, { tenantId, userId, branchId: ctx.order.branch_id, action: 'result.reject', recordType: 'order_item', recordId: orderItemId, reason });
      return this.itemResults(tx, orderItemId);
    });
  }

  /**
   * Amendment of authorized results (RES-008): new values with a reason. Changed
   * results return to verified and need a fresh authorization; the next report
   * issued for the order is a corrected report.
   */
  amend(tenantId: string, userId: string, orderItemId: string, values: Values, reason: string) {
    if (!reason?.trim()) throw new BadRequestException({ code: 'reason_required', message: 'An amendment needs a reason' });
    return this.db.tx(tenantId, async (tx) => {
      const ctx = await this.context(tx, orderItemId);
      for (const code of Object.keys(values)) {
        if (ctx.results.get(code)?.status !== 'authorized') {
          throw new ConflictException({ code: 'not_authorized', message: `${code} is not authorized; correct it by normal entry instead` });
        }
      }
      const raw = { ...this.currentValues(ctx), ...values };
      const interpreted = this.interpret(ctx, raw, await this.previousValues(tx, ctx));
      let changed = 0;
      for (const r of interpreted) {
        const existing = ctx.results.get(r.code);
        if (!existing || existing.status !== 'authorized' || sameValue(existing, r)) continue;
        await this.writeResult(tx, tenantId, userId, ctx, r, existing, 'amend', 'verified', { reason, amended: true });
        changed++;
      }
      if (!changed) throw new BadRequestException({ code: 'nothing_changed', message: 'The new values are the same as the authorized ones' });
      await this.audit.record(tx, { tenantId, userId, branchId: ctx.order.branch_id, action: 'result.amend', recordType: 'order_item', recordId: orderItemId, after: values, reason });
      return this.itemResults(tx, orderItemId);
    });
  }

  /** RES-009: who was told, when, and whether they read the value back. */
  acknowledgeCritical(tenantId: string, userId: string, id: string, notifiedPerson: string, readBack: boolean) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query('select id, status, version, branch_id from critical_result where id = $1 for update', [id]);
      if (!rows[0]) throw new NotFoundException();
      if (rows[0].status === 'acknowledged') throw new ConflictException({ code: 'already_acknowledged', message: 'This critical result was already acknowledged' });
      await tx.query(
        `update critical_result set status = 'acknowledged', notified_person = $2, notified_at = now(), read_back = $3, acknowledged_by = $4,
                version = version + 1, updated_at = now() where id = $1`,
        [id, notifiedPerson, readBack, userId],
      );
      await emitOwned(tx, this.changes, CRITICAL, id, 'critical_result.updated', { baseVersion: rows[0].version, transition: { action: 'acknowledge' } });
      await this.audit.record(tx, { tenantId, userId, branchId: rows[0].branch_id, action: 'critical.acknowledge', recordType: 'critical_result', recordId: id, after: { notifiedPerson, readBack } });
      const out = await tx.query('select * from critical_result where id = $1', [id]);
      return out.rows[0];
    });
  }

  criticals(tenantId: string, status: 'open' | 'acknowledged' = 'open') {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select c.id, c.value, c.flag, c.status, c.created_at, c.notified_person, c.notified_at, c.read_back,
                r.parameter_name, r.unit, o.order_no, o.patient_snapshot, extract(epoch from now() - c.created_at)::int / 60 as minutes_open
           from critical_result c join result r on r.id = c.result_id join lab_order o on o.id = r.order_id
          where c.status = $1 order by c.created_at`,
        [status],
      );
      return rows;
    });
  }

  /** Every saved version of one result, oldest first. */
  history(tenantId: string, resultId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select n, action, status, value_numeric::float8 as value_numeric, value_text, unit, flag, reason, user_id, local_time, signature
           from result_version where result_id = $1 order by n`,
        [resultId],
      );
      return rows;
    });
  }

  // ---------------------------------------------------------------------------

  private async context(tx: Tx, orderItemId: string): Promise<ItemContext> {
    const { rows } = await tx.query(
      `select i.id, i.test_code, i.department, i.approval_mode, i.order_id, i.cancelled,
              o.id as o_id, o.branch_id, o.patient_id, o.priority, o.catalog_version_id, o.status as order_status, o.patient_snapshot, o.clinical
         from order_item i join lab_order o on o.id = i.order_id where i.id = $1 for update of i`,
      [orderItemId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundException({ code: 'order_item_not_found', message: 'Test not found on any order' });
    if (row.cancelled) throw new ConflictException({ code: 'item_cancelled', message: 'This test was cancelled' });
    if (row.order_status !== 'active') throw new ConflictException({ code: 'order_cancelled', message: 'This order is cancelled' });
    const catalog = await this.catalog.byId(tx, row.catalog_version_id);
    const test = catalog.doc.tests.find((t) => t.code === row.test_code);
    if (!test) throw new ConflictException({ code: 'test_missing', message: `${row.test_code} is not in the order's catalog version` });

    const specimen = await tx.query(
      `select s.id, s.collected_at from specimen s join specimen_item si on si.specimen_id = s.id
        where si.order_item_id = $1 and s.status in ('received', 'in_process') order by s.created_at desc limit 1`,
      [orderItemId],
    );
    const snap = row.patient_snapshot;
    const at = specimen.rows[0]?.collected_at ? new Date(specimen.rows[0].collected_at) : new Date();
    const results = await tx.query(
      `select id, parameter_code, status, value_numeric::text as value_numeric, value_text, flag, current_n, version, entered_by, approval_mode
         from result where order_item_id = $1 for update`,
      [orderItemId],
    );
    return {
      item: { ...row, id: row.id },
      order: { id: row.o_id, branch_id: row.branch_id, patient_id: row.patient_id, priority: row.priority, catalog_version_id: row.catalog_version_id },
      test,
      facts: {
        sex: snap.sex,
        ageDays: snap.birth_date ? ageInDays(snap.birth_date, at) : null,
        pregnant: row.clinical?.pregnant === true,
      },
      specimenId: specimen.rows[0]?.id ?? null,
      results: new Map(results.rows.map((r) => [r.parameter_code, r])),
    };
  }

  private currentValues(ctx: ItemContext): Values {
    const raw: Values = {};
    for (const p of ctx.test.parameters) {
      if (p.type === 'calculated') continue;
      const r = ctx.results.get(p.code);
      if (!r || r.status === 'pending' || r.status === 'cancelled') continue;
      raw[p.code] = r.value_numeric !== null ? Number(r.value_numeric) : r.value_text;
    }
    return raw;
  }

  private interpret(ctx: ItemContext, raw: Values, prev: Record<string, PreviousValue>): ParameterResult[] {
    try {
      return interpretTest(ctx.test, raw, ctx.facts, prev);
    } catch (e) {
      if (e instanceof ResultValueError) throw new BadRequestException({ code: 'invalid_value', parameter: e.parameter, message: e.message });
      throw e;
    }
  }

  /** The patient's most recent authorized value per parameter from earlier orders, for delta checks. */
  private async previousValues(tx: Tx, ctx: ItemContext): Promise<Record<string, PreviousValue>> {
    const { rows } = await tx.query(
      `select distinct on (parameter_code) parameter_code, value_numeric::float8 as value, authorized_at
         from result where patient_id = $1 and order_id <> $2 and status = 'authorized' and value_numeric is not null
        order by parameter_code, authorized_at desc`,
      [ctx.order.patient_id, ctx.order.id],
    );
    return Object.fromEntries(rows.map((r) => [r.parameter_code, { value: r.value, at: new Date(r.authorized_at).toISOString() }]));
  }

  private requireComplete(ctx: ItemContext, statuses: ResultStatus[]) {
    const missing = requiredParameters(ctx.test).filter((c) => {
      const s = ctx.results.get(c)?.status;
      return !s || s === 'pending' || s === 'cancelled';
    });
    if (missing.length) throw new ConflictException({ code: 'results_incomplete', message: `Results missing for ${missing.join(', ')}` });
    if (![...ctx.results.values()].some((r) => statuses.includes(r.status))) {
      throw new ConflictException({ code: 'nothing_to_do', message: `No results are ${statuses.join(' or ')}` });
    }
  }

  private async writeResult(
    tx: Tx, tenantId: string, userId: string | null, ctx: ItemContext, r: ParameterResult, existing: ResultRow | undefined,
    action: ResultAction, status: ResultStatus, extra: { comment?: string; reason?: string; amended?: boolean; instrumentMessageId?: string },
  ): Promise<string> {
    const now = new Date().toISOString();
    const id = existing?.id ?? newId();
    if (!existing) {
      await tx.query(
        `insert into result (id, tenant_id, branch_id, order_id, order_item_id, patient_id, parameter_code, parameter_name, approval_mode, status,
           value_numeric, value_text, unit, flag, critical, interval, delta, note, comment, catalog_version_id, amended, current_n,
           entered_by, entered_at, version, origin_node_id, created_at, updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,false,1,$21,$22,1,$23,$22,$22)`,
        [id, tenantId, ctx.order.branch_id, ctx.order.id, ctx.item.id, ctx.order.patient_id, r.code, r.name, ctx.item.approval_mode, status,
          r.value_numeric, r.value_text, r.unit, r.flag, r.critical, json(r.interval), json(r.delta), r.note, extra.comment ?? null,
          ctx.order.catalog_version_id, userId, now, this.changes.nodeId],
      );
    } else {
      await tx.query(
        `update result set status = $2, value_numeric = $3, value_text = $4, unit = $5, flag = $6, critical = $7, interval = $8, delta = $9,
                note = $10, comment = coalesce($11, comment), amended = amended or $12, current_n = current_n + 1,
                entered_by = $13, entered_at = $14, verified_by = case when $2 = 'verified' and $12 then verified_by else null end,
                verified_at = case when $2 = 'verified' and $12 then verified_at else null end,
                authorized_by = null, authorized_at = null, signature = null, version = version + 1, updated_at = $14
          where id = $1`,
        [id, status, r.value_numeric, r.value_text, r.unit, r.flag, r.critical, json(r.interval), json(r.delta), r.note, extra.comment ?? null,
          extra.amended ?? false, userId, now],
      );
    }
    const n = (existing?.current_n ?? 0) + 1;
    const versionId = newId();
    await tx.query(
      `insert into result_version (id, tenant_id, result_id, n, action, status, value_numeric, value_text, unit, flag, interval, reason, user_id, local_time,
         source, instrument_message_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [versionId, tenantId, id, n, action, status, r.value_numeric, r.value_text, r.unit, r.flag, json(r.interval), extra.reason ?? null, userId, now,
        extra.instrumentMessageId ? 'analyzer' : 'manual', extra.instrumentMessageId ?? null],
    );
    await emitOwned(tx, this.changes, RESULT, id, existing ? 'result.updated' : 'result.created', {
      baseVersion: existing?.version ?? null,
      append: { result_version: [{ id: versionId }] },
      transition: { action, ...(extra.reason ? { reason: extra.reason } : {}) },
    });
    return id;
  }

  /** Status change without a new value (verify, authorize, reject). */
  private async transition(
    tx: Tx, userId: string, r: ResultRow, action: ResultAction, to: ResultStatus,
    set: Record<string, unknown>, reason?: string, clearValue = false,
  ) {
    const now = new Date().toISOString();
    const cols = Object.entries(set);
    const assignments = cols.map(([k], i) => `${k} = $${i + 4}`).join(', ');
    const params = cols.map(([k, v]) => (v === 'now' ? now : k === 'signature' && v ? JSON.stringify(v) : v));
    await tx.query(
      `update result set status = $2, current_n = current_n + 1, version = version + 1, updated_at = $3
              ${clearValue ? ', value_numeric = null, value_text = null, flag = null, critical = false' : ''}
              ${assignments ? `, ${assignments}` : ''}
        where id = $1`,
      [r.id, to, now, ...params],
    );
    const { rows } = await tx.query(`select tenant_id, value_numeric, value_text, unit, flag, interval, signature from result where id = $1`, [r.id]);
    const cur = rows[0];
    const versionId = newId();
    await tx.query(
      `insert into result_version (id, tenant_id, result_id, n, action, status, value_numeric, value_text, unit, flag, interval, reason, user_id, local_time, signature)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [versionId, cur.tenant_id, r.id, r.current_n + 1, action, to, cur.value_numeric, cur.value_text, cur.unit, cur.flag, json(cur.interval),
        reason ?? null, userId, now, json(cur.signature)],
    );
    await emitOwned(tx, this.changes, RESULT, r.id, 'result.updated', {
      baseVersion: r.version,
      append: { result_version: [{ id: versionId }] },
      transition: { action, ...(reason ? { reason } : {}) },
    });
    r.status = to;
    r.version++;
    r.current_n++;
  }

  /**
   * Electronic signature (AUT-004): who, with what qualification, when, and a
   * SHA-256 over exactly the values signed.
   */
  private async sign(tx: Tx, userId: string, ctx: ItemContext, results: ResultRow[], offline = !this.sync.online) {
    const { rows } = await tx.query('select display_name, qualification from app_user where id = $1', [userId]);
    const values = results
      .map((r) => ({ code: r.parameter_code, value_numeric: r.value_numeric, value_text: r.value_text, flag: r.flag }))
      .sort((a, b) => a.code.localeCompare(b.code));
    const signedAt = new Date().toISOString();
    const sha256 = createHash('sha256').update(canonicalJson({ order_item_id: ctx.item.id, values, signed_by: userId, signed_at: signedAt })).digest('hex');
    return { user_id: userId, name: rows[0]?.display_name, qualification: rows[0]?.qualification ?? null, signed_at: signedAt, sha256, offline };
  }

  private async openCritical(tx: Tx, tenantId: string, ctx: ItemContext, resultId: string, r: ParameterResult): Promise<string> {
    const id = newId();
    const { rows } = await tx.query('select current_n from result where id = $1', [resultId]);
    await tx.query(
      `insert into critical_result (id, tenant_id, branch_id, result_id, result_n, value, flag, status, version, origin_node_id, created_at, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,'open',1,$8,now(),now())`,
      [id, tenantId, ctx.order.branch_id, resultId, rows[0].current_n, `${r.value_numeric ?? r.value_text} ${r.unit ?? ''}`.trim(), r.flag, this.changes.nodeId],
    );
    await emitOwned(tx, this.changes, CRITICAL, id, 'critical_result.created', { baseVersion: null, transition: { action: 'open' } });
    const o = (await tx.query('select order_no, patient_snapshot from lab_order where id = $1', [ctx.order.id])).rows[0];
    await this.notifications.request(tx, {
      tenantId, branchId: ctx.order.branch_id, event: 'critical_result', orderId: ctx.order.id, criticalId: id,
      payload: { order_no: o?.order_no, mrn: o?.patient_snapshot?.mrn, test_name: r.name ?? r.code, value: `${r.value_numeric ?? r.value_text} ${r.unit ?? ''}`.trim(), flag: r.flag },
    });
    return id;
  }

  private async settings(tx: Tx): Promise<{ offline_authorization?: boolean; single_person_departments?: string[] }> {
    const { rows } = await tx.query('select settings from tenant limit 1');
    return rows[0]?.settings ?? {};
  }

  private async itemResults(tx: Tx, orderItemId: string) {
    const { rows } = await tx.query(
      `select id, parameter_code, parameter_name, status, value_numeric::float8 as value_numeric, value_text, unit, flag, critical, interval,
              delta, note, comment, amended, current_n, version, signature
         from result where order_item_id = $1 order by created_at`,
      [orderItemId],
    );
    return { order_item_id: orderItemId, results: rows };
  }
}

const json = (v: unknown) => (v === null || v === undefined ? null : JSON.stringify(v));

function sameValue(existing: ResultRow, r: ParameterResult): boolean {
  const a = existing.value_numeric === null ? null : Number(existing.value_numeric);
  return a === r.value_numeric && existing.value_text === r.value_text && existing.flag === r.flag;
}
