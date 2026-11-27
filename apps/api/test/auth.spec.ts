import { INestApplication } from '@nestjs/common';
import { authenticator } from 'otplib';
import { api, bearer, Lab, ownerClient, PASSWORD, signupLab, startApp } from './harness';

describe('Authentication', () => {
  let app: INestApplication;
  let lab: Lab;

  beforeAll(async () => {
    app = await startApp();
    lab = await signupLab(app, 'auth');
  });
  afterAll(() => app.close());

  const login = (body: Record<string, unknown>) => api(app).post('/api/v1/auth/login').send({ tenant: lab.slug, ...body });

  async function addUser(username: string, password = 'user-password-123') {
    const roles = await api(app).get('/api/v1/roles').set(bearer(lab.token));
    const tech = roles.body.items.find((r: { name: string }) => r.name === 'Laboratory Technician').id;
    const res = await api(app)
      .post('/api/v1/users')
      .set(bearer(lab.token))
      .send({ username, display_name: username, password, roles: [{ role_id: tech, branch_ids: [lab.branchId] }] })
      .expect(201);
    return res.body.id as string;
  }

  it('signup returns a working session for the owner', async () => {
    const me = await api(app).get('/api/v1/auth/me').set(bearer(lab.token)).expect(200);
    expect(me.body.username).toBe('owner');
    expect(me.body.tenant_id).toBe(lab.tenantId);
    // The owner's grant covers every branch, including ones created later.
    expect(me.body.permissions.find((p: { permission: string }) => p.permission === 'role:manage')).toEqual({
      permission: 'role:manage',
      all_branches: true,
    });
  });

  it('signup rejects a taken slug', async () => {
    const res = await api(app)
      .post('/api/v1/tenants/signup')
      .send({
        name: 'Dup', slug: lab.slug, country: 'PK', currency: 'PKR', timezone: 'Asia/Karachi',
        branch: { code: 'KHI', name: 'Main' }, admin: { username: 'other-owner', display_name: 'Other', email: 'o@x.test', password: PASSWORD },
      });
    expect(res.status).toBe(409);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
  });

  it('logs in with a correct password and rejects a wrong one with the same message as an unknown user', async () => {
    const ok = await login({ username: 'owner', password: PASSWORD }).expect(200);
    expect(ok.body.access_token).toBeTruthy();
    const wrong = await login({ username: 'owner', password: 'nope-nope-nope' }).expect(401);
    const unknown = await login({ username: 'ghost', password: 'nope-nope-nope' }).expect(401);
    expect(wrong.body.code).toBe('invalid_credentials');
    expect(unknown.body.code).toBe(wrong.body.code);
  });

  it('locks the account after 5 failures in 15 minutes, even for the right password (IAM-008)', async () => {
    await addUser('locky');
    for (let i = 0; i < 5; i++) await login({ username: 'locky', password: 'wrong-password' }).expect(401);
    const res = await login({ username: 'locky', password: 'user-password-123' }).expect(423);
    expect(res.body.code).toBe('account_locked');
  });

  it('rotates refresh tokens and revokes the session when an old one is reused', async () => {
    await addUser('rotor');
    const first = (await login({ username: 'rotor', password: 'user-password-123' }).expect(200)).body;
    const second = (await api(app).post('/api/v1/auth/refresh').send({ refresh_token: first.refresh_token }).expect(200)).body;
    expect(second.refresh_token).not.toBe(first.refresh_token);
    await api(app).get('/api/v1/auth/me').set(bearer(second.access_token)).expect(200);

    // Replaying the first token signals theft: the whole session dies.
    await api(app).post('/api/v1/auth/refresh').send({ refresh_token: first.refresh_token }).expect(401);
    await api(app).post('/api/v1/auth/refresh').send({ refresh_token: second.refresh_token }).expect(401);
    await api(app).get('/api/v1/auth/me').set(bearer(second.access_token)).expect(401);
  });

  it('logout revokes the session immediately', async () => {
    await addUser('leaver');
    const t = (await login({ username: 'leaver', password: 'user-password-123' }).expect(200)).body;
    await api(app).post('/api/v1/auth/logout').set(bearer(t.access_token)).expect(204);
    await api(app).get('/api/v1/auth/me').set(bearer(t.access_token)).expect(401);
  });

  it('disabling a user ends their sessions at once (IAM-005)', async () => {
    const id = await addUser('fired');
    const t = (await login({ username: 'fired', password: 'user-password-123' }).expect(200)).body;
    await api(app).post('/api/v1/auth/reauth').set(bearer(lab.token)).send({ password: PASSWORD }).expect(204);
    await api(app).post(`/api/v1/users/${id}/disable`).set(bearer(lab.token)).send({ reason: 'offboarding' }).expect(204);
    await api(app).get('/api/v1/auth/me').set(bearer(t.access_token)).expect(401);
    await login({ username: 'fired', password: 'user-password-123' }).expect(401);
  });

  it('removing a role takes effect on the next request', async () => {
    const id = await addUser('demoted');
    const t = (await login({ username: 'demoted', password: 'user-password-123' }).expect(200)).body;
    await api(app).get('/api/v1/auth/me').set(bearer(t.access_token)).expect(200);
    const me = await api(app).get(`/api/v1/users/${id}`).set(bearer(lab.token)).expect(200);
    await api(app).post('/api/v1/auth/reauth').set(bearer(lab.token)).send({ password: PASSWORD }).expect(204);
    await api(app).delete(`/api/v1/users/${id}/roles/${me.body.roles[0].role_id}`).set(bearer(lab.token)).expect(204);
    const after = await api(app).get('/api/v1/auth/me').set(bearer(t.access_token)).expect(200);
    expect(after.body.permissions).toEqual([]);
  });

  it('requires a fresh re-auth for sensitive actions, valid for 5 minutes (IAM-007)', async () => {
    const id = await addUser('target');
    const fresh = (await login({ username: 'owner', password: PASSWORD }).expect(200)).body;
    const res = await api(app).post(`/api/v1/users/${id}/disable`).set(bearer(fresh.access_token)).send({ reason: 'test' }).expect(403);
    expect(res.body.code).toBe('reauth_required');
    await api(app).post('/api/v1/auth/reauth').set(bearer(fresh.access_token)).send({ password: 'wrong-password' }).expect(401);
    await api(app).post('/api/v1/auth/reauth').set(bearer(fresh.access_token)).send({ password: PASSWORD }).expect(204);
    await api(app).post(`/api/v1/users/${id}/disable`).set(bearer(fresh.access_token)).send({ reason: 'test' }).expect(204);

    // Age the re-auth past the window.
    const owner = await ownerClient();
    const [, sid] = fresh.refresh_token.split('.');
    await owner.query(`update auth_session set reauth_at = now() - interval '6 minutes' where id = $1`, [sid]);
    await owner.end();
    const other = await addUser('target2');
    await api(app).post(`/api/v1/users/${other}/disable`).set(bearer(fresh.access_token)).send({ reason: 'test' }).expect(403);
  });

  it('enforces TOTP once MFA is activated (IAM-001)', async () => {
    await addUser('mfa-user');
    const t = (await login({ username: 'mfa-user', password: 'user-password-123' }).expect(200)).body;
    const enroll = await api(app).post('/api/v1/auth/mfa/enroll').set(bearer(t.access_token)).expect(201);
    expect(enroll.body.otpauth_url).toMatch(/^otpauth:\/\/totp\//);
    await api(app).post('/api/v1/auth/mfa/activate').set(bearer(t.access_token)).send({ code: '000000' }).expect(400);
    await api(app)
      .post('/api/v1/auth/mfa/activate')
      .set(bearer(t.access_token))
      .send({ code: authenticator.generate(enroll.body.secret) })
      .expect(204);

    const missing = await login({ username: 'mfa-user', password: 'user-password-123' }).expect(401);
    expect(missing.body.code).toBe('mfa_required');
    await login({ username: 'mfa-user', password: 'user-password-123', totp: '123456' }).expect(401);
    await login({ username: 'mfa-user', password: 'user-password-123', totp: authenticator.generate(enroll.body.secret) }).expect(200);
  });

  it('rejects requests without a valid bearer token', async () => {
    await api(app).get('/api/v1/users').expect(401);
    await api(app).get('/api/v1/users').set(bearer('not.a.jwt')).expect(401);
  });

  it('health is public', async () => {
    const res = await api(app).get('/api/v1/health').expect(200);
    expect(res.body.ok).toBe(true);
  });
});
