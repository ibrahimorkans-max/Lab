import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import { CloudClient } from '../src/sync/cloud-client';
import { signEnvelope } from '../src/sync/envelope';
import { privateKeyOf } from '../src/sync/node-identity';
import { StorageService } from '../src/sync/storage.service';
import { api, bearer, db, Lab, signupLab, startApp } from './harness';
import { createDatabase, enrollNode, nodeLogin, NodeHandle, offline, scalar, startNode } from './sync-harness';

/** M3: billing (spec module 11), audit chain sync (AUD-001), disk-full safety (OFF-013). */
describe('Billing on a Branch Node', () => {
  let cloud: INestApplication;
  let lab: Lab;
  let node: NodeHandle;
  let nodeDb: { appUrl: string; ownerUrl: string };
  const t: Record<string, string> = {};
  const n = () => api(node.app);
  const as = (who: string) => bearer(t[who]);
  const key = () => randomUUID();

  async function goOffline() {
    node.worker.useTransport(offline);
    await node.worker.runOnce();
  }
  async function goOnline() {
    node.worker.useTransport(fetch);
    const r = await node.worker.syncUntilIdle();
    expect(r.error).toBeUndefined();
  }
  async function newOrder(items = ['CBC', 'LIPID'], extra: Record<string, unknown> = {}, who = 'recep') {
    const p = await n().post('/api/v1/patients').set(as('recep'))
      .send({ given_name: 'Bill', family_name: `Payer ${randomUUID().slice(0, 6)}`, sex: 'M', birth_date: '1980-01-01', confirm_not_duplicate: true }).expect(201);
    const o = await n().post('/api/v1/orders').set(as(who)).send({ patient_id: p.body.id, items, priority: 'routine', ...extra });
    return o;
  }
  const invoiceOf = async (orderId: string) => (await n().get(`/api/v1/orders/${orderId}/invoice`).set(as('recep')).expect(200)).body;
  const pay = (invoiceId: string, body: Record<string, unknown>, idem: string = key(), who = 'recep') =>
    n().post(`/api/v1/invoices/${invoiceId}/payments`).set(as(who)).set('Idempotency-Key', idem).send(body);

  beforeAll(async () => {
    cloud = await startApp();
    lab = await signupLab(cloud, 'bill');
    const roles = (await api(cloud).get('/api/v1/roles').set(bearer(lab.token))).body.items as { id: string; name: string }[];
    const role = (name: string) => roles.find((r) => r.name === name)!.id;
    for (const [username, roleName] of [['recep', 'Receptionist'], ['cashier', 'Cashier / Accountant'], ['manager', 'Branch Manager']]) {
      await api(cloud).post('/api/v1/users').set(bearer(lab.token))
        .send({ username, display_name: username, password: 'staff-password-1', roles: [{ role_id: role(roleName), branch_ids: [lab.branchId] }] })
        .expect(201);
    }
    nodeDb = await createDatabase('billnode');
    node = await startNode(await enrollNode(cloud, lab), nodeDb.appUrl);
    await goOnline();
    for (const u of ['recep', 'cashier', 'manager']) t[u] = await nodeLogin(node, lab.slug, u, 'staff-password-1');
    t.owner = await nodeLogin(node, lab.slug);
    // BIL-010: cash is taken into an open shift (the shift rules have their own suite).
    for (const u of ['recep', 'cashier']) await n().post('/api/v1/shifts').set(as(u)).send({ opening_float_minor: 0 }).expect(201);
  }, 90_000);

  afterAll(async () => {
    await node?.app.close();
    await cloud?.close();
  });

  it('issues the invoice with the order, from the frozen prices (BIL-001)', async () => {
    const o = (await newOrder()).body;
    const inv = await invoiceOf(o.id);
    expect(inv.invoice_no).toMatch(/^KHI-INV-\d{2}-\d{6}$/);
    expect(inv).toMatchObject({ subtotal_minor: 230000, discount_minor: 0, tax_minor: 0, total_minor: 230000, balance_minor: 230000, paid_minor: 0 });
    expect(inv.lines.map((l: { description: string; line_total_minor: number }) => [l.description, l.line_total_minor]))
      .toEqual([['Complete Blood Count', 80000], ['Lipid Profile', 150000]]);
  });

  it('takes split payments, refuses overpayment, and numbers receipts without gaps (BIL-003/006)', async () => {
    const inv = await invoiceOf((await newOrder()).body.id);
    const first = await pay(inv.id, { method: 'cash', amount_minor: 100000 }).expect(201);
    const over = await pay(inv.id, { method: 'card', amount_minor: 200000 }).expect(409);
    expect(over.body).toMatchObject({ code: 'overpayment', balance_minor: 130000 });
    const second = await pay(inv.id, { method: 'card', amount_minor: 130000, reference: 'SLIP-4471' }).expect(201);
    const [a, b] = [first.body.receipt_no, second.body.receipt_no].map((r: string) => Number(r.slice(-6)));
    expect(b).toBe(a + 1); // the refused overpayment did not burn a number
    expect(second.body).toMatchObject({ method: 'card', reference: 'SLIP-4471', balance_after_minor: 0 });
    expect((await invoiceOf(inv.order_id)).balance_minor).toBe(0);
  });

  it('a retried payment with the same Idempotency-Key is charged once (BIL-004)', async () => {
    const inv = await invoiceOf((await newOrder(['GLUF'])).body.id);
    const idem = key();
    const a = await pay(inv.id, { method: 'cash', amount_minor: 10000 }, idem).expect(201);
    const b = await pay(inv.id, { method: 'cash', amount_minor: 10000 }, idem).expect(201);
    expect(b.body).toMatchObject({ id: a.body.id, receipt_no: a.body.receipt_no, replayed: true });
    expect((await invoiceOf(inv.order_id)).paid_minor).toBe(10000);
    await pay(inv.id, { method: 'cash', amount_minor: 10000 }, '').expect(400);
  });

  it('OFF-010: a receipt issued offline is marked so and is traceable in the cloud after sync', async () => {
    const inv = await invoiceOf((await newOrder(['CBC'])).body.id);
    await goOffline();
    const r = await pay(inv.id, { method: 'cash', amount_minor: 80000 }).expect(201);
    expect(r.body.issued_offline).toBe(true);
    const receipt = await n().get(`/api/v1/payments/${r.body.id}/receipt`).set(as('recep')).expect(200);
    expect(receipt.body).toMatchObject({ receipt_no: r.body.receipt_no, issued_offline: true, amount_minor: 80000 });
    await goOnline();
    expect(await scalar(db().ownerUrl, 'select count(*) as n from payment where id = $1 and receipt_no = $2 and issued_offline', [r.body.id, r.body.receipt_no])).toBe(1);
  });

  it('discounts above the limit need a supervisor at the desk (BIL-007)', async () => {
    const denied = await newOrder(['CBC'], { discount: { percent: 10, reason: 'Staff family' } });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('discount_approval_required');

    const wrongPw = await newOrder(['CBC'], { discount: { percent: 10, reason: 'Staff family', approver: { username: 'manager', password: 'nope-nope' } } });
    expect(wrongPw.body.code).toBe('approver_invalid');

    const ok = await newOrder(['CBC'], { discount: { percent: 10, reason: 'Staff family', approver: { username: 'manager', password: 'staff-password-1' } } });
    expect(ok.status).toBe(201);
    const inv = await invoiceOf(ok.body.id);
    expect(inv).toMatchObject({ subtotal_minor: 80000, discount_minor: 8000, total_minor: 72000, discount_reason: 'Staff family' });
  });

  it('cancelling a paid test issues a credit note; the refund needs a cashier and a fresh password (BIL-008/009)', async () => {
    const o = (await newOrder()).body;
    const inv = await invoiceOf(o.id);
    const payment = (await pay(inv.id, { method: 'cash', amount_minor: 230000 }).expect(201)).body;
    const lipid = o.items.find((i: { test_code: string }) => i.test_code === 'LIPID');
    await n().post(`/api/v1/orders/${o.id}/items/${lipid.id}/cancel`).set(as('owner')).send({ reason: 'Patient was not fasting' }).expect(201);

    const after = await invoiceOf(o.id);
    expect(after.credit_notes).toHaveLength(1);
    expect(after.credit_notes[0]).toMatchObject({ amount_minor: 150000, reason: 'Patient was not fasting' });
    expect(after.credit_notes[0].credit_no).toMatch(/^KHI-CN-/);
    expect(after.total_minor).toBe(230000); // the invoice itself is not edited
    expect(after).toMatchObject({ balance_minor: -150000, refund_due_minor: 150000 });

    await n().post(`/api/v1/payments/${payment.id}/refunds`).set(as('recep')).set('Idempotency-Key', key()).send({ amount_minor: 150000, reason: 'Cancelled test' }).expect(403);
    const noReauth = await n().post(`/api/v1/payments/${payment.id}/refunds`).set(as('cashier')).set('Idempotency-Key', key()).send({ amount_minor: 150000, reason: 'Cancelled test' }).expect(403);
    expect(noReauth.body.code).toBe('reauth_required');
    await n().post('/api/v1/auth/reauth').set(as('cashier')).send({ password: 'staff-password-1' }).expect(204);
    const tooMuch = await n().post(`/api/v1/payments/${payment.id}/refunds`).set(as('cashier')).set('Idempotency-Key', key()).send({ amount_minor: 230001, reason: 'x x x' }).expect(409);
    expect(tooMuch.body.code).toBe('refund_exceeds_payment');
    const refunded = await n().post(`/api/v1/payments/${payment.id}/refunds`).set(as('cashier')).set('Idempotency-Key', key()).send({ amount_minor: 150000, reason: 'Cancelled test' }).expect(201);
    expect(refunded.body).toMatchObject({ balance_minor: 0, refund_due_minor: 0, refunded_minor: 150000 });
  });

  it('lists open balances by age (BIL-012)', async () => {
    const o = (await newOrder(['TSH'])).body;
    const res = await n().get('/api/v1/billing/outstanding').set(as('recep')).expect(200);
    const row = res.body.items.find((r: { order_id: string }) => r.order_id === o.id);
    expect(row).toMatchObject({ balance_minor: 160000, bucket: '0-30' });
    expect(res.body.buckets['0-30']).toBeGreaterThanOrEqual(160000);
  });

  it("the day's report is provisional until the branch has synced (BIL-014)", async () => {
    await goOffline();
    const inv = await invoiceOf((await newOrder(['UPT'])).body.id);
    await pay(inv.id, { method: 'wallet', amount_minor: 40000, reference: 'JC-99' }).expect(201);
    const before = (await n().get('/api/v1/billing/daily').set(as('manager')).expect(200)).body;
    expect(before.provisional).toBe(true);
    expect(before.by_method.find((m: { method: string }) => m.method === 'wallet').amount_minor).toBeGreaterThanOrEqual(40000);
    expect(before.collected_minor).toBe(before.by_method.reduce((s: number, m: { amount_minor: number }) => s + m.amount_minor, 0));
    expect(before.net_collected_minor).toBe(before.collected_minor - before.refunds.amount_minor);
    await goOnline();
    expect((await n().get('/api/v1/billing/daily').set(as('manager')).expect(200)).body.provisional).toBe(false);
  });

  it('the cloud refuses money that does not add up, even in a validly signed event (spec 4.4 #16)', async () => {
    const inv = await invoiceOf((await newOrder(['GLUF'])).body.id);
    await goOnline();
    await goOffline();
    await pay(inv.id, { method: 'cash', amount_minor: 30000 }).expect(201);
    // Forge the pending payment event: same signature key, but more money than the invoice total.
    const c = new Client({ connectionString: nodeDb.ownerUrl });
    await c.connect();
    const { rows } = await c.query(
      `select event_id, tenant_id, node_id, node_seq::int as node_seq, aggregate, aggregate_id, type, base_version, new_version, hlc, local_time,
              depends_on, payload, payload_schema from change_event where aggregate_id = $1 and sync_status = 'pending' order by node_seq desc limit 1`,
      [inv.id],
    );
    await c.query(`update change_event set sync_status = 'rejected' where event_id = $1`, [rows[0].event_id]);
    await c.end();
    const e = { ...rows[0], local_time: new Date(rows[0].local_time).toISOString() };
    e.payload.append.payment[0].amount_minor = 999999;
    const res = await new CloudClient(node.identity).push([{ ...e, sig: signEnvelope(e, privateKeyOf(node.identity)) }], 'test');
    expect(res.results[0].status).toBe('conflict');
    const conflict = await scalarText(db().ownerUrl, `select kind as n from sync_conflict where event_id = $1`, [e.event_id]);
    expect(conflict).toBe('invariant_violation');
    expect(await scalar(db().ownerUrl, 'select count(*) as n from payment where invoice_id = $1', [inv.id])).toBe(0);
    node.worker.useTransport(fetch);
  });

  it("the node's audit chain reaches the cloud, and a rewritten entry is refused (AUD-001)", async () => {
    await goOnline();
    const nodeCount = await scalar(nodeDb.ownerUrl, 'select count(*) as n from audit_event where node_id = $1', [node.identity.node_id]);
    expect(nodeCount).toBeGreaterThan(10);
    expect(await scalar(db().ownerUrl, 'select count(*) as n from audit_event where node_id = $1', [node.identity.node_id])).toBe(nodeCount);

    // The cloud checks the node chain it now holds like any other.
    const verify = await api(cloud).get('/api/v1/audit/verify').set(bearer(lab.token)).expect(200);
    expect(verify.body.intact).toBe(true);

    // Rewrite a not-yet-sent entry directly in the node database.
    await goOffline();
    await newOrder(['GLUF']);
    const c = new Client({ connectionString: nodeDb.ownerUrl });
    await c.connect();
    await c.query(`update audit_event set reason = 'rewritten' where node_id = $1 and seq = (select max(seq) from audit_event where node_id = $1)`, [node.identity.node_id]);
    await c.end();
    node.worker.useTransport(fetch);
    const r = await node.worker.syncUntilIdle();
    expect(r.error).toMatch(/audit_chain_broken/);
    const status = (await n().get('/api/v1/sync/status').set(as('owner')).expect(200)).body;
    expect(status.connection).toBe('sync_error');
    expect(status.last_error).toMatch(/audit/i);
  });

  it('OFF-013: on a full disk, writes are refused with a clear message and nothing is half-saved', async () => {
    const storage = node.app.get(StorageService);
    storage.useProbe(async () => ({ total: 100_000, free: 3_000 }));
    const before = await scalar(nodeDb.ownerUrl, 'select count(*) as n from patient');
    const res = await n().post('/api/v1/patients').set(as('recep')).send({ given_name: 'Full', sex: 'F', confirm_not_duplicate: true }).expect(507);
    expect(res.body.code).toBe('storage_full');
    expect(await scalar(nodeDb.ownerUrl, 'select count(*) as n from patient')).toBe(before);
    await n().get('/api/v1/patients?q=Bill').set(as('recep')).expect(200);
    const status = (await n().get('/api/v1/sync/status').set(as('recep')).expect(200)).body;
    expect(status.storage).toMatchObject({ level: 'full', used_pct: 97 });

    storage.useProbe(async () => ({ total: 100_000, free: 12_000 }));
    expect((await n().get('/api/v1/sync/status').set(as('recep'))).body.storage.level).toBe('warning');
    await n().post('/api/v1/patients').set(as('recep')).send({ given_name: 'Room', sex: 'F', confirm_not_duplicate: true }).expect(201);
  });
});

async function scalarText(url: string, sql: string, params: unknown[]): Promise<string> {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return String((await c.query(sql, params)).rows[0].n);
  } finally {
    await c.end();
  }
}

