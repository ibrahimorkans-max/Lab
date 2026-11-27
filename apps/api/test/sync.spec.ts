import { INestApplication } from '@nestjs/common';
import { CloudClient } from '../src/sync/cloud-client';
import { signEnvelope } from '../src/sync/envelope';
import { privateKeyOf } from '../src/sync/node-identity';
import { ProbeService } from '../src/sync/probe.service';
import { api, bearer, db, Lab, PASSWORD, signupLab, startApp } from './harness';
import { createDatabase, enrollNode, flakyNetwork, nodeLogin, NodeHandle, offline, scalar, startNode } from './sync-harness';

/**
 * M1 exit gate (spec section 17): OFF-001, 003, 005, 008 and 009 on the sync probe,
 * plus conflicts, protocol security and reference-data replication.
 * One cloud app; each Branch Node has its own database, as in production.
 */
describe('Sync core', () => {
  let cloud: INestApplication;
  let lab: Lab;
  let nodeDb: { appUrl: string; ownerUrl: string };
  let node: NodeHandle;
  let nodeToken: string;
  const cloudOwner = () => db().ownerUrl;

  const probesOf = (n: NodeHandle) => n.app.get(ProbeService);
  const nodeStatus = async () => (await api(node.app).get('/api/v1/sync/status').set(bearer(nodeToken)).expect(200)).body;

  beforeAll(async () => {
    cloud = await startApp();
    lab = await signupLab(cloud, 'sync');
    nodeDb = await createDatabase('node');
    const identity = await enrollNode(cloud, lab);
    node = await startNode(identity, nodeDb.appUrl);
    const first = await node.worker.syncUntilIdle();
    expect(first.error).toBeUndefined();
    nodeToken = await nodeLogin(node, lab.slug);
  }, 60_000);

  afterAll(async () => {
    await node?.app.close();
    await cloud?.close();
  });

  describe('bootstrap and reference data', () => {
    it('a new node receives the tenant, branch, roles and users, so the owner can log in on it', async () => {
      const me = await api(node.app).get('/api/v1/auth/me').set(bearer(nodeToken)).expect(200);
      expect(me.body.tenant_id).toBe(lab.tenantId);
      expect(me.body.permissions.length).toBeGreaterThan(30);
      const roles = await api(node.app).get('/api/v1/roles').set(bearer(nodeToken)).expect(200);
      expect(roles.body.items).toHaveLength(13);
    });

    it('cloud-only actions answer online_only on a node', async () => {
      const res = await api(node.app).post('/api/v1/branches').set(bearer(nodeToken)).send({ code: 'NEW', name: 'New', kind: 'lab' }).expect(409);
      expect(res.body.code).toBe('online_only');
    });

    it('users created and disabled in the cloud reach the node, and work offline', async () => {
      const roles = await api(cloud).get('/api/v1/roles').set(bearer(lab.token)).expect(200);
      const tech = roles.body.items.find((r: { name: string }) => r.name === 'Laboratory Technician').id;
      const created = await api(cloud)
        .post('/api/v1/users')
        .set(bearer(lab.token))
        .send({ username: 'tech1', display_name: 'Tech One', password: 'tech-password-1', roles: [{ role_id: tech, branch_ids: [lab.branchId] }] })
        .expect(201);
      await node.worker.syncUntilIdle();

      // The internet goes down; the technician still logs in on the branch server (SYN-030).
      node.worker.useTransport(offline);
      const techToken = await nodeLogin(node, lab.slug, 'tech1', 'tech-password-1');
      await api(node.app).get('/api/v1/auth/me').set(bearer(techToken)).expect(200);

      // Disabled in the cloud: once the node syncs, the local session stops working.
      node.worker.useTransport(fetch);
      await api(cloud).post('/api/v1/auth/reauth').set(bearer(lab.token)).send({ password: PASSWORD }).expect(204);
      await api(cloud).post(`/api/v1/users/${created.body.id}/disable`).set(bearer(lab.token)).send({ reason: 'left the lab' }).expect(204);
      await node.worker.syncUntilIdle();
      await api(node.app).get('/api/v1/auth/me').set(bearer(techToken)).expect(401);
    });
  });

  describe('offline acceptance scenarios', () => {
    it('OFF-001: a record written while the internet is down is committed locally and queued', async () => {
      node.worker.useTransport(offline);
      const res = await api(node.app)
        .post('/api/v1/sync/probes')
        .set(bearer(nodeToken))
        .send({ branch_id: lab.branchId, label: 'written offline', counter: 3 })
        .expect(201);
      const failed = await node.worker.runOnce();
      expect(failed.error).toMatch(/unreachable/);

      const status = await nodeStatus();
      expect(status.outbox.pending).toBe(1);
      expect(status.connection).toBe('sync_error');
      expect(await scalar(cloudOwner(), 'select count(*) as n from sync_probe where id = $1', [res.body.id])).toBe(0);

      node.worker.useTransport(fetch);
      const ok = await node.worker.syncUntilIdle();
      expect(ok.accepted).toBe(1);
      expect(await scalar(cloudOwner(), `select count(*) as n from sync_probe where id = $1 and label = 'written offline' and counter = 3`, [res.body.id])).toBe(1);
      expect((await nodeStatus()).outbox.pending).toBe(0);
    });

    it('OFF-003: committed events survive the node process closing before sync', async () => {
      node.worker.useTransport(offline);
      for (let i = 0; i < 20; i++) await probesOf(node).create(lab.tenantId, lab.ownerId, lab.branchId, `restart-${i}`, i);
      await node.app.close();

      node = await startNode(node.identity, nodeDb.appUrl);
      nodeToken = await nodeLogin(node, lab.slug);
      expect((await nodeStatus()).outbox.pending).toBe(20);

      const r = await node.worker.syncUntilIdle();
      expect(r.accepted).toBe(20);
      expect(await scalar(cloudOwner(), `select count(*) as n from sync_probe where label like 'restart-%'`)).toBe(20);
    });

    it('OFF-005: the same batch sent twice is stored once', async () => {
      for (let i = 0; i < 10; i++) await probesOf(node).create(lab.tenantId, lab.ownerId, lab.branchId, `twice-${i}`, i);
      // Every request is delivered twice; the node sees the second answer.
      node.worker.useTransport(async (input, init) => {
        await fetch(input, init).then((r) => r.arrayBuffer());
        return fetch(input, init);
      });
      const r = await node.worker.syncUntilIdle();
      node.worker.useTransport(fetch);
      expect(r.duplicates).toBe(10);
      expect(await scalar(cloudOwner(), `select count(*) as n from sync_probe where label like 'twice-%'`)).toBe(10);
      expect(await scalar(cloudOwner(), `select count(*) as n from change_event where payload->>'label' like 'twice-%'`)).toBe(10);
      const events = (await api(node.app).get('/api/v1/sync/events?status=accepted&limit=10').set(bearer(nodeToken))).body.items;
      expect(events.every((e: { flags: string[] }) => e.flags.includes('resent'))).toBe(true);
    });

    it('OFF-005: an explicit replay of already-accepted events returns duplicate for every one', async () => {
      const events = await outboxEnvelopes(10);
      const client = new CloudClient(node.identity);
      const first = await client.push(events, 'test');
      expect(first.results.every((r) => r.status === 'duplicate')).toBe(true);
    });

    it('OFF-008: reconnecting and disconnecting repeatedly over 2,000 events loses and duplicates nothing', async () => {
      const probes = probesOf(node);
      const ids: string[] = [];
      for (let i = 0; i < 1000; i++) ids.push((await probes.create(lab.tenantId, lab.ownerId, lab.branchId, `flaky-${i}`, 0)).id);
      for (let i = 0; i < 1000; i++) await probes.update(lab.tenantId, ids[i], 1, { counter: i });

      // Random drops, plus one guaranteed case: the first push arrives but its answer is lost.
      const flaky = flakyNetwork(42, 0.3, 0.3);
      let firstPush = true;
      node.worker.useTransport(async (input, init) => {
        if (firstPush && String(input).includes('/push')) {
          firstPush = false;
          await fetch(input, init).then((r) => r.arrayBuffer());
          throw new TypeError('fetch failed: response lost');
        }
        return flaky(input, init);
      });
      let cycles = 0;
      let failedCycles = 0;
      while ((await nodeStatus()).outbox.pending > 0 && cycles++ < 400) {
        if ((await node.worker.runOnce()).error) failedCycles++;
      }
      node.worker.useTransport(fetch);
      await node.worker.syncUntilIdle();

      // The network really was hostile: cycles failed, and some batches reached the
      // cloud but lost their response, so they were sent again and came back as duplicates.
      expect(failedCycles).toBeGreaterThan(2);
      expect(await scalar(nodeDb.ownerUrl, `select count(*) as n from change_event where 'resent' = any(flags) and payload->>'label' like 'flaky-%'`)).toBeGreaterThan(0);

      const status = await nodeStatus();
      expect(status.outbox.pending).toBe(0);
      expect(status.outbox.rejected).toBe(0);
      expect(await scalar(cloudOwner(), `select count(*) as n from sync_probe where label like 'flaky-%'`)).toBe(1000);
      expect(await scalar(cloudOwner(), `select count(*) as n from change_event where aggregate = 'sync_probe' and payload->>'label' like 'flaky-%'`)).toBe(1000);
      expect(await scalar(cloudOwner(), `select coalesce(sum(counter), 0) as n from sync_probe where label like 'flaky-%'`)).toBe((999 * 1000) / 2);
      expect(await scalar(cloudOwner(), `select count(*) as n from sync_probe where label like 'flaky-%' and version = 2`)).toBe(1000);
    }, 300_000);

    it('OFF-009: 1,000 mixed events reconcile with identical totals on node and cloud', async () => {
      const probes = probesOf(node);
      const ids: string[] = [];
      for (let i = 0; i < 400; i++) ids.push((await probes.create(lab.tenantId, lab.ownerId, lab.branchId, `mix-${i}`, i)).id);
      const version = new Map(ids.map((id) => [id, 1]));
      for (let i = 0; i < 600; i++) {
        const id = ids[(i * 7) % ids.length];
        const v = version.get(id)!;
        await probes.update(lab.tenantId, id, v, { counter: i * 3, ...(i % 5 === 0 ? { label: `mix-edited-${i}` } : {}) });
        version.set(id, v + 1);
      }
      const r = await node.worker.syncUntilIdle();
      expect(r.error).toBeUndefined();

      const totals = `select count(*) || ':' || sum(counter) || ':' || sum(version) as n from sync_probe where origin_node_id = $1 and label like 'mix-%'`;
      const n = await scalarText(nodeDb.ownerUrl, totals, [node.identity.node_id]);
      const c = await scalarText(cloudOwner(), totals, [node.identity.node_id]);
      expect(c).toBe(n);
      expect(n.startsWith('400:')).toBe(true);
      expect(await scalar(cloudOwner(), `select count(*) as n from change_event where node_id = $1 and sync_status = 'accepted'`, [node.identity.node_id]))
        .toBe(await scalar(nodeDb.ownerUrl, `select count(*) as n from change_event where node_id = $1 and sync_status = 'accepted'`, [node.identity.node_id]));
    }, 300_000);
  });

  describe('conflicts', () => {
    it('a stale offline edit never overwrites a newer cloud edit, and a person settles it', async () => {
      const created = await probesOf(node).create(lab.tenantId, lab.ownerId, lab.branchId, 'contested', 1);
      await node.worker.syncUntilIdle();

      // Offline on the node: counter -> 5.
      node.worker.useTransport(offline);
      await api(node.app).patch(`/api/v1/sync/probes/${created.id}`).set(bearer(nodeToken)).set('If-Match', '"1"').send({ counter: 5 }).expect(200);
      // Meanwhile in the cloud: counter -> 7.
      await api(cloud).patch(`/api/v1/sync/probes/${created.id}`).set(bearer(lab.token)).set('If-Match', '"1"').send({ counter: 7 }).expect(200);

      node.worker.useTransport(fetch);
      const r = await node.worker.syncUntilIdle();
      expect(r.conflicts).toBe(1);
      expect(await scalar(cloudOwner(), 'select counter as n from sync_probe where id = $1', [created.id])).toBe(7);
      expect(await scalar(nodeDb.ownerUrl, 'select counter as n from sync_probe where id = $1', [created.id])).toBe(5);
      expect((await nodeStatus()).open_conflicts).toBe(1);

      const list = await api(cloud).get('/api/v1/sync/conflicts?status=open').set(bearer(lab.token)).expect(200);
      const conflict = list.body.items.find((c: { aggregate_id: string }) => c.aggregate_id === created.id);
      expect(conflict.kind).toBe('stale_version');
      expect(conflict.detail.current.counter).toBe(7);
      expect(conflict.incoming.counter).toBe(5);

      // Resolving needs sync:resolve and a fresh password: a new session has not re-entered it yet.
      const fresh = await api(cloud).post('/api/v1/auth/login').send({ tenant: lab.slug, username: 'owner', password: PASSWORD }).expect(200);
      const denied = await api(cloud)
        .post(`/api/v1/sync/conflicts/${conflict.id}/resolve`)
        .set(bearer(fresh.body.access_token))
        .send({ choice: 'accept_incoming', note: 'Node value was the measured one' })
        .expect(403);
      expect(denied.body.code).toBe('reauth_required');
      await api(cloud).post('/api/v1/auth/reauth').set(bearer(fresh.body.access_token)).send({ password: PASSWORD }).expect(204);
      await api(cloud)
        .post(`/api/v1/sync/conflicts/${conflict.id}/resolve`)
        .set(bearer(fresh.body.access_token))
        .send({ choice: 'accept_incoming', note: 'Node value was the measured one' })
        .expect(200);

      await node.worker.syncUntilIdle();
      const cloudRow = await scalarText(cloudOwner(), `select counter || ':' || version as n from sync_probe where id = $1`, [created.id]);
      const nodeRow = await scalarText(nodeDb.ownerUrl, `select counter || ':' || version as n from sync_probe where id = $1`, [created.id]);
      expect(cloudRow).toBe('5:3');
      expect(nodeRow).toBe(cloudRow);
      expect((await nodeStatus()).open_conflicts).toBe(0);
      const audit = await api(cloud).get('/api/v1/audit?limit=20').set(bearer(lab.token)).expect(200);
      expect(audit.body.items.map((e: { action: string }) => e.action)).toContain('sync.conflict_resolved');
    });

    it('a resolved conflict cannot be resolved twice', async () => {
      const list = await api(cloud).get('/api/v1/sync/conflicts?status=resolved').set(bearer(lab.token)).expect(200);
      await api(cloud).post('/api/v1/auth/reauth').set(bearer(lab.token)).send({ password: PASSWORD }).expect(204);
      const res = await api(cloud).post(`/api/v1/sync/conflicts/${list.body.items[0].id}/resolve`).set(bearer(lab.token)).send({ choice: 'keep_current', note: 'again' }).expect(409);
      expect(res.body.code).toBe('already_resolved');
    });
  });

  describe('protocol security', () => {
    async function freshEvent(mutate: (e: Record<string, unknown>) => void, resign = true) {
      const created = await probesOf(node).create(lab.tenantId, lab.ownerId, lab.branchId, 'security', 0);
      const [e] = (await outboxEnvelopes(1, created.id)) as unknown as Record<string, unknown>[];
      mutate(e);
      if (resign) e.sig = signEnvelope(e as never, privateKeyOf(node.identity));
      await scalar(nodeDb.ownerUrl, `update change_event set sync_status = 'rejected' where aggregate_id = $1 returning 1 as n`, [created.id]);
      return e;
    }
    const pushOne = async (e: Record<string, unknown>) => (await new CloudClient(node.identity).push([e as never], 'test')).results[0];

    it('rejects an event whose content was changed after signing', async () => {
      const e = await freshEvent((x) => ((x.payload as { counter: number }).counter = 999), false);
      expect(await pushOne(e)).toMatchObject({ status: 'rejected', error: 'bad_signature' });
    });

    it('rejects an event addressed to another tenant', async () => {
      const other = await signupLab(cloud, 'sync-other');
      const e = await freshEvent((x) => (x.tenant_id = other.tenantId));
      expect(await pushOne(e)).toMatchObject({ status: 'rejected', error: 'tenant_mismatch' });
    });

    it('rejects reference data pushed by a node', async () => {
      const e = await freshEvent((x) => {
        x.aggregate = 'app_user';
        x.type = 'app_user.upserted';
      });
      expect(await pushOne(e)).toMatchObject({ status: 'rejected', error: 'aggregate app_user cannot be written by a node' });
    });

    it("rejects a record for another branch", async () => {
      const b2 = await api(cloud).post('/api/v1/branches').set(bearer(lab.token)).send({ code: 'LHR', name: 'Lahore', kind: 'lab' }).expect(201);
      const e = await freshEvent((x) => ((x.payload as { branch_id: string }).branch_id = b2.body.id));
      expect(await pushOne(e)).toMatchObject({ status: 'rejected', error: 'A node may only create records for its own branch' });
    });

    it('flags clock skew but still accepts the event (OFF-015)', async () => {
      await probesOf(node).create(lab.tenantId, lab.ownerId, lab.branchId, 'skewed', 0);
      node.worker.useTransport(async (input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.sent_at) body.sent_at = new Date(Date.now() + 3 * 3600_000).toISOString();
        return fetch(input, { ...init, body: init?.body ? JSON.stringify(body) : undefined });
      });
      await node.worker.syncUntilIdle();
      node.worker.useTransport(fetch);
      expect(await scalar(cloudOwner(), `select count(*) as n from change_event where payload->>'label' = 'skewed' and 'clock_skew' = any(flags)`)).toBe(1);
    });

    it('refuses a reused enrollment token and a revoked node', async () => {
      await api(cloud).post('/api/v1/auth/reauth').set(bearer(lab.token)).send({ password: PASSWORD }).expect(204);
      const enrolled = await api(cloud).post('/api/v1/sync/nodes').set(bearer(lab.token)).send({ branch_id: lab.branchId, name: 'Spare' }).expect(201);
      const { registerNode } = await import('../src/sync/register');
      const url = node.identity.cloud_url;
      const spare = await registerNode(url, enrolled.body.enrollment_token);
      await expect(registerNode(url, enrolled.body.enrollment_token)).rejects.toThrow(/401/);

      await api(cloud).post(`/api/v1/sync/nodes/${spare.node_id}/revoke`).set(bearer(lab.token)).expect(204);
      await expect(new CloudClient(spare).pull(0)).rejects.toThrow(/401/);
    });

    it('the cloud lists nodes with how far behind the feed they are', async () => {
      await node.worker.syncUntilIdle();
      const res = await api(cloud).get('/api/v1/sync/nodes').set(bearer(lab.token)).expect(200);
      const me = res.body.items.find((n: { id: string }) => n.id === node.identity.node_id);
      expect(me.status).toBe('active');
      expect(me.last_push_at).toBeTruthy();
    });
  });

  /** Reads outbox rows back as signed envelopes, as the worker would send them. */
  async function outboxEnvelopes(limit: number, aggregateId?: string) {
    const { Client } = await import('pg');
    const c = new Client({ connectionString: nodeDb.ownerUrl });
    await c.connect();
    const { rows } = await c.query(
      `select event_id, tenant_id, node_id, node_seq::int as node_seq, aggregate, aggregate_id, type, base_version, new_version,
              hlc, local_time, depends_on, payload, payload_schema
         from change_event where node_id = $1 and ($2::uuid is null or aggregate_id = $2) order by node_seq desc limit $3`,
      [node.identity.node_id, aggregateId ?? null, limit],
    );
    await c.end();
    const key = privateKeyOf(node.identity);
    return rows.map((r) => {
      const u = { ...r, local_time: new Date(r.local_time).toISOString() };
      return { ...u, sig: signEnvelope(u, key) };
    });
  }
});

async function scalarText(ownerUrl: string, sql: string, params: unknown[] = []): Promise<string> {
  const { Client } = await import('pg');
  const c = new Client({ connectionString: ownerUrl });
  await c.connect();
  try {
    return String((await c.query(sql, params)).rows[0].n);
  } finally {
    await c.end();
  }
}
