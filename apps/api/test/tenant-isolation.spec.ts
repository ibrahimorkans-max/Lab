import { INestApplication } from '@nestjs/common';
import { api, bearer, Lab, signupLab, startApp } from './harness';

/**
 * M0 exit gate (spec section 17): a token from tenant B must never read or change
 * tenant A's data through any endpoint. Cross-tenant ids return 404, not 403, so
 * the response does not reveal that the record exists.
 */
describe('Tenant isolation (API layer)', () => {
  let app: INestApplication;
  let a: Lab;
  let b: Lab;
  let aUserId: string;
  let aRoleId: string;

  beforeAll(async () => {
    app = await startApp();
    a = await signupLab(app, 'iso-a');
    b = await signupLab(app, 'iso-b');
    const roles = await api(app).get('/api/v1/roles').set(bearer(a.token)).expect(200);
    aRoleId = roles.body.items.find((r: { name: string }) => r.name === 'Receptionist').id;
    const user = await api(app)
      .post('/api/v1/users')
      .set(bearer(a.token))
      .send({ username: 'recep', display_name: 'Reception A', password: 'reception-password', roles: [{ role_id: aRoleId, branch_ids: [a.branchId] }] })
      .expect(201);
    aUserId = user.body.id;
  });
  afterAll(() => app.close());

  it('lists contain only the caller\'s tenant', async () => {
    const users = await api(app).get('/api/v1/users').set(bearer(b.token)).expect(200);
    expect(users.body.items.map((u: { id: string }) => u.id)).not.toContain(aUserId);
    const branches = await api(app).get('/api/v1/branches').set(bearer(b.token)).expect(200);
    expect(branches.body.items.map((x: { id: string }) => x.id)).toEqual([b.branchId]);
    const roles = await api(app).get('/api/v1/roles').set(bearer(b.token)).expect(200);
    expect(roles.body.items.map((r: { id: string }) => r.id)).not.toContain(aRoleId);
    const audit = await api(app).get('/api/v1/audit').set(bearer(b.token)).expect(200);
    expect(audit.body.items.every((e: { record_id: string }) => e.record_id !== a.tenantId)).toBe(true);
  });

  it('GET /tenant returns the caller\'s own tenant', async () => {
    const res = await api(app).get('/api/v1/tenant').set(bearer(b.token)).expect(200);
    expect(res.body.id).toBe(b.tenantId);
  });

  it('reading another tenant\'s records by id returns 404', async () => {
    await api(app).get(`/api/v1/users/${aUserId}`).set(bearer(b.token)).expect(404);
    // The branch route is branch-scoped, so the guard refuses before the lookup: still no data.
    const res = await api(app).get(`/api/v1/branches/${a.branchId}`).set(bearer(b.token));
    expect([403, 404]).toContain(res.status);
    expect(JSON.stringify(res.body)).not.toContain('Karachi');
  });

  it('changing another tenant\'s records fails without effect', async () => {
    await api(app).post('/api/v1/auth/reauth').set(bearer(b.token)).send({ password: 'correct-horse-battery' }).expect(204);
    await api(app).post(`/api/v1/users/${aUserId}/disable`).set(bearer(b.token)).send({ reason: 'cross-tenant attempt' }).expect(404);
    await api(app).patch(`/api/v1/roles/${aRoleId}`).set(bearer(b.token)).set('If-Match', '"1"').send({ name: 'pwned' }).expect(404);
    await api(app)
      .post(`/api/v1/users/${aUserId}/roles`)
      .set(bearer(b.token))
      .send({ role_id: aRoleId, branch_ids: [b.branchId] })
      .expect(404);

    const user = await api(app).get(`/api/v1/users/${aUserId}`).set(bearer(a.token)).expect(200);
    expect(user.body.status).toBe('active');
    const roles = await api(app).get('/api/v1/roles').set(bearer(a.token)).expect(200);
    expect(roles.body.items.find((r: { id: string }) => r.id === aRoleId).name).toBe('Receptionist');
  });

  it('cannot grant own roles on another tenant\'s branch', async () => {
    const bRoles = await api(app).get('/api/v1/roles').set(bearer(b.token)).expect(200);
    const bRecep = bRoles.body.items.find((r: { name: string }) => r.name === 'Receptionist').id;
    const created = await api(app)
      .post('/api/v1/users')
      .set(bearer(b.token))
      .send({ username: 'spy', display_name: 'Spy', password: 'spy-password-123', roles: [{ role_id: bRecep, branch_ids: [a.branchId] }] });
    expect(created.status).toBe(404);
    expect(created.body.code).toBe('branch_not_found');
  });

  it('a refresh token cannot be replayed under another tenant id', async () => {
    const [, sid, secret] = a.refresh.split('.');
    await api(app).post('/api/v1/auth/refresh').send({ refresh_token: `${b.tenantId}.${sid}.${secret}` }).expect(401);
  });

  it('an access token signed for tenant A stays in tenant A even with a forged branch header', async () => {
    const res = await api(app).get('/api/v1/users').set(bearer(a.token)).set('X-Branch-Id', b.branchId);
    expect(res.status).toBe(403);
  });

  it('logging in with the right password but the wrong tenant fails', async () => {
    await api(app).post('/api/v1/auth/login').send({ tenant: b.slug, username: 'recep', password: 'reception-password' }).expect(401);
  });
});
