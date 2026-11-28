import { createHash, randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { newId } from '../common/ids';
import { APP_CONFIG, AppConfig } from '../config/config';
import { DbService, Tx } from '../db/db.service';
import { ChangeLogService } from '../sync/change-log.service';
import { emitOwned } from '../sync/owned';
import { NOTIFICATION_REQUEST } from './aggregate';
import { Channel, NotificationProvider, ProviderError, providerFromEnv } from './providers';
import { CHANNELS, defaultWording, EVENTS, LANGUAGES, NotificationEvent, render, unknownVariables } from './templates';

export interface RequestInput {
  tenantId: string;
  branchId: string;
  event: NotificationEvent;
  patientId?: string | null;
  orderId?: string | null;
  reportId?: string | null;
  appointmentId?: string | null;
  criticalId?: string | null;
  payload?: Record<string, unknown>;
  sendAfter?: Date;
}

/** 1 try + 5 retries (NTF-004), waiting 1, 2, 4, 8, 16 minutes. */
const MAX_ATTEMPTS = 6;
const backoffMinutes = (attempts: number) => 2 ** (attempts - 1);
/** A message whose conditions are not met within this time is dropped. */
const GIVE_UP_DAYS = 7;
const LINK_DAYS = 7;

type Condition = { ready: true } | { wait: string } | { skip: string };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

/**
 * Spec module 14. Requests are written on the node with their event (NTF-002);
 * the cloud expands them into deliveries, one per (request, channel, recipient)
 * (NTF-003), checks the event's conditions against the cloud's own copy of the
 * data, renders the tenant's template and sends.
 */
@Injectable()
export class NotificationsService implements OnModuleInit, OnModuleDestroy {
  private provider: NotificationProvider = providerFromEnv();
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private readonly logger = new Logger('Notifications');

  constructor(
    private readonly db: DbService,
    private readonly changes: ChangeLogService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onModuleInit() {
    if (this.config.deploymentMode === 'cloud' && this.config.notifyIntervalMs) {
      this.timer = setInterval(() => void this.runOnce().catch((e) => this.logger.error(`Notification run failed: ${(e as Error).message}`)), this.config.notifyIntervalMs);
      this.timer.unref();
    }
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Tests and deployments swap the gateway here. */
  useProvider(p: NotificationProvider) {
    this.provider = p;
  }

  get currentProvider(): NotificationProvider {
    return this.provider;
  }

  /** Writes a request in the caller's transaction, so it exists exactly when its event does. */
  async request(tx: Tx, r: RequestInput): Promise<string> {
    const id = newId();
    await tx.query(
      `insert into notification_request (id, tenant_id, branch_id, event, patient_id, order_id, report_id, appointment_id, critical_id, payload, send_after,
         version, origin_node_id, created_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,1,$12,now())`,
      [id, r.tenantId, r.branchId, r.event, r.patientId ?? null, r.orderId ?? null, r.reportId ?? null, r.appointmentId ?? null, r.criticalId ?? null,
        JSON.stringify(r.payload ?? {}), (r.sendAfter ?? new Date()).toISOString(), this.changes.nodeId],
    );
    await emitOwned(tx, this.changes, NOTIFICATION_REQUEST, id, 'notification_request.created', { baseVersion: null });
    return id;
  }

  // ------------------------------------------------------------------ cloud worker

  /** One pass over every tenant with work. Safe to run in several processes at once. */
  async runOnce(): Promise<{ tenants: number }> {
    if (this.config.deploymentMode !== 'cloud' || this.busy) return { tenants: 0 };
    this.busy = true;
    try {
      const tenants = (await this.db.pool.query('select distinct t as id from app_notification_tenants() t')).rows.map((r) => r.id as string);
      for (const t of tenants) {
        await this.expand(t);
        await this.sendDue(t);
      }
      return { tenants: tenants.length };
    } finally {
      this.busy = false;
    }
  }

  /** Turns due requests into deliveries. The unique dedupe key makes this repeatable. */
  async expand(tenantId: string) {
    await this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select * from notification_request where expanded_at is null and send_after <= now() order by created_at limit 200 for update skip locked`,
      );
      for (const req of rows) {
        for (const d of await this.recipients(tx, req)) {
          await tx.query(
            `insert into notification_delivery (id, tenant_id, request_id, event, channel, recipient, recipient_kind, dedupe_key, language, status, status_reason,
               next_attempt_at, created_at, updated_at)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now(),now(),now())
             on conflict (tenant_id, dedupe_key) do nothing`,
            [newId(), tenantId, req.id, req.event, d.channel, d.recipient, d.kind, `${req.event}:${req.id}:${d.channel}:${d.recipient}`, d.language,
              d.skip ? 'skipped' : 'waiting', d.skip ?? null],
          );
        }
        await tx.query('update notification_request set expanded_at = now() where id = $1', [req.id]);
      }
    });
  }

  /**
   * Sends what is due. Claiming a delivery ('sending') and recording the answer
   * are separate transactions around the provider call; a delivery found still
   * 'sending' later was interrupted mid-call and is not retried, because it may
   * have gone out (at most once, NTF-003).
   */
  async sendDue(tenantId: string) {
    const toSend = await this.db.tx(tenantId, async (tx) => {
      await tx.query(
        `update notification_delivery set status = 'failed', updated_at = now(),
                status_reason = 'Interrupted while sending; not retried so it cannot be sent twice'
          where status = 'sending' and updated_at < now() - interval '10 minutes'`,
      );
      const { rows } = await tx.query(
        `select d.*, row_to_json(r.*) as req from notification_delivery d join notification_request r on r.id = d.request_id
          where d.status in ('waiting', 'queued') and d.next_attempt_at <= now()
          order by d.next_attempt_at limit 50 for update of d skip locked`,
      );
      const out: Row[] = [];
      for (const d of rows) {
        const cond = await this.condition(tx, d.req);
        if ('wait' in cond) {
          const old = Date.parse(d.req.created_at) < Date.now() - GIVE_UP_DAYS * 86_400_000;
          await tx.query(
            `update notification_delivery set status = $2, status_reason = $3, next_attempt_at = now() + interval '1 minute', updated_at = now() where id = $1`,
            [d.id, old ? 'skipped' : 'waiting', old ? `Gave up: ${cond.wait}` : cond.wait],
          );
          continue;
        }
        if ('skip' in cond) {
          await tx.query(`update notification_delivery set status = 'skipped', status_reason = $2, updated_at = now() where id = $1`, [d.id, cond.skip]);
          continue;
        }
        const msg = await this.compose(tx, d, d.req);
        await tx.query(
          `update notification_delivery set status = 'sending', subject = $2, body = $3, status_reason = null, updated_at = now() where id = $1`,
          [d.id, msg.subject, msg.body],
        );
        out.push({ ...d, ...msg });
      }
      return out;
    });

    for (const d of toSend) {
      try {
        const res = await this.provider.send({ channel: d.channel, to: d.recipient, subject: d.subject, body: d.body, idempotencyKey: d.id });
        await this.db.tx(tenantId, async (tx) => {
          await tx.query(
            `update notification_delivery set status = 'sent', sent_at = now(), attempts = attempts + 1, provider = $2, provider_message_id = $3,
                    last_error = null, updated_at = now() where id = $1`,
            [d.id, res.provider, res.messageId],
          );
          await this.attempt(tx, tenantId, d.id, 'sent', null, res.messageId);
        });
      } catch (e) {
        const permanent = e instanceof ProviderError && e.permanent;
        const error = (e as Error).message.slice(0, 500);
        await this.db.tx(tenantId, async (tx) => {
          const attempts = d.attempts + 1;
          const final = permanent || attempts >= MAX_ATTEMPTS;
          await tx.query(
            `update notification_delivery set attempts = $2, last_error = $3, status = $4, provider = $5, updated_at = now(),
                    next_attempt_at = now() + make_interval(mins => $6), status_reason = $7 where id = $1`,
            [d.id, attempts, error, final ? 'failed' : 'queued', this.provider.name, backoffMinutes(attempts),
              final ? (permanent ? 'The gateway refused this message' : `Gave up after ${attempts} attempts`) : null],
          );
          await this.attempt(tx, tenantId, d.id, 'failed', error, null);
        });
      }
    }
  }

  /** NTF-004: delivery receipts from the gateway, by its own message id. */
  async receipt(provider: string, messageId: string, status: 'delivered' | 'undelivered', error?: string) {
    const hit = (await this.db.pool.query('select * from app_delivery_by_provider($1, $2)', [provider, messageId])).rows[0];
    if (!hit) throw new NotFoundException({ code: 'unknown_message', message: 'Unknown message id' });
    await this.db.tx(hit.tenant_id, async (tx) => {
      await tx.query(
        status === 'delivered'
          ? `update notification_delivery set status = 'delivered', delivered_at = now(), updated_at = now() where id = $1 and status in ('sent', 'delivered')`
          : `update notification_delivery set status = 'failed', last_error = $2, status_reason = 'Not delivered', updated_at = now() where id = $1 and status = 'sent'`,
        status === 'delivered' ? [hit.id] : [hit.id, error ?? 'Not delivered'],
      );
      await this.attempt(tx, hit.tenant_id, hit.id, status, error ?? null, messageId);
    });
  }

  // ------------------------------------------------------------------ staff views

  deliveries(tenantId: string, f: { status?: string; event?: string; limit?: number }) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select d.id, d.event, d.channel, d.recipient, d.recipient_kind, d.status, d.status_reason, d.attempts, d.last_error, d.sent_at, d.delivered_at,
                d.created_at, d.next_attempt_at, r.branch_id, r.patient_id, r.order_id,
                (select string_agg(coalesce(p.given_name, '') || ' ' || coalesce(p.family_name, ''), '') from patient p where p.id = r.patient_id) as patient_name
           from notification_delivery d join notification_request r on r.id = d.request_id
          where ($1::text is null or d.status = $1) and ($2::text is null or d.event = $2)
          order by d.created_at desc limit $3`,
        [f.status ?? null, f.event ?? null, Math.min(f.limit ?? 200, 500)],
      );
      const counts = (await tx.query(`select status, count(*)::int as n from notification_delivery group by status`)).rows;
      return { items: rows, counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) };
    });
  }

  /** On a branch server: what has been asked for here, and whether it has reached the cloud yet. */
  requests(tenantId: string) {
    return this.db.tx(tenantId, async (tx) => ({
      items: (await tx.query(
        `select r.id, r.event, r.send_after, r.created_at, r.order_id, r.appointment_id,
                (select string_agg(coalesce(p.given_name, '') || ' ' || coalesce(p.family_name, ''), '') from patient p where p.id = r.patient_id) as patient_name,
                not exists (select 1 from change_event c where c.aggregate_id = r.id and c.sync_status = 'pending') as synced
           from notification_request r order by r.created_at desc limit 200`,
      )).rows,
    }));
  }

  /** A failed message sent again by a person: allowed, because a failure means the gateway did not take it. */
  retry(tenantId: string, userId: string, id: string) {
    return this.db.tx(tenantId, async (tx) => {
      const d = (await tx.query('select status from notification_delivery where id = $1 for update', [id])).rows[0];
      if (!d) throw new NotFoundException();
      if (d.status !== 'failed' || (await tx.query(`select 1 from notification_delivery where id = $1 and status_reason like 'Interrupted%'`, [id])).rowCount) {
        throw new ConflictException({ code: 'not_retryable', message: 'Only messages the gateway refused can be sent again' });
      }
      await tx.query(`update notification_delivery set status = 'queued', attempts = 0, next_attempt_at = now(), status_reason = 'Sent again by staff', updated_at = now() where id = $1`, [id]);
      await this.audit.record(tx, { tenantId, userId, action: 'notification.retry', recordType: 'notification_delivery', recordId: id });
      return { id, status: 'queued' };
    });
  }

  templates(tenantId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const saved = (await tx.query('select * from notification_template order by event, channel, language')).rows;
      const items = EVENTS.flatMap((event) => CHANNELS.flatMap((channel) => LANGUAGES.map((language) => {
        const own = saved.find((s) => s.event === event && s.channel === channel && s.language === language);
        const def = defaultWording(event, language);
        return { event, channel, language, custom: !!own, version: own?.version ?? 0, subject: own?.subject ?? (channel === 'email' ? def.subject : null), body: own?.body ?? def.body };
      })));
      return { items };
    });
  }

  saveTemplate(tenantId: string, userId: string, t: { event: NotificationEvent; channel: Channel; language: string; subject?: string; body: string }, ifVersion: number) {
    if (!EVENTS.includes(t.event) || !CHANNELS.includes(t.channel) || !LANGUAGES.includes(t.language)) throw new BadRequestException({ code: 'invalid_template', message: 'Unknown event, channel or language' });
    const unknown = unknownVariables(t.event, t.subject, t.body);
    if (unknown.length) throw new BadRequestException({ code: 'unknown_variable', message: `Not available for this message: ${unknown.map((u) => `{{${u}}}`).join(', ')}` });
    if (t.channel === 'sms' && t.body.length > 480) throw new BadRequestException({ code: 'too_long', message: 'An SMS template may be at most 480 characters' });
    return this.db.tx(tenantId, async (tx) => {
      const cur = (await tx.query('select id, version from notification_template where event = $1 and channel = $2 and language = $3 for update', [t.event, t.channel, t.language])).rows[0];
      if ((cur?.version ?? 0) !== ifVersion) throw new ConflictException({ code: 'version_conflict', message: 'Someone else changed this template; reload it' });
      if (cur) {
        await tx.query('update notification_template set subject = $2, body = $3, version = version + 1, updated_by = $4, updated_at = now() where id = $1', [cur.id, t.subject ?? null, t.body, userId]);
      } else {
        await tx.query(
          `insert into notification_template (id, tenant_id, event, channel, language, subject, body, version, updated_by, updated_at) values ($1,$2,$3,$4,$5,$6,$7,1,$8,now())`,
          [newId(), tenantId, t.event, t.channel, t.language, t.subject ?? null, t.body, userId],
        );
      }
      await this.audit.record(tx, { tenantId, userId, action: 'notification.template', recordType: 'notification_template', recordId: cur?.id ?? null, after: t });
      return (await this.templates(tenantId)).items.find((x) => x.event === t.event && x.channel === t.channel && x.language === t.language);
    });
  }

  // ---------------------------------------------------------------------------

  private async recipients(tx: Tx, req: Row): Promise<{ channel: Channel; recipient: string; kind: 'patient' | 'staff'; language: string; skip?: string }[]> {
    const settings: Row = (await tx.query('select settings from tenant limit 1')).rows[0]?.settings ?? {};
    const channels: Channel[] = Array.isArray(settings.notify_channels) ? settings.notify_channels : ['sms', 'email'];
    const language = String(settings.default_language ?? 'en');
    if (req.event === 'critical_result') {
      // Staff alerts are not patient messages: patient opt-outs never apply (NTF-005).
      const staff = (await tx.query(
        `select distinct u.email from app_user u join user_role ur on ur.user_id = u.id join role r on r.id = ur.role_id
          where u.status = 'active' and u.email is not null and 'result:critical_ack' = any(r.permissions) and (ur.all_branches or $1 = any(ur.branch_ids))`,
        [req.branch_id],
      )).rows.map((r) => ({ channel: 'email' as Channel, recipient: String(r.email).toLowerCase(), kind: 'staff' as const, language: 'en' }));
      const phones = (Array.isArray(settings.critical_alert_phones) ? settings.critical_alert_phones : []).map((p: string) => normalizePhone(p)).filter(Boolean) as string[];
      return [...staff, ...phones.map((p) => ({ channel: 'sms' as Channel, recipient: p, kind: 'staff' as const, language: 'en' }))];
    }
    if (!req.patient_id) return [];
    const p = (await tx.query('select phone, email from patient where id = $1', [req.patient_id])).rows[0];
    if (!p) return [];
    const pref = (await tx.query('select language, opt_out from patient_preference where patient_id = $1', [req.patient_id])).rows[0];
    const out: { channel: Channel; recipient: string; kind: 'patient'; language: string; skip?: string }[] = [];
    const add = (channel: Channel, recipient: string | null) => {
      if (!recipient || !channels.includes(channel)) return;
      out.push({ channel, recipient, kind: 'patient', language: pref?.language ?? language, ...(pref?.opt_out?.includes(channel) ? { skip: `The patient opted out of ${channel}` } : {}) });
    };
    const phone = normalizePhone(p.phone);
    add('sms', phone);
    add('whatsapp', phone);
    add('email', p.email ? String(p.email).trim().toLowerCase() : null);
    return out;
  }

  /**
   * NTF-002: checked against the cloud's copy, so nothing goes out about data the
   * cloud has not confirmed. A report is announced only when its version is here,
   * final, and no authorization behind it is under review (AUT-007).
   */
  private async condition(tx: Tx, req: Row): Promise<Condition> {
    switch (req.event as NotificationEvent) {
      case 'report_ready': {
        const v = (await tx.query('select status from report_version where id = $1', [req.payload?.report_version_id])).rows[0];
        if (!v) return { wait: 'The report has not reached the cloud yet' };
        if (!['final', 'corrected'].includes(v.status)) return { skip: 'Only final reports are announced' };
        const review = await tx.query(
          `select 1 from sync_conflict c join result r on r.id = c.aggregate_id join order_item i on i.id = r.order_item_id
            where c.kind = 'authorization_review' and c.status = 'open' and i.order_id = $1 limit 1`,
          [req.order_id],
        );
        if (review.rowCount) return { wait: 'An authorization behind this report is under review' };
        return { ready: true };
      }
      case 'appointment_booked':
      case 'appointment_reminder': {
        const a = (await tx.query('select status, starts_at from appointment where id = $1', [req.appointment_id])).rows[0];
        if (!a) return { wait: 'The appointment has not reached the cloud yet' };
        if (a.status !== 'booked') return { skip: `The appointment is ${a.status}` };
        if (req.event === 'appointment_reminder' && new Date(a.starts_at).getTime() < Date.now()) return { skip: 'The appointment has passed' };
        return { ready: true };
      }
      case 'critical_result': {
        const c = (await tx.query('select status from critical_result where id = $1', [req.critical_id])).rows[0];
        if (!c) return { wait: 'The critical result has not reached the cloud yet' };
        return c.status === 'open' ? { ready: true } : { skip: 'Already acknowledged' };
      }
    }
    return { skip: 'Unknown event' };
  }

  private async compose(tx: Tx, d: Row, req: Row): Promise<{ subject: string | null; body: string }> {
    const vars = await this.variables(tx, d, req);
    const own = (await tx.query(
      `select subject, body from notification_template where event = $1 and channel = $2 and language = any($3) order by (language = $4) desc limit 1`,
      [req.event, d.channel, [d.language, 'en'], d.language],
    )).rows[0];
    const w = own ?? defaultWording(req.event, d.language);
    return { subject: d.channel === 'email' && w.subject ? render(w.subject, vars) : null, body: render(w.body, vars) };
  }

  private async variables(tx: Tx, d: Row, req: Row): Promise<Record<string, string>> {
    const ctx = (await tx.query(
      `select t.name as lab_name, t.slug, b.name as branch_name, coalesce(b.timezone, t.timezone) as tz
         from branch b join tenant t on t.id = b.tenant_id where b.id = $1`,
      [req.branch_id],
    )).rows[0] ?? {};
    const p = req.patient_id ? (await tx.query('select given_name, family_name, mrn from patient where id = $1', [req.patient_id])).rows[0] : null;
    const pl = req.payload ?? {};
    const vars: Record<string, string> = {
      lab_name: ctx.lab_name ?? '', branch_name: ctx.branch_name ?? '',
      patient_name: p ? [p.given_name, p.family_name].filter(Boolean).join(' ') : '',
      order_no: String(pl.order_no ?? ''), mrn: String(pl.mrn ?? p?.mrn ?? ''),
      test_name: String(pl.test_name ?? ''), value: String(pl.value ?? ''), flag: String(pl.flag ?? ''),
      portal_link: `${this.publicBase()}/portal/?lab=${ctx.slug ?? ''}`,
    };
    if (req.event === 'report_ready') {
      vars.report_status = pl.status === 'corrected' ? 'corrected' : 'final';
      vars.report_link = await this.reportLink(tx, d.tenant_id, req.report_id, { deliveryId: d.id });
    }
    if (req.appointment_id) {
      const a = (await tx.query(
        `select kind, to_char(starts_at at time zone $2, 'Dy DD Mon, HH12:MI AM') as at from appointment where id = $1`, [req.appointment_id, ctx.tz ?? 'UTC'],
      )).rows[0];
      vars.appointment_time = a?.at ?? '';
      vars.visit_kind = a?.kind === 'home' ? 'home sample collection' : 'visit';
      vars.preparation = pl.preparation ? ` ${String(pl.preparation)}` : '';
    }
    return vars;
  }

  /** POR-003: a random 128-bit token; only its hash is kept. The link opens the newest version of the report. */
  async reportLink(tx: Tx, tenantId: string, reportId: string, by: { deliveryId?: string; accountId?: string }, minutes = LINK_DAYS * 24 * 60): Promise<string> {
    const token = randomBytes(16).toString('base64url');
    await tx.query(
      `insert into report_link (id, tenant_id, token_hash, report_id, account_id, delivery_id, expires_at, created_at)
       values ($1,$2,$3,$4,$5,$6,now() + make_interval(mins => $7),now())`,
      [newId(), tenantId, tokenHash(token), reportId, by.accountId ?? null, by.deliveryId ?? null, minutes],
    );
    return `${this.publicBase()}/api/v1/portal/files/${token}`;
  }

  publicBase(): string {
    return (this.config.publicUrl ?? `http://localhost:${this.config.port}`).replace(/\/$/, '');
  }

  private attempt(tx: Tx, tenantId: string, deliveryId: string, outcome: string, error: string | null, messageId: string | null) {
    return tx.query(
      `insert into notification_attempt (id, tenant_id, delivery_id, at, outcome, error, provider_message_id) values ($1,$2,$3,now(),$4,$5,$6)`,
      [newId(), tenantId, deliveryId, outcome, error, messageId],
    );
  }
}

export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

/**
 * Digits only, with the country code: "0300-1234567" and "+92 300 1234567" are the
 * same number. Numbers without a country code take Pakistan's (the default tenant country).
 */
export function normalizePhone(raw: string | null | undefined, countryCode = '92'): string | null {
  if (!raw) return null;
  let d = String(raw).replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  else if (d.startsWith('0')) d = countryCode + d.slice(1);
  return d.length >= 10 && d.length <= 15 ? d : null;
}
