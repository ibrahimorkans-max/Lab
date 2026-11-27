import { INestApplication } from '@nestjs/common';
import { api, bearer, Lab, ownerClient, PASSWORD, signupLab, startApp } from './harness';

describe('RBAC and audit trail', () => {
  let app: INestApplication;
  let lab: Lab;
  let roleId: Record<string, string>;
  let branch2: string;

  beforeAll(async () => {
    app = await startApp();
    lab = await signupLab(app, 'rbac');
    const roles = await api(app).get('/api/v1/roles').set(bearer(lab.token)).expect(200);
    roleId = Object.fromEntries(roles.body.items.map((r: { name: string; id: string }) => [r.name, r.id]));
    const b2 = await api(app)
      .post('/api/v1/branches')
      .set(bearer(lab.token))
      .send({ code: 'LHR', name: 'Lahore', kind: 'collection_center' })
      .expect(201);
    branch2 = b2.body.id;
  });
  afterAll(() => app.close());

  async function userWith(username: string, role: string, branchIds: string[]): Promise<string> {
    await api(app)
      .post('/api/v1/users')
      .set(bearer(lab.token))
      .send({ username, display_name: username, password: 'user-password-123', roles: [{ role_id: roleId[role], branch_ids: branchIds }] })
      .expect(201);
    const res = await api(app).post('/api/v1/auth/login').send({ tenant: lab.slug, username, password: 'user-password-123' }).expect(200);
    return res.body.access_token as string;
  }

  it('creates the 13 tenant role templates at signup', () => {
    expect(Object.keys(roleId)).toHaveLength(13);
    expect(roleId['Pathologist']).toBeDefined();
  });

  it('denies actions outside the user\'s permissions', async () => {
    const recep = await userWith('recep1', 'Receptionist', [lab.branchId]);
    const res = await api(app).post('/api/v1/branches').set(bearer(recep)).send({ code: 'ISB', name: 'x', kind: 'lab' }).expect(403);
    expect(res.body.code).toBe('permission_denied');
    await api(app).get('/api/v1/users').set(bearer(recep)).expect(403);
  });

  it('scopes permissions to branches', async () => {
    const manager = await userWith('mgr-lhr', 'Branch Manager', [branch2]);
    await api(app).get(`/api/v1/branches/${branch2}`).set(bearer(manager)).expect(200);
    await api(app).get(`/api/v1/branches/${lab.branchId}`).set(bearer(manager)).expect(403);
    const list = await api(app).get('/api/v1/branches').set(bearer(manager)).expect(200);
    expect(list.body.items.map((b: { id: string }) => b.id)).toEqual([branch2]);
  });

  it('honours temporary access windows (IAM-004)', async () => {
    await api(app)
      .post('/api/v1/users')
      .set(bearer(lab.token))
      .send({
        username: 'temp', display_name: 'Temp', password: 'user-password-123',
        roles: [{ role_id: roleId['Auditor / Quality Manager'], branch_ids: [lab.branchId], valid_until: new Date(Date.now() - 1000).toISOString() }],
      })
      .expect(201);
    const t = await api(app).post('/api/v1/auth/login').send({ tenant: lab.slug, username: 'temp', password: 'user-password-123' }).expect(200);
    await api(app).get('/api/v1/audit').set(bearer(t.body.access_token)).expect(403);
  });

  it('blocks privilege escalation: an admin cannot grant permissions they lack', async () => {
    const admin = await userWith('admin1', 'Laboratory Administrator', [lab.branchId]);
    await api(app).post('/api/v1/auth/reauth').set(bearer(admin)).send({ password: 'user-password-123' }).expect(204);
    const me = await api(app).get('/api/v1/auth/me').set(bearer(admin)).expect(200);

    // Owner role contains subscription:manage, which an administrator does not hold.
    const grant = await api(app)
      .post(`/api/v1/users/${me.body.id}/roles`)
      .set(bearer(admin))
      .send({ role_id: roleId['Laboratory Owner'], branch_ids: [lab.branchId] })
      .expect(403);
    expect(grant.body.code).toBe('grant_exceeds_own_permissions');
    const role = await api(app).post('/api/v1/roles').set(bearer(admin)).send({ name: 'Sneaky', permissions: ['subscription:manage'] }).expect(403);
    expect(role.body.code).toBe('grant_exceeds_own_permissions');
    await api(app).post('/api/v1/roles').set(bearer(admin)).send({ name: 'Bogus', permissions: ['root:everything'] }).expect(400);

    // Scoped to one branch, the admin cannot hand out an every-branch grant, even of a smaller role.
    const wide = await api(app)
      .post(`/api/v1/users/${me.body.id}/roles`)
      .set(bearer(admin))
      .send({ role_id: roleId['Receptionist'], all_branches: true })
      .expect(403);
    expect(wide.body.code).toBe('grant_exceeds_own_permissions');
    // But can grant it inside their own branch.
    await api(app)
      .post(`/api/v1/users/${me.body.id}/roles`)
      .set(bearer(admin))
      .send({ role_id: roleId['Receptionist'], branch_ids: [lab.branchId] })
      .expect(201);
  });

  it('an every-branch grant covers branches created later', async () => {
    // A grant must name branches or say all_branches; an empty list is rejected.
    await api(app)
      .post('/api/v1/users')
      .set(bearer(lab.token))
      .send({ username: 'aud-none', display_name: 'x', password: 'user-password-123', roles: [{ role_id: roleId['Pathologist'], branch_ids: [] }] })
      .expect(400);
    await api(app)
      .post('/api/v1/users')
      .set(bearer(lab.token))
      .send({ username: 'aud', display_name: 'Aud', password: 'user-password-123', roles: [{ role_id: roleId['Auditor / Quality Manager'], all_branches: true }] })
      .expect(201);
    const login = await api(app).post('/api/v1/auth/login').send({ tenant: lab.slug, username: 'aud', password: 'user-password-123' }).expect(200);
    const b3 = await api(app).post('/api/v1/branches').set(bearer(lab.token)).send({ code: 'ISB', name: 'Islamabad', kind: 'lab' }).expect(201);
    await api(app).get(`/api/v1/branches/${b3.body.id}`).set(bearer(login.body.access_token)).expect(200);
  });

  it('rejects stale updates with a version conflict and returns the current record', async () => {
    await api(app).patch(`/api/v1/branches/${lab.branchId}`).set(bearer(lab.token)).send({ name: 'No If-Match' }).expect(412);
    const ok = await api(app).patch(`/api/v1/branches/${lab.branchId}`).set(bearer(lab.token)).set('If-Match', '"1"').send({ name: 'Karachi HQ' }).expect(200);
    expect(ok.body.version).toBe(2);
    const stale = await api(app).patch(`/api/v1/branches/${lab.branchId}`).set(bearer(lab.token)).set('If-Match', '"1"').send({ name: 'Old' }).expect(409);
    expect(stale.body.code).toBe('version_conflict');
    expect(stale.body.current.name).toBe('Karachi HQ');
  });

  it('records sensitive actions in the audit trail, without secrets', async () => {
    const res = await api(app).get('/api/v1/audit?limit=200').set(bearer(lab.token)).expect(200);
    const actions = res.body.items.map((e: { action: string }) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['tenant.signup', 'branch.create', 'branch.update', 'user.create', 'auth.login']));
    expect(JSON.stringify(res.body)).not.toMatch(/argon2|password_hash|mfa_secret/);
  });

  it('keeps an intact hash chain, and detects tampering by a database owner (AUD-001)', async () => {
    const before = await api(app).get('/api/v1/audit/verify').set(bearer(lab.token)).expect(200);
    expect(before.body).toEqual({ intact: true, broken_at_seq: null });

    const owner = await ownerClient();
    await owner.query(`update audit_event set reason = 'edited' where tenant_id = $1 and seq = 2`, [lab.tenantId]);
    await owner.end();

    const after = await api(app).get('/api/v1/audit/verify').set(bearer(lab.token)).expect(200);
    expect(after.body).toEqual({ intact: false, broken_at_seq: 2 });
  });

  it('keeps the chain consistent under concurrent writes', async () => {
    const other = await signupLab(app, 'chain');
    await api(app).post('/api/v1/auth/reauth').set(bearer(other.token)).send({ password: PASSWORD });
    await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        api(app).post('/api/v1/branches').set(bearer(other.token)).send({ code: `C${i}`, name: `B${i}`, kind: 'collection_center' }).expect(201),
      ),
    );
    const res = await api(app).get('/api/v1/audit/verify').set(bearer(other.token)).expect(200);
    expect(res.body.intact).toBe(true);
  });
});
