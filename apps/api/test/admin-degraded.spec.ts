import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { api, bearer, Lab, PASSWORD, signupLab, startApp } from './harness';
import { createDatabase, enrollNode, nodeLogin, NodeHandle, offline, startNode } from './sync-harness';

/** Admin endpoints behind the new screens, and the server side of Degraded mode (SYN-041). */
describe('Administration and Degraded-mode replay', () => {
  let cloud: INestApplication;
  let lab: Lab;
  let node: NodeHandle;
  const t: Record<string, string> = {};
  const c = () => api(cloud);
  const n = () => api(node.app);
  const owner = () => bearer(lab.token);
  const reauth = () => c().post('/api/v1/auth/reauth').set(owner()).send({ password: PASSWORD }).expect(204);
  const PW = 'staff-password-1';

  beforeAll(async () => {
    cloud = await startApp();
    lab = await signupLab(cloud, 'adm');
    const roles = (await c().get('/api/v1/roles').set(owner())).body.items as { id: string; name: string }[];
    for (const [u, r] of [['recep', 'Receptionist'], ['phleb', 'Phlebotomist']]) {
      await c().post('/api/v1/users').set(owner())
        .send({ username: u, display_name: u, password: PW, roles: [{ role_id: roles.find((x) => x.name === r)!.id, branch_ids: [lab.branchId] }] }).expect(201);
    }
    const db = await createDatabase('admnode');
    node = await startNode(await enrollNode(cloud, lab), db.appUrl);
    node.worker.useTransport(fetch);
    await node.worker.syncUntilIdle();
    for (const u of ['recep', 'phleb']) t[u] = await nodeLogin(node, lab.slug, u, PW);
  }, 90_000);

  afterAll(async () => {
    await node?.app.close();
    await cloud?.close();
  });

  it('edits a user, resets their password (ending their sessions), disables and enables them', async () => {
    const u = (await c().get('/api/v1/users').set(owner())).body.items.find((x: { username: string }) => x.username === 'recep');
    const edited = (await c().patch(`/api/v1/users/${u.id}`).set(owner()).set('If-Match', `"${u.version}"`)
      .send({ display_name: 'Rabia Reception', email: 'rabia@lab.test', qualification: 'Front desk' }).expect(200)).body;
    expect(edited).toMatchObject({ display_name: 'Rabia Reception', email: 'rabia@lab.test', version: u.version + 1 });
    await c().patch(`/api/v1/users/${u.id}`).set(owner()).set('If-Match', `"${u.version}"`).send({ display_name: 'Stale' }).expect(409);
    // An empty email clears it.
    expect((await c().patch(`/api/v1/users/${u.id}`).set(owner()).set('If-Match', `"${edited.version}"`).send({ email: '' }).expect(200)).body.email).toBeNull();

    const s = await c().post('/api/v1/auth/login').send({ tenant: lab.slug, username: 'recep', password: PW }).expect(200);
    await reauth();
    await c().post(`/api/v1/users/${u.id}/password`).set(owner()).send({ password: 'short', reason: 'Forgot it' }).expect(400);
    await c().post(`/api/v1/users/${u.id}/password`).set(owner()).send({ password: 'a-brand-new-password', reason: 'Forgot it' }).expect(204);
    await c().get('/api/v1/auth/me').set(bearer(s.body.access_token)).expect(401);
    await c().post('/api/v1/auth/login').send({ tenant: lab.slug, username: 'recep', password: PW }).expect(401);
    await c().post('/api/v1/auth/login').send({ tenant: lab.slug, username: 'recep', password: 'a-brand-new-password' }).expect(200);

    await c().post(`/api/v1/users/${u.id}/disable`).set(owner()).send({ reason: 'Left the lab' }).expect(204);
    await c().post('/api/v1/auth/login').send({ tenant: lab.slug, username: 'recep', password: 'a-brand-new-password' }).expect(401);
    await c().post(`/api/v1/users/${u.id}/enable`).set(owner()).send({ reason: 'Came back' }).expect(204);
    await c().post('/api/v1/auth/login').send({ tenant: lab.slug, username: 'recep', password: 'a-brand-new-password' }).expect(200);
    await c().post(`/api/v1/users/${lab.ownerId}/password`).set(owner()).send({ password: 'my-own-new-password', reason: 'x x x' }).expect(400);
  });

  it('saves the operational settings that the screens offer, and refuses bad values', async () => {
    await reauth();
    const body = {
      home_collection_charge_minor: 75000, appointment_reminder_hours: [48, 3], notify_channels: ['sms', 'whatsapp'], default_language: 'ur',
      critical_alert_phones: ['+92 300 1234567'], inventory_expiry_alert_days: 45, discount_limit_pct: 5,
    };
    const r = await c().patch('/api/v1/tenant/settings').set(owner()).send(body).expect(200);
    expect(r.body.settings ?? r.body).toMatchObject(body);
    await c().patch('/api/v1/tenant/settings').set(owner()).send({ notify_channels: ['pigeon'] }).expect(400);
    await c().patch('/api/v1/tenant/settings').set(owner()).send({ appointment_reminder_hours: [0] }).expect(400);
    await c().patch('/api/v1/tenant/settings').set(owner()).send({ something_else: true }).expect(400);
  });

  it('filters the audit log and pages through it without gaps or repeats', async () => {
    const all: { id: string }[] = [];
    let cursor: string | null = null;
    do {
      const q: string = `/api/v1/audit?limit=3${cursor ? `&before_seq=${encodeURIComponent(cursor)}` : ''}`;
      const page = (await c().get(q).set(owner()).expect(200)).body;
      all.push(...page.items);
      cursor = page.next_cursor;
    } while (cursor);
    const everything = (await c().get('/api/v1/audit?limit=200').set(owner()).expect(200)).body.items;
    expect(all.map((x) => x.id)).toEqual(everything.map((x: { id: string }) => x.id));
    const users = (await c().get('/api/v1/audit?action=user.&limit=200').set(owner()).expect(200)).body.items;
    expect(users.length).toBeGreaterThan(3);
    expect(users.every((x: { action: string }) => x.action.startsWith('user.'))).toBe(true);
    expect(users.find((x: { action: string }) => x.action === 'user.password_reset')).toMatchObject({ user_name: 'Lab Owner' });
  });

  it('a registration replayed from a workstation creates the patient once (SYN-041)', async () => {
    const id = randomUUID();
    const body = { id, given_name: 'Degraded', family_name: 'Patient', sex: 'F', birth_date: '1990-01-01', confirm_not_duplicate: true };
    const first = (await n().post('/api/v1/patients').set(bearer(t.recep)).send(body).expect(201)).body;
    const again = (await n().post('/api/v1/patients').set(bearer(t.recep)).send(body).expect(201)).body;
    expect(first.id).toBe(id);
    expect(again).toMatchObject({ id, mrn: first.mrn, replayed: true });
    expect((await n().get(`/api/v1/patients?q=Degraded`).set(bearer(t.recep)).expect(200)).body.items).toHaveLength(1);
  });

  it('a collection replayed later keeps its time; the same scan twice is not an error (SYN-041)', async () => {
    const p = (await n().post('/api/v1/patients').set(bearer(t.recep)).send({ given_name: 'Tube', sex: 'M', confirm_not_duplicate: true }).expect(201)).body;
    const o = (await n().post('/api/v1/orders').set(bearer(t.recep)).send({ patient_id: p.id, items: ['GLUF'], priority: 'routine' }).expect(201)).body;
    const s = o.specimens[0];
    const list = (await n().get('/api/v1/specimens/to-collect').set(bearer(t.phleb)).expect(200)).body.items;
    expect(list.find((x: { id: string }) => x.id === s.id)).toMatchObject({ accession_no: s.accession_no, status: 'to_collect' });

    await n().post(`/api/v1/specimens/${s.id}/collect`).set(bearer(t.phleb)).send({ accession: s.accession_no, collected_at: new Date(Date.now() + 3600_000).toISOString() }).expect(400);
    await n().post(`/api/v1/specimens/${s.id}/collect`).set(bearer(t.phleb)).send({ accession: s.accession_no, collected_at: '2020-01-01T00:00:00Z' }).expect(400);
    const at = new Date(Date.now() - 40 * 60_000).toISOString();
    const done = (await n().post(`/api/v1/specimens/${s.id}/collect`).set(bearer(t.phleb)).send({ accession: s.accession_no, collected_at: at }).expect(200)).body;
    expect(new Date(done.collected_at).toISOString()).toBe(at);
    const again = (await n().post(`/api/v1/specimens/${s.id}/collect`).set(bearer(t.phleb)).send({ accession: s.accession_no, collected_at: at }).expect(200)).body;
    expect(again).toMatchObject({ status: 'collected' });
    expect((await n().get('/api/v1/specimens/to-collect').set(bearer(t.phleb)).expect(200)).body.items.find((x: { id: string }) => x.id === s.id)).toBeUndefined();
    node.worker.useTransport(offline);
  });
});
