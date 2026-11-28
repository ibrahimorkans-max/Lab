import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import {
  BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException, UnauthorizedException,
} from '@nestjs/common';
import { AppointmentsService } from '../appointments/appointments.service';
import { AuditService } from '../audit/audit.service';
import { CatalogService } from '../clinical/catalog.service';
import { newId } from '../common/ids';
import { DbService, Tx } from '../db/db.service';
import { NotificationsService, normalizePhone, tokenHash } from '../notifications/notifications.service';
import { mask } from '../notifications/providers';
import { ReferenceService } from '../sync/reference';

export interface PortalAuth {
  tenantId: string;
  accountId: string;
  sessionId: string;
  contact: string;
}

const OTP_MINUTES = 10;
const OTP_MAX_ATTEMPTS = 5;
/** Codes asked for one contact, and from one address, within 15 minutes. */
const OTP_PER_CONTACT = 3;
const OTP_PER_IP = 20;
/** Wrong codes for one contact within an hour, across codes. */
const WRONG_PER_HOUR = 10;
const SESSION_HOURS = 12;
const LINK_MINUTES = 30;
const CHANNELS = ['sms', 'whatsapp', 'email'];

const tooMany = (message: string) => new HttpException({ code: 'rate_limited', message }, HttpStatus.TOO_MANY_REQUESTS);
const sha = (s: string) => createHash('sha256').update(s).digest();

/** A contact as typed, normalized: lower-case email, or phone digits with the country code. */
export function normalizeContact(raw: string): { contact: string; kind: 'phone' | 'email' } | null {
  const v = (raw ?? '').trim();
  if (v.includes('@')) return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) && v.length <= 200 ? { contact: v.toLowerCase(), kind: 'email' } : null;
  const p = normalizePhone(v);
  return p ? { contact: p, kind: 'phone' } : null;
}

/** The same normalization in SQL, for a patient's stored phone. */
const PHONE_SQL = `(case when d like '00%' then substr(d, 3) when d like '0%' then '92' || substr(d, 2) else d end)`;

/**
 * POR-001..003, cloud only. A patient signs in with a phone number or email and a
 * one-time code, and sees only the patient records that carry that contact.
 */
@Injectable()
export class PortalService {
  constructor(
    private readonly db: DbService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly reference: ReferenceService,
    private readonly appointments: AppointmentsService,
    private readonly catalog: CatalogService,
  ) {}

  /**
   * Sends a code when the contact belongs to a patient. The answer is the same
   * whether or not it does, so the portal cannot be used to find out who is a
   * patient of the lab.
   */
  async requestCode(lab: string, rawContact: string, ip: string): Promise<{ sent: true; expires_in: number }> {
    const c = normalizeContact(rawContact);
    if (!c) throw new BadRequestException({ code: 'invalid_contact', message: 'Enter a mobile number or an email address' });
    const tenantId = await this.db.resolveTenant(lab);
    const out = { sent: true as const, expires_in: OTP_MINUTES * 60 };
    if (!tenantId) return out;
    const send = await this.db.tx(tenantId, async (tx) => {
      const recent = (await tx.query(
        `select count(*) filter (where contact = $1)::int as by_contact, count(*) filter (where ip = $2)::int as by_ip
           from portal_otp where created_at > now() - interval '15 minutes'`,
        [c.contact, ip],
      )).rows[0];
      if (recent.by_contact >= OTP_PER_CONTACT || recent.by_ip >= OTP_PER_IP) throw tooMany('Too many codes were asked for. Wait 15 minutes and try again.');
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      // A row is written even when nobody matches, so both cases cost the same and count against the limits.
      await tx.query(
        `insert into portal_otp (id, tenant_id, contact, code_hash, attempts, expires_at, ip, created_at) values ($1,$2,$3,$4,0,now() + make_interval(mins => $5),$6,now())`,
        [newId(), tenantId, c.contact, this.codeHash(tenantId, c.contact, code), OTP_MINUTES, ip],
      );
      if (!(await this.patientsOf(tx, c.contact)).length) return null;
      const lab = (await tx.query('select name from tenant limit 1')).rows[0]?.name ?? 'Lab';
      return { code, lab };
    });
    if (send) {
      await this.notifications.currentProvider.send({
        channel: c.kind === 'email' ? 'email' : 'sms', to: c.contact, subject: `${send.lab} sign-in code`,
        body: `${send.lab}: your sign-in code is ${send.code}. It expires in ${OTP_MINUTES} minutes. Never share it; the lab will not ask for it.`,
        idempotencyKey: newId(),
      }).catch(() => undefined);
    }
    return out;
  }

  async signIn(lab: string, rawContact: string, code: string, ip: string): Promise<{ token: string; expires_at: string }> {
    const c = normalizeContact(rawContact);
    const tenantId = c ? await this.db.resolveTenant(lab) : null;
    const wrong = () => new UnauthorizedException({ code: 'code_invalid', message: 'The code is wrong or has expired' });
    if (!c || !tenantId || !/^\d{6}$/.test(code ?? '')) throw wrong();
    const result = await this.db.tx(tenantId, async (tx) => {
      const failures = (await tx.query(`select coalesce(sum(attempts), 0)::int as n from portal_otp where contact = $1 and created_at > now() - interval '1 hour'`, [c.contact])).rows[0].n;
      if (failures >= WRONG_PER_HOUR) throw tooMany('Too many wrong codes. Wait an hour and try again.');
      const otp = (await tx.query(
        `select * from portal_otp where contact = $1 and consumed_at is null and expires_at > now() order by created_at desc limit 1 for update`, [c.contact],
      )).rows[0];
      if (!otp) return null;
      const ok = timingSafeEqual(Buffer.from(otp.code_hash, 'hex'), Buffer.from(this.codeHash(tenantId, c.contact, code), 'hex'));
      if (!ok) {
        const attempts = otp.attempts + 1;
        await tx.query(`update portal_otp set attempts = $2::int, consumed_at = case when $2::int >= $3::int then now() else null end where id = $1`, [otp.id, attempts, OTP_MAX_ATTEMPTS]);
        return null;
      }
      await tx.query('update portal_otp set consumed_at = now() where id = $1', [otp.id]);
      // A code was issued even for an unknown contact; it signs nobody in.
      if (!(await this.patientsOf(tx, c.contact)).length) return null;
      const account = (await tx.query(
        `insert into portal_account (id, tenant_id, contact, contact_kind, verified_at, last_login_at, created_at) values ($1,$2,$3,$4,now(),now(),now())
         on conflict (tenant_id, contact) do update set verified_at = coalesce(portal_account.verified_at, now()), last_login_at = now()
         returning id`,
        [newId(), tenantId, c.contact, c.kind],
      )).rows[0];
      const sessionId = newId();
      const secret = randomBytes(32).toString('base64url');
      const expires = new Date(Date.now() + SESSION_HOURS * 3600_000);
      await tx.query(
        `insert into portal_session (id, tenant_id, account_id, secret_hash, expires_at, created_at) values ($1,$2,$3,$4,$5,now())`,
        [sessionId, tenantId, account.id, sha(secret), expires.toISOString()],
      );
      await this.audit.record(tx, { tenantId, userId: null, action: 'portal.sign_in', recordType: 'portal_account', recordId: account.id, after: { contact: mask(c.contact), ip } });
      return { token: `${tenantId}.${sessionId}.${secret}`, expires_at: expires.toISOString() };
    });
    if (!result) throw wrong();
    return result;
  }

  /** `Authorization: Portal <tenant>.<session>.<secret>`; staff tokens are never accepted here, nor these there. */
  async authenticate(header: string | undefined): Promise<PortalAuth> {
    const none = () => new UnauthorizedException({ code: 'portal_session_invalid', message: 'Sign in again' });
    const m = /^Portal ([0-9a-f-]{36})\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(header ?? '');
    if (!m) throw none();
    const [, tenantId, sessionId, secret] = m;
    return this.db.tx(tenantId, async (tx) => {
      const s = (await tx.query(
        `select s.account_id, s.secret_hash, s.expires_at, s.revoked_at, a.contact from portal_session s join portal_account a on a.id = s.account_id where s.id = $1`,
        [sessionId],
      )).rows[0];
      if (!s || s.revoked_at || new Date(s.expires_at) < new Date() || !timingSafeEqual(s.secret_hash, sha(secret))) throw none();
      await tx.query('update portal_session set last_seen_at = now() where id = $1', [sessionId]);
      return { tenantId, accountId: s.account_id, sessionId, contact: s.contact };
    });
  }

  signOut(a: PortalAuth) {
    return this.db.tx(a.tenantId, (tx) => tx.query('update portal_session set revoked_at = now() where id = $1', [a.sessionId]).then(() => undefined));
  }

  me(a: PortalAuth) {
    return this.db.tx(a.tenantId, async (tx) => {
      const t = (await tx.query('select name, currency from tenant limit 1')).rows[0];
      return { lab_name: t.name, currency: t.currency, contact: mask(a.contact), patients: await this.patientsOf(tx, a.contact) };
    });
  }

  /** POR-002: each order with the status of its tests, its report and its bill. Values appear only in the report. */
  orders(a: PortalAuth) {
    return this.db.tx(a.tenantId, async (tx) => {
      const ids = (await this.patientsOf(tx, a.contact)).map((p) => p.id);
      const { rows } = await tx.query(
        `select o.id, o.order_no, o.patient_id, o.status, o.created_at, b.name as branch_name,
                (select json_agg(json_build_object('test_name', i.test_name, 'status',
                   case when i.cancelled then 'cancelled'
                        when exists (select 1 from result r where r.order_item_id = i.id)
                         and not exists (select 1 from result r where r.order_item_id = i.id and r.status <> 'authorized') then 'authorized'
                        when exists (select 1 from specimen_item si join specimen s on s.id = si.specimen_id
                                      where si.order_item_id = i.id and s.status = 'to_collect') then 'registered'
                        else 'in_process' end) order by i.test_name)
                   from order_item i where i.order_id = o.id) as tests,
                (select json_build_object('id', r.id, 'status', r.status, 'n', r.current_n, 'issued_at', v.issued_at)
                   from report r join report_version v on v.report_id = r.id and v.n = r.current_n where r.order_id = o.id) as report,
                (select json_build_object('id', i.id, 'invoice_no', i.invoice_no, 'currency', i.currency, 'total_minor', i.total_minor,
                        'balance_minor', i.total_minor - coalesce((select sum(amount_minor) from credit_note where invoice_id = i.id), 0)
                          - coalesce((select sum(amount_minor) from payment where invoice_id = i.id), 0)
                          + coalesce((select sum(amount_minor) from refund where invoice_id = i.id), 0))
                   from invoice i where i.order_id = o.id) as invoice
           from lab_order o join branch b on b.id = o.branch_id where o.patient_id = any($1) order by o.created_at desc limit 100`,
        [ids],
      );
      return { items: rows.map((r) => ({ ...r, tests: (r.tests ?? []).map((x: { test_name: string; status: string }) => ({ ...x, status: publicStatus(x.status) })) })) };
    });
  }

  /** POR-002/003: a short-lived link with a random 128-bit token, for a report of one of the account's patients. */
  reportLink(a: PortalAuth, reportId: string) {
    return this.db.tx(a.tenantId, async (tx) => {
      const ids = (await this.patientsOf(tx, a.contact)).map((p) => p.id);
      const r = (await tx.query('select r.id from report r join lab_order o on o.id = r.order_id where r.id = $1 and o.patient_id = any($2)', [reportId, ids])).rows[0];
      // Not "forbidden": a report of someone else looks exactly like one that does not exist.
      if (!r) throw new NotFoundException({ code: 'not_found', message: 'Report not found' });
      const url = await this.notifications.reportLink(tx, a.tenantId, reportId, { accountId: a.accountId }, LINK_MINUTES);
      await this.audit.record(tx, { tenantId: a.tenantId, userId: null, action: 'portal.report_link', recordType: 'report', recordId: reportId, after: { account_id: a.accountId } });
      return { url, expires_in: LINK_MINUTES * 60 };
    });
  }

  /** The newest version of the report behind a link. Expired, unknown and malformed tokens look the same. */
  async reportFile(token: string): Promise<{ pdf: Buffer; name: string }> {
    const gone = () => new NotFoundException({ code: 'link_invalid', message: 'This link is invalid or has expired' });
    if (!/^[A-Za-z0-9_-]{22}$/.test(token ?? '')) throw gone();
    const hit = (await this.db.pool.query('select * from app_report_link($1)', [tokenHash(token)])).rows[0];
    if (!hit || new Date(hit.expires_at) < new Date()) throw gone();
    return this.db.tx(hit.tenant_id, async (tx) => {
      const v = (await tx.query(
        `select v.pdf, v.n, v.status, o.order_no from report r join report_version v on v.report_id = r.id and v.n = r.current_n join lab_order o on o.id = r.order_id
          where r.id = $1`,
        [hit.report_id],
      )).rows[0];
      if (!v) throw gone();
      await this.audit.record(tx, { tenantId: hit.tenant_id, userId: null, action: 'portal.report_download', recordType: 'report', recordId: hit.report_id, after: { n: v.n } });
      return { pdf: v.pdf as Buffer, name: `report-${v.order_no}-v${v.n}.pdf` };
    });
  }

  invoices(a: PortalAuth) {
    return this.db.tx(a.tenantId, async (tx) => {
      const ids = (await this.patientsOf(tx, a.contact)).map((p) => p.id);
      const { rows } = await tx.query(
        `select i.id, i.invoice_no, i.currency, i.total_minor::bigint as total_minor, i.created_at, o.order_no, o.patient_id,
                (select json_agg(json_build_object('description', l.description, 'amount_minor', l.line_total_minor) order by l.sort) from invoice_line l where l.invoice_id = i.id) as lines,
                (select json_agg(json_build_object('receipt_no', p.receipt_no, 'method', p.method, 'amount_minor', p.amount_minor, 'received_at', p.received_at) order by p.received_at)
                   from payment p where p.invoice_id = i.id) as payments,
                coalesce((select sum(amount_minor) from credit_note where invoice_id = i.id), 0)::bigint as credited_minor,
                coalesce((select sum(amount_minor) from refund where invoice_id = i.id), 0)::bigint as refunded_minor
           from invoice i join lab_order o on o.id = i.order_id where o.patient_id = any($1) order by i.created_at desc limit 100`,
        [ids],
      );
      return {
        items: rows.map((r) => {
          const paid = (r.payments ?? []).reduce((s: number, p: { amount_minor: number }) => s + Number(p.amount_minor), 0);
          return { ...r, total_minor: Number(r.total_minor), paid_minor: paid, balance_minor: Number(r.total_minor) - Number(r.credited_minor) - paid + Number(r.refunded_minor) };
        }),
      };
    });
  }

  // ------------------------------------------------------------------ booking

  /** What a patient may book, by name, with how to prepare. */
  async tests(a: PortalAuth) {
    const doc = (await this.catalog.current(a.tenantId)).doc;
    return {
      items: [
        ...doc.profiles.map((p) => ({ code: p.code, name: p.name, kind: 'panel', instructions: null as string | null })),
        ...doc.tests.filter((t) => t.status === 'active').map((t) => ({ code: t.code, name: t.name, kind: 'test', instructions: t.instructions ?? null })),
      ].sort((x, y) => x.name.localeCompare(y.name)),
    };
  }

  /** Slots at the patient's own branch, from the cloud's copy of its schedule and bookings. */
  async availability(a: PortalAuth, patientId: string, date: string) {
    const p = await this.ownPatient(a, patientId);
    return { branch_id: p.branch_id, branch_name: p.branch_name, ...(await this.appointments.availability(a.tenantId, p.branch_id, date, 'branch')) };
  }

  /**
   * The request is copied to the branch server, which books it against the real
   * capacity there; until then it shows as requested.
   */
  async book(a: PortalAuth, b: { patient_id: string; starts_at: string; tests: string[]; notes?: string }) {
    const p = await this.ownPatient(a, b.patient_id);
    const start = new Date(b.starts_at);
    if (Number.isNaN(start.getTime()) || start.getTime() < Date.now() + 30 * 60_000) {
      throw new BadRequestException({ code: 'invalid_time', message: 'Choose a time at least 30 minutes from now' });
    }
    const tests = [...new Set((b.tests ?? []).map((t) => String(t).trim().toUpperCase()).filter(Boolean))];
    if (!tests.length || tests.length > 20) throw new BadRequestException({ code: 'no_tests', message: 'Choose between 1 and 20 tests' });
    const doc = (await this.catalog.current(a.tenantId)).doc;
    const known = new Set([...doc.tests.filter((t) => t.status === 'active').map((t) => t.code), ...doc.profiles.map((x) => x.code)]);
    const unknown = tests.filter((t) => !known.has(t));
    if (unknown.length) throw new BadRequestException({ code: 'unknown_test', message: `Not offered: ${unknown.join(', ')}` });
    const day = await this.db.tx(a.tenantId, async (tx) => (await tx.query(
      `select to_char($1::timestamptz at time zone coalesce(b.timezone, t.timezone), 'YYYY-MM-DD') as d from branch b join tenant t on t.id = b.tenant_id where b.id = $2`,
      [start.toISOString(), p.branch_id],
    )).rows[0].d as string);
    const slots = (await this.appointments.availability(a.tenantId, p.branch_id, day, 'branch')).slots;
    const slot = slots.find((s) => Date.parse(s.starts_at) === start.getTime());
    if (!slot) throw new ConflictException({ code: 'not_a_slot', message: 'That time is not bookable' });
    if (slot.free <= 0) throw new ConflictException({ code: 'slot_full', message: 'That time is full' });
    return this.db.tx(a.tenantId, async (tx) => {
      const open = (await tx.query(
        `select count(*)::int as n from booking_request r where r.account_id = $1 and r.starts_at > now()
            and not exists (select 1 from appointment x where x.booking_request_id = r.id and x.status in ('cancelled', 'no_show', 'completed'))`,
        [a.accountId],
      )).rows[0].n;
      if (open >= 5) throw new ConflictException({ code: 'too_many_bookings', message: 'You already have 5 upcoming bookings' });
      const id = newId();
      await tx.query(
        `insert into booking_request (id, tenant_id, branch_id, account_id, patient_id, starts_at, tests, notes, version, created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,1,now())`,
        [id, a.tenantId, p.branch_id, a.accountId, p.id, slot.starts_at, tests, b.notes?.trim().slice(0, 300) || null],
      );
      await this.reference.publish(tx, a.tenantId, 'booking_request', id);
      await this.audit.record(tx, { tenantId: a.tenantId, userId: null, action: 'portal.book', recordType: 'booking_request', recordId: id, after: { starts_at: slot.starts_at, tests } });
      return { id, status: 'requested', starts_at: slot.starts_at };
    });
  }

  bookings(a: PortalAuth) {
    return this.db.tx(a.tenantId, async (tx) => {
      const ids = (await this.patientsOf(tx, a.contact)).map((p) => p.id);
      const { rows } = await tx.query(
        `select coalesce(x.id, r.id) as id, coalesce(x.starts_at, r.starts_at) as starts_at, coalesce(x.tests, r.tests) as tests, x.kind,
                coalesce(x.status, 'requested') as status, x.status_reason, coalesce(x.patient_id, r.patient_id) as patient_id, b.name as branch_name
           from booking_request r full join (select * from appointment where patient_id = any($1) and starts_at > now() - interval '1 day') x on x.booking_request_id = r.id
           join branch b on b.id = coalesce(x.branch_id, r.branch_id)
          where (r.id is null or r.patient_id = any($1)) and coalesce(x.starts_at, r.starts_at) > now() - interval '1 day'
          order by 2`,
        [ids],
      );
      return { items: rows };
    });
  }

  // ------------------------------------------------------------------ preferences (NTF-005)

  async preferences(a: PortalAuth) {
    return this.db.tx(a.tenantId, async (tx) => {
      const ids = (await this.patientsOf(tx, a.contact)).map((p) => p.id);
      const { rows } = await tx.query('select patient_id, language, opt_out from patient_preference where patient_id = any($1)', [ids]);
      return { items: ids.map((id) => rows.find((r) => r.patient_id === id) ?? { patient_id: id, language: 'en', opt_out: [] }) };
    });
  }

  async setPreferences(a: PortalAuth, patientId: string, p: { language: string; opt_out: string[] }) {
    await this.ownPatient(a, patientId);
    if (!['en', 'ur'].includes(p.language) || !p.opt_out.every((c) => CHANNELS.includes(c))) throw new BadRequestException({ code: 'invalid_preference', message: 'Unknown language or channel' });
    return this.db.tx(a.tenantId, async (tx) => {
      await tx.query(
        `insert into patient_preference (tenant_id, patient_id, language, opt_out, updated_at) values ($1,$2,$3,$4,now())
         on conflict (tenant_id, patient_id) do update set language = excluded.language, opt_out = excluded.opt_out, updated_at = now()`,
        [a.tenantId, patientId, p.language, [...new Set(p.opt_out)]],
      );
      await this.audit.record(tx, { tenantId: a.tenantId, userId: null, action: 'portal.preferences', recordType: 'patient', recordId: patientId, after: p });
      return { patient_id: patientId, language: p.language, opt_out: [...new Set(p.opt_out)] };
    });
  }

  // ---------------------------------------------------------------------------

  /** POR-001: the patients whose record carries this verified contact. Merged records are left out. */
  private async patientsOf(tx: Tx, contact: string) {
    const { rows } = await tx.query(
      `select p.id, p.mrn, p.given_name, p.family_name, p.sex, to_char(p.birth_date, 'YYYY-MM-DD') as birth_date, p.branch_id, b.name as branch_name
         from (select *, regexp_replace(coalesce(phone, ''), '\\D', '', 'g') as d from patient) p join branch b on b.id = p.branch_id
        where p.merged_into is null and (${PHONE_SQL} = $1 or lower(p.email) = $1)
        order by p.given_name`,
      [contact],
    );
    return rows.map(({ d: _d, ...r }) => r);
  }

  private async ownPatient(a: PortalAuth, patientId: string) {
    const p = await this.db.tx(a.tenantId, async (tx) => (await this.patientsOf(tx, a.contact)).find((x) => x.id === patientId));
    if (!p) throw new ForbiddenException({ code: 'not_your_patient', message: 'That patient is not linked to your sign-in' });
    return p;
  }

  private codeHash(tenantId: string, contact: string, code: string): string {
    return createHash('sha256').update(`${tenantId}:${contact}:${code}`).digest('hex');
  }
}

/** Patients see where their test is, in plain words; internal states stay internal. */
function publicStatus(s: string): string {
  if (s === 'cancelled') return 'Cancelled';
  if (['authorized', 'reported'].includes(s)) return 'Ready';
  if (s === 'registered') return 'Sample to be collected';
  return 'In the laboratory';
}
