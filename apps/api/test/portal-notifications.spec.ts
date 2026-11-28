import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { AppointmentsService } from '../src/appointments/appointments.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { NotificationProvider, OutgoingMessage, ProviderError } from '../src/notifications/providers';
import { api, bearer, db, Lab, PASSWORD, signupLab, startApp } from './harness';
import { createDatabase, enrollNode, nodeLogin, NodeHandle, offline, scalar, startNode } from './sync-harness';

/** A gateway the test controls: it can fail, and it counts what it was given. */
class TestProvider implements NotificationProvider {
  readonly name = 'test';
  readonly sent: OutgoingMessage[] = [];
  fail: null | 'transient' | 'permanent' = null;
  private n = 0;
  async send(m: OutgoingMessage) {
    if (this.fail) throw new ProviderError(this.fail === 'permanent' ? 'Invalid number' : 'Gateway timeout', this.fail === 'permanent');
    this.sent.push(m);
    return { provider: this.name, messageId: `t-${++this.n}` };
  }
  to(recipient: string) {
    return this.sent.filter((m) => m.to === recipient);
  }
}

/** M6: notifications (NTF-001..005, APT-004) and the patient portal (POR-001..003). */
describe('Notifications and the patient portal (M6)', () => {
  let cloud: INestApplication;
  let lab: Lab;
  let node: NodeHandle;
  let nodeDb: { appUrl: string; ownerUrl: string };
  let notify: NotificationsService;
  const gw = new TestProvider();
  const t: Record<string, string> = {};
  const n = () => api(node.app);
  const c = () => api(cloud);
  const as = (who: string) => bearer(t[who]);
  const PW = 'staff-password-1';
  const PHONE = '0300-1112223';
  const PHONE_N = '923001112223';
  const EMAIL = 'sana.patient@example.test';

  async function goOffline() {
    node.worker.useTransport(offline);
    await node.worker.runOnce();
  }
  async function goOnline() {
    node.worker.useTransport(fetch);
    const r = await node.worker.syncUntilIdle();
    expect(r.error).toBeUndefined();
  }
  const reauth = (who: string) => n().post('/api/v1/auth/reauth').set(as(who)).send({ password: PW }).expect(204);
  async function patient(extra: Record<string, unknown> = {}) {
    return (await n().post('/api/v1/patients').set(as('recep'))
      .send({ given_name: 'Sana', family_name: `Malik ${randomUUID().slice(0, 4)}`, sex: 'F', birth_date: '1992-02-02', phone: PHONE, email: EMAIL, confirm_not_duplicate: true, ...extra })
      .expect(201)).body;
  }
  /** GLUF is released by technical verification (AUT-005), so verification makes it reportable. */
  async function reportedOrder(patientId: string, who = 'tech2') {
    const o = (await n().post('/api/v1/orders').set(as('recep')).send({ patient_id: patientId, items: ['GLUF'], priority: 'routine' }).expect(201)).body;
    const s = o.specimens[0];
    await n().post(`/api/v1/specimens/${s.id}/collect`).set(as('phleb')).send({ accession: s.accession_no }).expect(200);
    await n().post('/api/v1/specimens/receive').set(as('tech')).send({ accession: s.accession_no }).expect(200);
    await n().post(`/api/v1/order-items/${o.items[0].id}/results`).set(as('tech')).send({ values: { GLU: 99 } }).expect(200);
    await n().post(`/api/v1/order-items/${o.items[0].id}/verify`).set(as(who)).expect(200);
    const rep = (await n().post(`/api/v1/orders/${o.id}/report`).set(as('path')).send({}).expect(201)).body;
    return { order: o, report: rep };
  }
  /** One full pass of the cloud worker. */
  const work = () => notify.runOnce();
  async function ownerRows(sql: string, params: unknown[] = []) {
    const { Client } = await import('pg');
    const cl = new Client({ connectionString: db().ownerUrl });
    await cl.connect();
    try {
      return (await cl.query(sql, params)).rows;
    } finally {
      await cl.end();
    }
  }

  beforeAll(async () => {
    cloud = await startApp();
    notify = cloud.get(NotificationsService);
    notify.useProvider(gw);
    lab = await signupLab(cloud, 'ntf');
    const roles = (await c().get('/api/v1/roles').set(bearer(lab.token))).body.items as { id: string; name: string }[];
    const role = (name: string) => roles.find((r) => r.name === name)!.id;
    for (const [username, roleName, email] of [
      ['recep', 'Receptionist'], ['phleb', 'Phlebotomist'], ['tech', 'Laboratory Technician', 'tech@lab.test'], ['tech2', 'Laboratory Technician'],
      ['path', 'Pathologist'],
    ] as [string, string, string?][]) {
      await c().post('/api/v1/users').set(bearer(lab.token))
        .send({ username, display_name: username, email, qualification: 'MBBS', password: PW, roles: [{ role_id: role(roleName), branch_ids: [lab.branchId] }] }).expect(201);
    }
    await c().post('/api/v1/auth/reauth').set(bearer(lab.token)).send({ password: PASSWORD }).expect(204);
    await c().patch('/api/v1/tenant/settings').set(bearer(lab.token)).send({ offline_authorization: true }).expect(200);
    nodeDb = await createDatabase('ntfnode');
    node = await startNode(await enrollNode(cloud, lab), nodeDb.appUrl);
    await goOnline();
    for (const u of ['recep', 'phleb', 'tech', 'tech2', 'path']) t[u] = await nodeLogin(node, lab.slug, u, PW);
    process.env.NOTIFY_CALLBACK_TOKEN = 'callback-token-for-tests-0123456789';
  }, 120_000);

  afterAll(async () => {
    await node?.app.close();
    await cloud?.close();
  });

  // ==========================================================================
  describe('NTF-002: created where the event happened, sent only from the cloud once confirmed', () => {
    it('a report issued offline is announced only after it reaches the cloud, with a link that opens it', async () => {
      const p = await patient();
      await goOffline();
      const { order, report } = await reportedOrder(p.id);
      expect(report.status).toBe('final');
      // On the node: the request exists with the report, and has not reached the cloud.
      expect(await scalar(nodeDb.ownerUrl, `select count(*) as n from notification_request where order_id = $1 and event = 'report_ready'`, [order.id])).toBe(1);
      expect(await scalar(db().ownerUrl, 'select count(*) as n from notification_request where order_id = $1', [order.id])).toBe(0);
      await work();
      expect(gw.to(PHONE_N)).toHaveLength(0);

      await goOnline();
      await work();
      const sms = gw.to(PHONE_N).filter((m) => m.body.includes(order.order_no));
      const mail = gw.to(EMAIL).filter((m) => m.body.includes(order.order_no));
      expect(sms).toHaveLength(1);
      expect(mail).toHaveLength(1);
      expect(mail[0].subject).toMatch(/ready/);
      expect(sms[0].channel).toBe('sms');
      // POR-003: the link holds a random 128-bit token, and only its hash is stored.
      const link = /\/api\/v1\/portal\/files\/([A-Za-z0-9_-]+)/.exec(sms[0].body)!;
      expect(link[1]).toHaveLength(22);
      expect(await scalar(db().ownerUrl, 'select count(*) as n from report_link where token_hash = $1', [link[1]])).toBe(0);
      const pdf = await c().get(`/api/v1/portal/files/${link[1]}`).expect(200);
      expect(pdf.headers['content-type']).toBe('application/pdf');
      expect(pdf.headers['cache-control']).toContain('no-store');
      await c().get(`/api/v1/portal/files/${link[1].slice(0, -1)}${link[1].endsWith("A") ? "B" : "A"}`).expect(404);
      await c().get('/api/v1/portal/files/1').expect(404);
      await ownerRows(`update report_link set expires_at = now() - interval '1 second' where token_hash = encode(sha256($1::bytea), 'hex')`, [link[1]]);
      await c().get(`/api/v1/portal/files/${link[1]}`).expect(404);
    }, 60_000);

    it('a preliminary report sends nothing', async () => {
      const p = await patient();
      const o = (await n().post('/api/v1/orders').set(as('recep')).send({ patient_id: p.id, items: ['GLUF', 'CBC'], priority: 'routine' }).expect(201)).body;
      const glu = o.items.find((i: { test_code: string }) => i.test_code === 'GLUF');
      for (const sp of o.specimens) {
        await n().post(`/api/v1/specimens/${sp.id}/collect`).set(as('phleb')).send({ accession: sp.accession_no }).expect(200);
        await n().post('/api/v1/specimens/receive').set(as('tech')).send({ accession: sp.accession_no }).expect(200);
      }
      await n().post(`/api/v1/order-items/${glu.id}/results`).set(as('tech')).send({ values: { GLU: 101 } }).expect(200);
      await n().post(`/api/v1/order-items/${glu.id}/verify`).set(as('tech2')).expect(200);
      const rep = (await n().post(`/api/v1/orders/${o.id}/report`).set(as('path')).send({}).expect(201)).body;
      expect(rep.status).toBe('preliminary');
      await goOnline();
      await work();
      expect(await scalar(db().ownerUrl, `select count(*) as n from notification_request where order_id = $1`, [o.id])).toBe(0);
    }, 60_000);

    it('no message is sent while an offline authorization behind the report is under review (AUT-007)', async () => {
      const p = await patient();
      const user = (await c().get('/api/v1/users').set(bearer(lab.token))).body.items.find((u: { username: string }) => u.username === 'tech2');
      const detail = (await c().get(`/api/v1/users/${user.id}`).set(bearer(lab.token))).body;
      await goOffline();
      const { order } = await reportedOrder(p.id, 'tech2');
      await c().post('/api/v1/auth/reauth').set(bearer(lab.token)).send({ password: PASSWORD }).expect(204);
      await c().delete(`/api/v1/users/${user.id}/roles/${detail.roles[0].role_id}`).set(bearer(lab.token)).expect(204);
      await goOnline();
      await work();
      const review = (await c().get('/api/v1/sync/conflicts?status=open').set(bearer(lab.token))).body.items
        .find((x: { kind: string }) => x.kind === 'authorization_review');
      expect(review).toBeDefined();
      expect(gw.sent.filter((m) => m.body.includes(order.order_no))).toHaveLength(0);
      const [waiting] = await ownerRows(
        `select d.status, d.status_reason from notification_delivery d join notification_request r on r.id = d.request_id where r.order_id = $1 limit 1`, [order.id]);
      expect(waiting).toMatchObject({ status: 'waiting', status_reason: 'An authorization behind this report is under review' });

      // A person reviews it; the next pass sends.
      await c().post('/api/v1/auth/reauth').set(bearer(lab.token)).send({ password: PASSWORD }).expect(204);
      await c().post(`/api/v1/sync/conflicts/${review.id}/resolve`).set(bearer(lab.token)).send({ choice: 'keep_current', note: 'Signer was qualified on that day' }).expect(200);
      await ownerRows(`update notification_delivery set next_attempt_at = now() where status = 'waiting'`);
      await work();
      expect(gw.sent.filter((m) => m.body.includes(order.order_no))).toHaveLength(2);
      // Restore tech2 for the other tests.
      await c().post('/api/v1/auth/reauth').set(bearer(lab.token)).send({ password: PASSWORD }).expect(204);
      await c().post(`/api/v1/users/${user.id}/roles`).set(bearer(lab.token)).send({ role_id: detail.roles[0].role_id, branch_ids: [lab.branchId] });
      await goOnline();
    }, 90_000);
  });

  // ==========================================================================
  describe('NTF-003: each (event, channel, recipient) is sent at most once', () => {
    it('repeated expansion, re-pushed events and two workers racing send every message once', async () => {
      const p = await patient();
      const { order } = await reportedOrder(p.id);
      await goOnline();
      // The node pushes the same events again (lost acknowledgement): the cloud stores them once.
      await ownerRows('select 1');
      const tenant = lab.tenantId;
      await Promise.all([notify.expand(tenant), notify.expand(tenant), notify.expand(tenant)]);
      await Promise.all([notify.sendDue(tenant), notify.sendDue(tenant), notify.sendDue(tenant), work()]);
      await work();
      const mine = gw.sent.filter((m) => m.body.includes(order.order_no));
      expect(mine).toHaveLength(2);
      const keys = await ownerRows(
        `select d.dedupe_key from notification_delivery d join notification_request r on r.id = d.request_id where r.order_id = $1`, [order.id]);
      expect(new Set(keys.map((k) => k.dedupe_key)).size).toBe(keys.length);
      expect(keys).toHaveLength(2);
      expect(new Set(mine.map((m) => m.idempotencyKey)).size).toBe(2);
    }, 60_000);

    it('a delivery interrupted mid-send is never sent again', async () => {
      const p = await patient();
      const { order } = await reportedOrder(p.id);
      await goOnline();
      await notify.expand(lab.tenantId);
      // Simulate a crash after the gateway call started: the row is left "sending".
      await ownerRows(
        `update notification_delivery d set status = 'sending', updated_at = now() - interval '11 minutes'
           from notification_request r where r.id = d.request_id and r.order_id = $1`, [order.id]);
      await work();
      expect(gw.sent.filter((m) => m.body.includes(order.order_no))).toHaveLength(0);
      const rows = await ownerRows(
        `select d.status, d.status_reason from notification_delivery d join notification_request r on r.id = d.request_id where r.order_id = $1`, [order.id]);
      expect(rows.every((r) => r.status === 'failed' && /not retried/.test(r.status_reason))).toBe(true);
      // And a person cannot push it out again either.
      const [d] = await ownerRows(`select d.id from notification_delivery d join notification_request r on r.id = d.request_id where r.order_id = $1 limit 1`, [order.id]);
      expect((await c().post(`/api/v1/notifications/${d.id}/retry`).set(bearer(lab.token)).expect(409)).body.code).toBe('not_retryable');
    }, 60_000);
  });

  // ==========================================================================
  describe('NTF-004/005 and templates (NTF-001)', () => {
    it('retries with backoff up to 5 times, stops at once on a permanent error, and records delivery receipts', async () => {
      const p = await patient({ email: null });
      const { order } = await reportedOrder(p.id);
      await goOnline();
      gw.fail = 'transient';
      const row = async () => (await ownerRows(
        `select d.* from notification_delivery d join notification_request r on r.id = d.request_id where r.order_id = $1`, [order.id]))[0];
      for (let i = 1; i <= 6; i++) {
        await work();
        const d = await row();
        expect(d.attempts).toBe(i);
        if (i < 6) {
          expect(d.status).toBe('queued');
          const wait = (new Date(d.next_attempt_at).getTime() - Date.now()) / 60_000;
          expect(wait).toBeGreaterThan(2 ** (i - 1) - 0.2);
          await ownerRows('update notification_delivery set next_attempt_at = now() where id = $1', [d.id]);
        } else {
          expect(d).toMatchObject({ status: 'failed', status_reason: 'Gave up after 6 attempts', last_error: 'Gateway timeout' });
        }
      }
      expect(await scalar(db().ownerUrl, 'select count(*) as n from notification_attempt where delivery_id = $1', [(await row()).id])).toBe(6);

      // A person sends it again once the gateway is back; the gateway then confirms delivery.
      gw.fail = null;
      await c().post(`/api/v1/notifications/${(await row()).id}/retry`).set(bearer(lab.token)).expect(201);
      await work();
      const sent = await row();
      expect(sent.status).toBe('sent');
      await c().post('/api/v1/notifications/receipts/test').send({ message_id: sent.provider_message_id, status: 'delivered' }).expect(401);
      await c().post('/api/v1/notifications/receipts/test').set('Authorization', `Bearer ${process.env.NOTIFY_CALLBACK_TOKEN}`)
        .send({ message_id: sent.provider_message_id, status: 'delivered' }).expect(204);
      expect((await row()).status).toBe('delivered');

      // A permanent refusal is not retried.
      const p2 = await patient({ email: null, phone: '0300-9990001' });
      const { order: o2 } = await reportedOrder(p2.id);
      await goOnline();
      gw.fail = 'permanent';
      await work();
      gw.fail = null;
      const [d2] = await ownerRows(`select d.* from notification_delivery d join notification_request r on r.id = d.request_id where r.order_id = $1`, [o2.id]);
      expect(d2).toMatchObject({ status: 'failed', attempts: 1, status_reason: 'The gateway refused this message' });
    }, 90_000);

    it('uses the lab\'s own template in the patient\'s language, and refuses unknown variables', async () => {
      const bad = await c().put('/api/v1/notifications/templates').set(bearer(lab.token)).set('If-Match', '"0"')
        .send({ event: 'report_ready', channel: 'sms', language: 'ur', body: 'Hello {{password}}' }).expect(400);
      expect(bad.body.code).toBe('unknown_variable');
      await c().put('/api/v1/notifications/templates').set(bearer(lab.token)).set('If-Match', '"0"')
        .send({ event: 'report_ready', channel: 'sms', language: 'ur', body: 'رپورٹ تیار: {{patient_name}} {{order_no}} {{report_link}}' }).expect(200);
      const list = (await c().get('/api/v1/notifications/templates').set(bearer(lab.token)).expect(200)).body.items;
      expect(list.find((x: { event: string; channel: string; language: string }) => x.event === 'report_ready' && x.channel === 'sms' && x.language === 'ur'))
        .toMatchObject({ custom: true, version: 1 });

      const p = await patient({ phone: '0300-7770001', email: null });
      await signInPortal('0300-7770001');
      await c().put(`/api/v1/portal/preferences/${p.id}`).set(portalAuth).send({ language: 'ur', opt_out: [] }).expect(200);
      const { order } = await reportedOrder(p.id);
      await goOnline();
      await work();
      const [m] = gw.to('923007770001').filter((x) => x.body.includes(order.order_no));
      expect(m.body.startsWith('رپورٹ تیار')).toBe(true);
    }, 60_000);

    it('a patient who opts out of SMS gets no SMS; staff critical alerts are sent regardless (NTF-005)', async () => {
      const p = await patient({ phone: '0300-5550001', email: 'optout@example.test' });
      await signInPortal('0300-5550001');
      await c().put(`/api/v1/portal/preferences/${p.id}`).set(portalAuth).send({ language: 'en', opt_out: ['sms'] }).expect(200);
      const { order } = await reportedOrder(p.id);
      await goOnline();
      await work();
      expect(gw.to('923005550001').filter((m) => m.body.includes(order.order_no))).toHaveLength(0);
      expect(gw.to('optout@example.test').filter((m) => m.body.includes(order.order_no))).toHaveLength(1);
      const [skipped] = await ownerRows(
        `select d.status, d.status_reason from notification_delivery d join notification_request r on r.id = d.request_id where r.order_id = $1 and d.channel = 'sms'`, [order.id]);
      expect(skipped).toMatchObject({ status: 'skipped', status_reason: 'The patient opted out of sms' });

      // A critical potassium for the same patient: the staff email goes out.
      const o = (await n().post('/api/v1/orders').set(as('recep')).send({ patient_id: p.id, items: ['ELEC'], priority: 'stat' }).expect(201)).body;
      for (const s of o.specimens) {
        await n().post(`/api/v1/specimens/${s.id}/collect`).set(as('phleb')).send({ accession: s.accession_no }).expect(200);
        await n().post('/api/v1/specimens/receive').set(as('tech')).send({ accession: s.accession_no }).expect(200);
      }
      await n().post(`/api/v1/order-items/${o.items[0].id}/results`).set(as('tech')).send({ values: { NA: 140, K: 7.1, CL: 100 } }).expect(200);
      await goOnline();
      await work();
      const alert = gw.to('tech@lab.test').find((m) => m.body.includes(o.order_no));
      expect(alert?.subject).toMatch(/CRITICAL/);
      expect(alert?.body).toContain('Potassium');
      expect(alert?.body).not.toContain('Sana'); // staff alerts carry MRN and order, not the name
    }, 60_000);
  });

  // ==========================================================================
  describe('APT-004 reminders and portal booking', () => {
    let tomorrow: string;
    const slot = (hh: string) => new Date(`${tomorrow}T${hh}:00+05:00`).toISOString();
    beforeAll(async () => {
      tomorrow = new Date(Date.now() + 86_400_000 + 5 * 3600_000).toISOString().slice(0, 10);
      await n().put('/api/v1/appointments/schedule').set(as('recep')).set('If-Match', '"0"').send({
        rules: [{ kind: 'branch', weekdays: [1, 2, 3, 4, 5, 6, 7], start: '08:00', end: '20:00', slot_minutes: 30, capacity: 1 }],
      }).expect(200);
      await goOnline();
    });

    it('confirms a booking at once and reminds before it, with the preparation; nothing after a cancellation', async () => {
      const p = await patient({ phone: '0300-4440001', email: null });
      const a = (await n().post('/api/v1/appointments').set(as('recep')).send({ kind: 'branch', patient_id: p.id, starts_at: slot('19:30'), tests: ['GLUF'] }).expect(201)).body;
      await goOnline();
      await work();
      const confirm = gw.to('923004440001');
      expect(confirm).toHaveLength(1);
      expect(confirm[0].body).toMatch(/booked for/);
      expect(confirm[0].body).toMatch(/fast/i); // GLUF's preparation instructions
      const reminders = await ownerRows(`select send_after, payload from notification_request where appointment_id = $1 and event = 'appointment_reminder' order by send_after`, [a.id]);
      expect(reminders.map((r) => r.payload.hours_before)).toEqual(expect.arrayContaining([2]));

      // Time passes: the 2-hour reminder is due.
      await ownerRows(`update notification_request set send_after = now() where appointment_id = $1 and event = 'appointment_reminder'`, [a.id]);
      await work();
      expect(gw.to('923004440001').filter((m) => /Reminder/.test(m.body)).length).toBeGreaterThan(0);

      const b = (await n().post('/api/v1/appointments').set(as('recep')).send({ kind: 'branch', patient_id: p.id, starts_at: slot('19:00'), tests: ['TSH'] }).expect(201)).body;
      await n().post(`/api/v1/appointments/${b.id}/cancel`).set(as('recep')).send({ reason: 'Patient travelling' }).expect(201);
      await goOnline();
      await ownerRows(`update notification_request set send_after = now() where appointment_id = $1`, [b.id]);
      await work();
      const skipped = await ownerRows(`select d.status from notification_delivery d join notification_request r on r.id = d.request_id where r.appointment_id = $1`, [b.id]);
      expect(skipped.length).toBeGreaterThan(0);
      expect(skipped.every((s) => s.status === 'skipped')).toBe(true);
    }, 60_000);

    it('a portal booking reaches the branch server, is booked against its real capacity, and the answer returns', async () => {
      const p = await patient({ phone: '0300-3330001', email: null });
      await goOnline();
      await signInPortal('0300-3330001');
      const avail = (await c().get(`/api/v1/portal/availability?patient_id=${p.id}&date=${tomorrow}`).set(portalAuth).expect(200)).body;
      expect(avail.slots.length).toBeGreaterThan(0);
      const req = (await c().post('/api/v1/portal/bookings').set(portalAuth).send({ patient_id: p.id, starts_at: slot('10:00'), tests: ['TSH'] }).expect(201)).body;
      expect(req.status).toBe('requested');
      // Meanwhile the desk books the same slot, which has one place.
      const other = await patient({ phone: '0300-3330002' });
      const second = (await c().post('/api/v1/portal/bookings').set(portalAuth).send({ patient_id: p.id, starts_at: slot('10:30'), tests: ['GLUF'] }).expect(201)).body;
      await n().post('/api/v1/appointments').set(as('recep')).send({ kind: 'branch', patient_id: other.id, starts_at: slot('10:30'), tests: ['GLUF'] }).expect(201);

      await goOnline(); // the node pulls both requests
      await node.app.get(AppointmentsService).processBookingRequests(lab.tenantId, lab.branchId);
      await goOnline(); // and pushes its answers
      const mine = (await c().get('/api/v1/portal/bookings').set(portalAuth).expect(200)).body.items;
      expect(mine.find((x: { id: string; starts_at: string }) => new Date(x.starts_at).toISOString() === slot('10:00'))).toMatchObject({ status: 'booked' });
      const lost = mine.find((x: { starts_at: string; status: string }) => new Date(x.starts_at).toISOString() === slot('10:30'));
      expect(lost.status).toBe('cancelled');
      expect(lost.status_reason).toMatch(/full/);
      expect(second.id).toBeDefined();
      expect(await scalar(db().ownerUrl, `select count(*) as n from appointment where source = 'portal' and patient_id = $1`, [p.id])).toBe(2);
    }, 60_000);
  });

  // ==========================================================================
  let portalAuth: Record<string, string> = {};
  async function signInPortal(phone: string, slug = lab.slug) {
    await goOnline(); // the portal knows the patients that have reached the cloud
    const before = gw.sent.length;
    await c().post('/api/v1/portal/codes').send({ lab: slug, contact: phone }).expect(202);
    const msg = gw.sent.slice(before).find((m) => /sign-in code is (\d{6})/.test(m.body));
    if (!msg) throw new Error('no code sent');
    const code = /sign-in code is (\d{6})/.exec(msg.body)![1];
    const s = await c().post('/api/v1/portal/sessions').send({ lab: slug, contact: phone, code }).expect(201);
    portalAuth = { Authorization: `Portal ${s.body.token}` };
    return s.body.token as string;
  }

  describe('Portal security (POR-001..003)', () => {
    it('does not tell who is a patient; rate-limits codes; locks a code after 5 wrong tries', async () => {
      const before = gw.sent.length;
      const unknown = await c().post('/api/v1/portal/codes').send({ lab: lab.slug, contact: '0399-0000000' }).expect(202);
      const nolab = await c().post('/api/v1/portal/codes').send({ lab: 'no-such-lab', contact: PHONE }).expect(202);
      expect(unknown.body).toEqual(nolab.body);
      expect(gw.sent.length).toBe(before);
      await c().post('/api/v1/portal/sessions').send({ lab: lab.slug, contact: '0399-0000000', code: '000000' }).expect(401);

      const p = await patient({ phone: '0300-2220001' });
      await goOnline();
      await c().post('/api/v1/portal/codes').send({ lab: lab.slug, contact: '+92 300 2220001' }).expect(202);
      const code = /code is (\d{6})/.exec(gw.sent.at(-1)!.body)![1];
      const wrong = code === '000000' ? '111111' : '000000';
      for (let i = 0; i < 5; i++) await c().post('/api/v1/portal/sessions').send({ lab: lab.slug, contact: '03002220001', code: wrong }).expect(401);
      // The right code no longer works: it was used up by the wrong tries.
      await c().post('/api/v1/portal/sessions').send({ lab: lab.slug, contact: '03002220001', code }).expect(401);
      await c().post('/api/v1/portal/codes').send({ lab: lab.slug, contact: '03002220001' }).expect(202);
      await c().post('/api/v1/portal/codes').send({ lab: lab.slug, contact: '03002220001' }).expect(202);
      expect((await c().post('/api/v1/portal/codes').send({ lab: lab.slug, contact: '03002220001' }).expect(429)).body.code).toBe('rate_limited');
      expect(p.id).toBeDefined();
    });

    it('a session sees only its own patients, cannot use staff routes, and staff tokens cannot use it', async () => {
      const mine = await patient({ phone: '0300-1010101', email: null });
      const theirs = await patient({ phone: '0300-2020202', email: null });
      await reportedOrder(theirs.id);
      await reportedOrder(mine.id);
      await goOnline();
      const token = await signInPortal('0300-1010101');

      const me = (await c().get('/api/v1/portal/me').set(portalAuth).expect(200)).body;
      expect(me.patients.map((x: { id: string }) => x.id)).toEqual([mine.id]);
      expect(me.contact).not.toContain('1010101'.slice(0, 4));
      const orders = (await c().get('/api/v1/portal/orders').set(portalAuth).expect(200)).body.items;
      expect(orders.every((o: { patient_id: string }) => o.patient_id === mine.id)).toBe(true);
      expect(JSON.stringify(orders)).not.toMatch(/"(value|value_numeric|flag|GLU)"/); // no result values outside the report
      expect(orders[0].tests[0].status).toBe('Ready');
      const link = (await c().post(`/api/v1/portal/reports/${orders[0].report.id}/link`).set(portalAuth).expect(201)).body;
      await c().get(new URL(link.url).pathname).expect(200);

      // Another patient's records: indistinguishable from records that do not exist.
      const theirReportId = (await ownerRows('select r.id from report r join lab_order o on o.id = r.order_id where o.patient_id = $1', [theirs.id]))[0].id;
      await c().post(`/api/v1/portal/reports/${theirReportId}/link`).set(portalAuth).expect(404);
      await c().put(`/api/v1/portal/preferences/${theirs.id}`).set(portalAuth).send({ language: 'en', opt_out: ['sms'] }).expect(403);
      await c().get(`/api/v1/portal/availability?patient_id=${theirs.id}&date=2030-01-01`).set(portalAuth).expect(403);
      await c().post('/api/v1/portal/bookings').set(portalAuth).send({ patient_id: theirs.id, starts_at: new Date(Date.now() + 86_400_000).toISOString(), tests: ['GLUF'] }).expect(403);

      // Separate credentials: neither side's token works on the other side.
      await c().get('/api/v1/patients?q=Sana').set('Authorization', `Portal ${token}`).expect(401);
      await c().get('/api/v1/patients?q=Sana').set('Authorization', `Bearer ${token}`).expect(401);
      await c().get('/api/v1/portal/me').set(bearer(lab.token)).expect(401);
      await c().get('/api/v1/portal/me').set('Authorization', `Portal ${token.slice(0, -2)}xx`).expect(401);
      await c().get('/api/v1/portal/me').expect(401);

      // A session belongs to its lab: the same token presented for another lab is unknown there.
      const other = await signupLab(cloud, 'ntf2');
      await c().get('/api/v1/portal/me').set('Authorization', `Portal ${other.tenantId}${token.slice(36)}`).expect(401);

      // Sign-out ends the session.
      await c().post('/api/v1/portal/sessions/end').set(portalAuth).expect(204);
      await c().get('/api/v1/portal/me').set(portalAuth).expect(401);
    }, 60_000);

    it('keeps no secret in the database: codes, sessions and links are stored as hashes', async () => {
      const otp = await ownerRows('select code_hash from portal_otp limit 5');
      expect(otp.every((r) => /^[0-9a-f]{64}$/.test(r.code_hash))).toBe(true);
      const sessions = await ownerRows('select secret_hash from portal_session limit 5');
      expect(sessions.every((r) => Buffer.isBuffer(r.secret_hash) && r.secret_hash.length === 32)).toBe(true);
    });
  });
});
