import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import { CloudClient } from '../src/sync/cloud-client';
import { signEnvelope } from '../src/sync/envelope';
import { privateKeyOf } from '../src/sync/node-identity';
import { api, bearer, db, Lab, PASSWORD, signupLab, startApp } from './harness';
import { createDatabase, enrollNode, nodeLogin, NodeHandle, offline, scalar, startNode } from './sync-harness';

/**
 * M3 exit gate (spec section 17): AC-E2E-001 with payment, and the offline
 * scenarios that need two branches or a crash: OFF-002, 004, 006, 007.
 * (OFF-001/003/005/008/009 are in sync.spec, OFF-010/013 in billing.spec,
 * OFF-011/012 in clinical-workflow.spec, OFF-015 in sync.spec; OFF-014 is M4.)
 */
describe('Offline acceptance scenarios across two branches', () => {
  let cloud: INestApplication;
  let lab: Lab;
  let lhrBranch: string;
  const nodes: Record<'khi' | 'lhr', { handle: NodeHandle; db: { appUrl: string; ownerUrl: string }; token: string }> = {} as never;
  const staff: Record<string, string> = {};

  const n = (b: 'khi' | 'lhr') => api(nodes[b].handle.app);
  const owner = (b: 'khi' | 'lhr') => bearer(nodes[b].token);
  const offlineAll = async () => {
    for (const b of ['khi', 'lhr'] as const) {
      nodes[b].handle.worker.useTransport(offline);
      await nodes[b].handle.worker.runOnce();
    }
  };
  const onlineAll = async () => {
    for (const b of ['khi', 'lhr'] as const) {
      nodes[b].handle.worker.useTransport(fetch);
      const r = await nodes[b].handle.worker.syncUntilIdle();
      expect(r.error).toBeUndefined();
    }
  };

  beforeAll(async () => {
    cloud = await startApp();
    lab = await signupLab(cloud, 'twobr');
    lhrBranch = (await api(cloud).post('/api/v1/branches').set(bearer(lab.token)).send({ code: 'LHR', name: 'Lahore', kind: 'lab' }).expect(201)).body.id;
    await api(cloud).post('/api/v1/auth/reauth').set(bearer(lab.token)).send({ password: PASSWORD }).expect(204);
    await api(cloud).patch('/api/v1/tenant/settings').set(bearer(lab.token)).send({ offline_authorization: true }).expect(200);
    const roles = (await api(cloud).get('/api/v1/roles').set(bearer(lab.token))).body.items as { id: string; name: string }[];
    const role = (name: string) => roles.find((r) => r.name === name)!.id;
    for (const [u, r] of [['recep', 'Receptionist'], ['phleb', 'Phlebotomist'], ['tech', 'Laboratory Technician'], ['tech2', 'Laboratory Technician'], ['path', 'Pathologist']]) {
      await api(cloud).post('/api/v1/users').set(bearer(lab.token))
        .send({ username: u, display_name: u, password: 'staff-password-1', roles: [{ role_id: role(r), branch_ids: [lab.branchId] }] }).expect(201);
    }
    for (const [b, branchId] of [['khi', lab.branchId], ['lhr', lhrBranch]] as const) {
      const dbs = await createDatabase(`off${b}`);
      const handle = await startNode(await enrollNode(cloud, lab, `${b} server`, branchId), dbs.appUrl);
      handle.worker.useTransport(fetch);
      expect((await handle.worker.syncUntilIdle()).error).toBeUndefined();
      nodes[b] = { handle, db: dbs, token: await nodeLogin(handle, lab.slug) };
    }
    for (const u of ['recep', 'phleb', 'tech', 'tech2', 'path']) staff[u] = await nodeLogin(nodes.khi.handle, lab.slug, u, 'staff-password-1');
  }, 120_000);

  afterAll(async () => {
    for (const b of ['khi', 'lhr'] as const) await nodes[b]?.handle.app.close();
    await cloud?.close();
  });

  it('AC-E2E-001: the whole visit offline, including payment and receipt; after reconnecting nothing is lost or doubled', async () => {
    const as = (u: string) => bearer(staff[u]);
    const k = () => api(nodes.khi.handle.app);
    await offlineAll();

    const p = (await k().post('/api/v1/patients').set(as('recep')).send({ given_name: 'Ayesha', family_name: 'Khan', sex: 'F', birth_date: '1990-05-14', confirm_not_duplicate: true }).expect(201)).body;
    const o = (await k().post('/api/v1/orders').set(as('recep')).send({ patient_id: p.id, items: ['CBC', 'LIPID'], priority: 'routine' }).expect(201)).body;
    for (const s of o.specimens) {
      await k().post(`/api/v1/specimens/${s.id}/collect`).set(as('phleb')).send({ accession: s.accession_no }).expect(200);
      await k().post('/api/v1/specimens/receive').set(as('tech')).send({ accession: s.accession_no }).expect(200);
    }
    const values: Record<string, Record<string, number>> = { CBC: { HGB: 12.8, RBC: 4.5, HCT: 39, WBC: 6.1, PLT: 240 }, LIPID: { CHOL: 180, TG: 120, HDL: 55 } };
    for (const i of o.items) {
      await k().post(`/api/v1/order-items/${i.id}/results`).set(as('tech')).send({ values: values[i.test_code] }).expect(200);
      await k().post(`/api/v1/order-items/${i.id}/verify`).set(as('tech2')).expect(200);
    }
    await k().post('/api/v1/auth/reauth').set(as('path')).send({ password: 'staff-password-1' }).expect(204);
    await k().post('/api/v1/results/authorize').set(as('path')).send({ order_item_ids: o.items.map((i: { id: string }) => i.id) }).expect(200);
    const report = (await k().post(`/api/v1/orders/${o.id}/report`).set(as('path')).send({}).expect(201)).body;
    expect(report).toMatchObject({ status: 'final', issued_offline: true });

    const inv = (await k().get(`/api/v1/orders/${o.id}/invoice`).set(as('recep')).expect(200)).body;
    // BIL-010: the cashier's drawer is opened offline too.
    await k().post('/api/v1/shifts').set(as('recep')).send({ opening_float_minor: 5000 }).expect(201);
    const payment = (await k().post(`/api/v1/invoices/${inv.id}/payments`).set(as('recep')).set('Idempotency-Key', randomUUID())
      .send({ method: 'cash', amount_minor: inv.total_minor }).expect(201)).body;
    expect(payment).toMatchObject({ issued_offline: true, balance_after_minor: 0 });

    await onlineAll();
    const cloudDb = db().ownerUrl;
    const same = async (sql: string, params: unknown[]) => expect(await scalar(cloudDb, sql, params)).toBe(await scalar(nodes.khi.db.ownerUrl, sql, params));
    expect(await scalar(cloudDb, 'select count(*) as n from patient where id = $1', [p.id])).toBe(1);
    expect(await scalar(cloudDb, 'select count(*) as n from lab_order where id = $1', [o.id])).toBe(1);
    await same('select count(*) as n from specimen where order_id = $1', [o.id]);
    await same(`select count(*) as n from result where order_id = $1 and status = 'authorized'`, [o.id]);
    await same('select count(*) as n from report_version v join report r on r.id = v.report_id where r.order_id = $1', [o.id]);
    expect(await scalar(cloudDb, 'select count(*) as n from payment where invoice_id = $1', [inv.id])).toBe(1);
    expect(await scalar(cloudDb, 'select coalesce(sum(amount_minor), 0) as n from payment where invoice_id = $1', [inv.id])).toBe(inv.total_minor);
    expect(await scalar(cloudDb, `select count(*) as n from change_event where tenant_id = $1 and sync_status = 'conflict'`, [lab.tenantId])).toBe(0);
    // Every step is auditable: the branch's audit chain reached the cloud intact.
    await same('select count(*) as n from audit_event where node_id = $1', [nodes.khi.handle.identity.node_id]);
    const verify = await api(cloud).get('/api/v1/audit/verify').set(bearer(lab.token)).expect(200);
    expect(verify.body.intact).toBe(true);
  });

  it('OFF-002: 100 patients registered offline on two branches keep unique ids and numbers and all arrive', async () => {
    await offlineAll();
    const register = (b: 'khi' | 'lhr', i: number) =>
      n(b).post('/api/v1/patients').set(owner(b)).send({ given_name: `Off002-${b}-${i}`, sex: i % 2 ? 'F' : 'M', confirm_not_duplicate: true }).expect(201);
    const created = await Promise.all([
      ...Array.from({ length: 50 }, (_, i) => register('khi', i)),
      ...Array.from({ length: 50 }, (_, i) => register('lhr', i)),
    ]);
    const ids = created.map((r) => r.body.id);
    const mrns = created.map((r) => r.body.mrn);
    expect(new Set(ids).size).toBe(100);
    expect(new Set(mrns).size).toBe(100);
    expect(mrns.filter((m) => m.startsWith('KHI-'))).toHaveLength(50);
    expect(mrns.filter((m) => m.startsWith('LHR-'))).toHaveLength(50);
    await onlineAll();
    expect(await scalar(db().ownerUrl, `select count(*) as n from patient where given_name like 'Off002-%'`)).toBe(100);
  });

  it('OFF-007: two branches offline register the same person; both records are kept and flagged for a person to merge', async () => {
    await offlineAll();
    const person = { given_name: 'Zainab', family_name: 'Ali', sex: 'F', birth_date: '1985-03-03', identifiers: [{ type: 'CNIC', value: '35202-7654321-0' }] };
    const a = (await n('khi').post('/api/v1/patients').set(owner('khi')).send(person).expect(201)).body;
    const b = (await n('lhr').post('/api/v1/patients').set(owner('lhr')).send(person).expect(201)).body;
    await onlineAll();
    expect(await scalar(db().ownerUrl, 'select count(*) as n from patient where id = any($1)', [[a.id, b.id]])).toBe(2);
    const cases = (await api(cloud).get('/api/v1/sync/conflicts?status=open').set(bearer(lab.token))).body.items
      .filter((c: { kind: string; detail: { patient_id: string } }) => c.kind === 'possible_duplicate' && [a.id, b.id].includes(c.detail.patient_id));
    expect(cases.length).toBe(1);
  });

  it('OFF-006: a stale edit of a result that has since been authorized never overwrites it', async () => {
    const k = () => api(nodes.khi.handle.app);
    const as = (u: string) => bearer(staff[u]);
    const p = (await k().post('/api/v1/patients').set(as('recep')).send({ given_name: 'Stale', sex: 'M', birth_date: '1970-01-01', confirm_not_duplicate: true }).expect(201)).body;
    const o = (await k().post('/api/v1/orders').set(as('recep')).send({ patient_id: p.id, items: ['GLUF'], priority: 'routine' }).expect(201)).body;
    const s = o.specimens[0];
    await k().post(`/api/v1/specimens/${s.id}/collect`).set(as('phleb')).send({ accession: s.accession_no }).expect(200);
    await k().post('/api/v1/specimens/receive').set(as('tech')).send({ accession: s.accession_no }).expect(200);
    await k().post(`/api/v1/order-items/${o.items[0].id}/results`).set(as('tech')).send({ values: { GLU: 92 } }).expect(200);

    // Keep a copy of the "entered" event as another device would still hold it.
    const c = new Client({ connectionString: nodes.khi.db.ownerUrl });
    await c.connect();
    const { rows } = await c.query(
      `select event_id, tenant_id, node_id, node_seq::int as node_seq, aggregate, aggregate_id, type, base_version, new_version, hlc, local_time,
              depends_on, payload, payload_schema from change_event where aggregate = 'result' and type = 'result.created'
          and payload->'root'->>'order_item_id' = $1`,
      [o.items[0].id],
    );
    const maxSeq = (await c.query('select max(node_seq)::int as m from change_event where node_id = $1', [nodes.khi.handle.identity.node_id])).rows[0].m;
    await c.end();
    await k().post(`/api/v1/order-items/${o.items[0].id}/verify`).set(as('tech2')).expect(200); // GLUF releases on verification
    await onlineAll();

    // The stale device now sends its edit: value 150 on top of version 1.
    const stale = { ...rows[0], local_time: new Date(rows[0].local_time).toISOString(), event_id: randomUUID(), node_seq: maxSeq + 10_000, type: 'result.updated' };
    stale.payload.root.value_numeric = '150';
    stale.payload.root.version = 2;
    stale.payload.transition = { action: 'enter' };
    stale.base_version = 1;
    stale.new_version = 2;
    const res = await new CloudClient(nodes.khi.handle.identity).push([{ ...stale, sig: signEnvelope(stale, privateKeyOf(nodes.khi.handle.identity)) }], 'test');
    expect(res.results[0].status).toBe('conflict');
    const cloudValue = await scalar(db().ownerUrl, `select value_numeric as n from result where order_item_id = $1`, [o.items[0].id]);
    expect(cloudValue).toBe(92);
    expect(await scalar(db().ownerUrl, `select count(*) as n from result where order_item_id = $1 and status = 'authorized'`, [o.items[0].id])).toBe(1);
  });

  it('OFF-004: a server cut off mid-work keeps every committed result, and an interrupted change leaves nothing behind', async () => {
    const as = (u: string) => bearer(staff[u]);
    const k = () => api(nodes.khi.handle.app);
    await offlineAll();
    const p = (await k().post('/api/v1/patients').set(as('recep')).send({ given_name: 'Power', sex: 'F', birth_date: '1995-09-09', confirm_not_duplicate: true }).expect(201)).body;
    const o = (await k().post('/api/v1/orders').set(as('recep')).send({ patient_id: p.id, items: ['ELEC'], priority: 'stat' }).expect(201)).body;
    const s = o.specimens[0];
    await k().post(`/api/v1/specimens/${s.id}/collect`).set(as('phleb')).send({ accession: s.accession_no }).expect(200);
    await k().post('/api/v1/specimens/receive').set(as('tech')).send({ accession: s.accession_no }).expect(200);
    await k().post(`/api/v1/order-items/${o.items[0].id}/results`).set(as('tech')).send({ values: { NA: 139, K: 4.2, CL: 101 } }).expect(200);

    // A change in flight when the power goes: its transaction is cut before commit.
    const owner = nodes.khi.db.ownerUrl;
    const inflight = new Client({ connectionString: owner });
    inflight.on('error', () => {}); // this connection is about to be cut on purpose
    await inflight.connect();
    await inflight.query('begin');
    await inflight.query(`update result set value_numeric = 999 where order_item_id = $1 and parameter_code = 'NA'`, [o.items[0].id]);
    const pid = (await inflight.query('select pg_backend_pid() as p')).rows[0].p;

    // Cut every connection to the branch database, as a crash or power loss would, then bring the server back.
    const killer = new Client({ connectionString: owner });
    await killer.connect();
    await killer.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()`);
    await killer.end();
    await inflight.end().catch(() => {});
    expect(pid).toBeGreaterThan(0);
    await nodes.khi.handle.app.close().catch(() => {});
    nodes.khi.handle = await startNode(nodes.khi.handle.identity, nodes.khi.db.appUrl);

    expect(await scalar(owner, `select value_numeric as n from result where order_item_id = $1 and parameter_code = 'NA'`, [o.items[0].id])).toBe(139);
    expect(await scalar(owner, `select count(*) as n from result where order_item_id = $1 and status = 'entered'`, [o.items[0].id])).toBe(3);
    expect(await scalar(owner, `select count(*) as n from change_event where sync_status = 'pending' and aggregate = 'result'`, [])).toBeGreaterThanOrEqual(3);

    nodes.khi.handle.worker.useTransport(fetch);
    expect((await nodes.khi.handle.worker.syncUntilIdle()).error).toBeUndefined();
    expect(await scalar(db().ownerUrl, `select count(*) as n from result where order_item_id = $1`, [o.items[0].id])).toBe(3);
  });
});
