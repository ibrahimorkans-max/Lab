import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import { stockInvariantError } from '../src/inventory/aggregate';
import { DbService } from '../src/db/db.service';
import { InventoryService } from '../src/inventory/inventory.service';
import { api, bearer, db, Lab, signupLab, startApp } from './harness';
import { createDatabase, enrollNode, nodeLogin, NodeHandle, offline, scalar, startNode } from './sync-harness';

/** Deterministic random numbers, so a failing property run can be replayed from its seed. */
function rng(seed: number) {
  let s = seed >>> 0;
  const next = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  return { next, int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), pick: <T,>(xs: T[]) => xs[Math.floor(next() * xs.length)] };
}

/** M5: cash shifts and expenses, inventory, appointments and the phlebotomist's offline day. */
describe('Operations on a Branch Node (M5)', () => {
  let cloud: INestApplication;
  let lab: Lab;
  let node: NodeHandle;
  let nodeDb: { appUrl: string; ownerUrl: string };
  const t: Record<string, string> = {};
  const n = () => api(node.app);
  const c = () => api(cloud);
  const as = (who: string) => bearer(t[who]);
  const STAFF_PW = 'staff-password-1';

  async function goOffline() {
    node.worker.useTransport(offline);
    await node.worker.runOnce();
  }
  async function goOnline() {
    node.worker.useTransport(fetch);
    const r = await node.worker.syncUntilIdle();
    expect(r.error).toBeUndefined();
  }
  async function patient(name = 'Patient') {
    return (await n().post('/api/v1/patients').set(as('recep'))
      .send({ given_name: name, family_name: randomUUID().slice(0, 8), sex: 'F', birth_date: '1985-05-05', confirm_not_duplicate: true }).expect(201)).body;
  }
  async function newOrder(items: string[]) {
    const p = await patient();
    return (await n().post('/api/v1/orders').set(as('recep')).send({ patient_id: p.id, items, priority: 'routine' }).expect(201)).body;
  }
  const invoiceOf = async (orderId: string) => (await n().get(`/api/v1/orders/${orderId}/invoice`).set(as('recep')).expect(200)).body;
  const pay = (who: string, invoiceId: string, body: Record<string, unknown>) =>
    n().post(`/api/v1/invoices/${invoiceId}/payments`).set(as(who)).set('Idempotency-Key', randomUUID()).send(body);
  const reauth = (who: string, pw = STAFF_PW) => n().post('/api/v1/auth/reauth').set(as(who)).send({ password: pw }).expect(204);
  async function ownerQuery<T = Record<string, unknown>>(url: string, sql: string, params: unknown[] = []): Promise<T[]> {
    const cl = new Client({ connectionString: url });
    await cl.connect();
    try {
      return (await cl.query(sql, params)).rows as T[];
    } finally {
      await cl.end();
    }
  }

  beforeAll(async () => {
    cloud = await startApp();
    lab = await signupLab(cloud, 'ops');
    const roles = (await c().get('/api/v1/roles').set(bearer(lab.token))).body.items as { id: string; name: string }[];
    const role = (name: string) => roles.find((r) => r.name === name)!.id;
    const staff: [string, string][] = [
      ['recep', 'Receptionist'], ['cashier', 'Cashier / Accountant'], ['cashier2', 'Cashier / Accountant'], ['stores', 'Inventory Manager'],
      ['tech', 'Laboratory Technician'], ['phleb', 'Phlebotomist'], ['phleb2', 'Phlebotomist'],
    ];
    for (const [username, roleName] of staff) {
      await c().post('/api/v1/users').set(bearer(lab.token))
        .send({ username, display_name: username, password: STAFF_PW, roles: [{ role_id: role(roleName), branch_ids: [lab.branchId] }] }).expect(201);
    }
    nodeDb = await createDatabase('opsnode');
    node = await startNode(await enrollNode(cloud, lab), nodeDb.appUrl);
    await goOnline();
    for (const [u] of staff) t[u] = await nodeLogin(node, lab.slug, u, STAFF_PW);
    t.owner = await nodeLogin(node, lab.slug);
  }, 120_000);

  afterAll(async () => {
    await node?.app.close();
    await cloud?.close();
  });

  // ==========================================================================
  describe('Cash shifts and expenses (BIL-010/011/015)', () => {
    it('cash needs an open shift; other methods do not; one open shift per person', async () => {
      const inv = await invoiceOf((await newOrder(['GLUF'])).id);
      const refused = await pay('cashier2', inv.id, { method: 'cash', amount_minor: 1000 }).expect(409);
      expect(refused.body.code).toBe('shift_required');
      const card = await pay('cashier2', inv.id, { method: 'card', amount_minor: 1000, reference: 'SLIP-1' }).expect(201);
      expect(await scalar(nodeDb.ownerUrl, 'select count(*) as n from payment where id = $1 and shift_id is null', [card.body.id])).toBe(1);

      expect((await n().get('/api/v1/shifts/current').set(as('cashier2')).expect(200)).body.shift).toBeNull();
      const s = (await n().post('/api/v1/shifts').set(as('cashier2')).send({ opening_float_minor: 50000 }).expect(201)).body;
      expect(s).toMatchObject({ status: 'open', opening_float_minor: 50000, expected_minor: 50000, kind: 'desk' });
      expect(s.shift_no).toMatch(/^KHI-SH-\d{2}-\d{6}$/);
      expect((await n().post('/api/v1/shifts').set(as('cashier2')).send({ opening_float_minor: 0 }).expect(409)).body.code).toBe('shift_already_open');
      await pay('cashier2', inv.id, { method: 'cash', amount_minor: 1000 }).expect(201);
      expect((await n().get('/api/v1/shifts/current').set(as('cashier2')).expect(200)).body.shift.expected_minor).toBe(51000);
      await n().post(`/api/v1/shifts/${s.id}/close`).set(as('cashier2')).send({ counted_minor: 51000 }).expect(201);
    });

    /**
     * M5 gate: shift reconciliation property. For random sequences of cash and
     * card payments, cash refunds and expenses, the expected drawer is always the
     * float plus cash in minus cash out, and closing freezes it.
     */
    it.each([11, 23, 37])('property: expected cash always equals float + cash in − cash out (seed %i)', async (seed) => {
      const r = rng(seed);
      const float = r.int(0, 20) * 1000;
      const shift = (await n().post('/api/v1/shifts').set(as('cashier')).send({ opening_float_minor: float }).expect(201)).body;
      const model = { cashIn: 0, cashOut: 0, expenses: 0, card: 0 };
      const cashPayments: { id: string; amount: number; refunded: number }[] = [];
      const drawerExpenses: { id: string; amount: number }[] = [];

      for (let step = 0; step < 18; step++) {
        const op = r.pick(['cash', 'cash', 'card', 'refund', 'expense', 'bank_expense', 'void']);
        if (op === 'cash' || op === 'card') {
          const inv = await invoiceOf((await newOrder([r.pick(['GLUF', 'CBC', 'TSH'])])).id);
          const amount = r.int(1, Math.floor(inv.total_minor / 100)) * 100;
          const p = (await pay('cashier', inv.id, { method: op, amount_minor: amount, ...(op === 'card' ? { reference: `S${step}` } : {}) }).expect(201)).body;
          if (op === 'cash') {
            model.cashIn += amount;
            cashPayments.push({ id: p.id, amount, refunded: 0 });
          } else model.card += amount;
        } else if (op === 'refund') {
          const p = cashPayments.find((x) => x.amount - x.refunded > 0);
          if (!p) continue;
          const amount = r.int(1, p.amount - p.refunded);
          await reauth('cashier');
          await n().post(`/api/v1/payments/${p.id}/refunds`).set(as('cashier')).set('Idempotency-Key', randomUUID())
            .send({ amount_minor: amount, reason: 'Property test refund' }).expect(201);
          p.refunded += amount;
          model.cashOut += amount;
        } else if (op === 'expense' || op === 'bank_expense') {
          const amount = r.int(1, 30) * 100;
          const e = (await n().post('/api/v1/expenses').set(as('cashier'))
            .send({ category: 'Supplies', amount_minor: amount, payee: 'Corner shop', paid_from: op === 'expense' ? 'drawer' : 'bank' }).expect(201)).body;
          if (op === 'expense') {
            model.expenses += amount;
            drawerExpenses.push({ id: e.id, amount });
          }
        } else if (op === 'void' && drawerExpenses.length) {
          const e = drawerExpenses.splice(r.int(0, drawerExpenses.length - 1), 1)[0];
          await n().post(`/api/v1/expenses/${e.id}/void`).set(as('cashier')).send({ reason: 'Entered twice' }).expect(201);
          model.expenses -= e.amount;
        }
        const live = (await n().get(`/api/v1/shifts/${shift.id}`).set(as('cashier')).expect(200)).body;
        expect(live.expected_minor).toBe(float + model.cashIn - model.cashOut - model.expenses);
      }

      const expected = float + model.cashIn - model.cashOut - model.expenses;
      const counted = expected + r.int(-5, 5) * 100;
      const closed = (await n().post(`/api/v1/shifts/${shift.id}/close`).set(as('cashier')).send({ counted_minor: counted }).expect(201)).body;
      expect(closed).toMatchObject({ status: 'closed', expected_minor: expected, counted_minor: counted, difference_minor: counted - expected });
      const byMethod = Object.fromEntries(closed.figures.by_method.map((m: { method: string; amount_minor: number }) => [m.method, m.amount_minor]));
      expect(byMethod.cash ?? 0).toBe(model.cashIn);
      expect(byMethod.card ?? 0).toBe(model.card);

      // Locked: no more cash into it, its frozen figures do not move, and its drawer expenses cannot be voided.
      const inv = await invoiceOf((await newOrder(['GLUF'])).id);
      expect((await pay('cashier', inv.id, { method: 'cash', amount_minor: 100 }).expect(409)).body.code).toBe('shift_required');
      if (drawerExpenses[0]) {
        expect((await n().post(`/api/v1/expenses/${drawerExpenses[0].id}/void`).set(as('cashier')).send({ reason: 'Too late' }).expect(409)).body.code).toBe('shift_closed');
      }
      const again = (await n().get(`/api/v1/shifts/${shift.id}`).set(as('cashier')).expect(200)).body;
      expect(again).toMatchObject({ expected_minor: expected, counted_minor: counted });
    }, 120_000);

    it('a closed shift is corrected by adjusting entries, which need billing:adjust_shift and a fresh password (BIL-011)', async () => {
      const shift = (await n().post('/api/v1/shifts').set(as('recep')).send({ opening_float_minor: 10000 }).expect(201)).body;
      const inv = await invoiceOf((await newOrder(['CBC'])).id);
      await pay('recep', inv.id, { method: 'cash', amount_minor: 30000 }).expect(201);
      const closed = (await n().post(`/api/v1/shifts/${shift.id}/close`).set(as('recep')).send({ counted_minor: 39500, note: 'Short 500' }).expect(201)).body;
      expect(closed).toMatchObject({ expected_minor: 40000, difference_minor: -500 });
      await n().post(`/api/v1/shifts/${shift.id}/adjustments`).set(as('recep')).send({ amount_minor: -500, reason: 'Change given twice' }).expect(403);
      await reauth('cashier');
      const adj = (await n().post(`/api/v1/shifts/${shift.id}/adjustments`).set(as('cashier')).send({ amount_minor: -500, reason: 'Change given twice' }).expect(201)).body;
      expect(adj).toMatchObject({ expected_minor: 40000, counted_minor: 39500, difference_minor: -500, adjustments_minor: -500, adjusted_difference_minor: 0 });
      expect(adj.adjustments[0]).toMatchObject({ amount_minor: -500, reason: 'Change given twice', by_name: 'cashier' });

      await goOnline();
      const [cloudShift] = await ownerQuery<{ status: string; expected_minor: string; counted_minor: string }>(
        db().ownerUrl, 'select status, expected_minor, counted_minor from cash_shift where id = $1', [shift.id]);
      expect(cloudShift).toMatchObject({ status: 'closed', expected_minor: '40000', counted_minor: '39500' });
      expect(await scalar(db().ownerUrl, 'select count(*) as n from shift_adjustment where shift_id = $1', [shift.id])).toBe(1);
      expect(await scalar(db().ownerUrl, 'select count(*) as n from payment where shift_id = $1', [shift.id])).toBe(1);
    });

    it('records expenses with a receipt image, and drawer expenses need an open shift (BIL-015)', async () => {
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
      const noShift = await n().post('/api/v1/expenses').set(as('cashier2'))
        .send({ category: 'Utilities', amount_minor: 2500, payee: 'K-Electric', paid_from: 'drawer' }).expect(409);
      expect(noShift.body.code).toBe('shift_required');
      const e = (await n().post('/api/v1/expenses').set(as('cashier2')).send({
        category: 'Utilities', amount_minor: 125000, payee: 'K-Electric', paid_from: 'bank', description: 'November bill',
        attachment: { name: 'bill.png', type: 'image/png', base64: png.toString('base64') },
      }).expect(201)).body;
      expect(e).toMatchObject({ status: 'recorded', has_attachment: true, paid_from: 'bank', shift_id: null });
      expect(e.expense_no).toMatch(/^KHI-EXP-\d{2}-\d{6}$/);
      const file = await n().get(`/api/v1/expenses/${e.id}/attachment`).set(as('cashier2')).expect(200);
      expect(file.headers['content-type']).toBe('image/png');
      expect(Buffer.compare(file.body as Buffer, png)).toBe(0);
      await n().post('/api/v1/expenses').set(as('cashier2'))
        .send({ category: 'Utilities', amount_minor: 1, payee: 'X', paid_from: 'bank', attachment: { name: 'x.exe', type: 'application/x-msdownload', base64: 'AA==' } })
        .expect(400);
      const list = (await n().get('/api/v1/expenses').set(as('cashier2')).expect(200)).body;
      expect(list.items.map((i: { id: string }) => i.id)).toContain(e.id);
      await goOnline();
      const [row] = await ownerQuery<{ attachment: Buffer }>(db().ownerUrl, 'select attachment from expense where id = $1', [e.id]);
      expect(Buffer.compare(row.attachment, png)).toBe(0);
    });
  });

  // ==========================================================================
  describe('Inventory (INV-001..007)', () => {
    const items: Record<string, { id: string }> = {};

    beforeAll(async () => {
      for (const [code, body] of Object.entries({
        GLUR: { name: 'Glucose reagent', kind: 'reagent', unit: 'test', pack_size: 100, default_min: 50, default_reorder: 200, consumption: [{ test_code: 'GLUF', qty: 1 }] },
        TSHR: { name: 'TSH reagent', kind: 'reagent', unit: 'test', pack_size: 50, default_min: 10, default_reorder: 50, consumption: [{ test_code: 'TSH', qty: 2 }] },
        TUBE: { name: 'Plain tube', kind: 'consumable', unit: 'pcs', pack_size: 100, default_min: 100, default_reorder: 500 },
      })) {
        items[code] = (await c().post('/api/v1/inventory/items').set(bearer(lab.token)).send({ code, ...body }).expect(201)).body;
      }
      await goOnline();
    });

    it('the item master is kept in the cloud and copied to the branch server (INV-001)', async () => {
      const onNode = (await n().get('/api/v1/inventory/items').set(as('stores')).expect(200)).body.items.map((i: { code: string }) => i.code);
      expect(onNode).toEqual(expect.arrayContaining(['GLUR', 'TSHR', 'TUBE']));
      await n().post('/api/v1/inventory/items').set(as('owner')).send({ code: 'NOPE', name: 'x', kind: 'consumable', unit: 'pcs', pack_size: 1 }).expect(409);
      const bad = await c().post('/api/v1/inventory/items').set(bearer(lab.token))
        .send({ code: 'BAD1', name: 'x', kind: 'reagent', unit: 'test', pack_size: 1, consumption: [{ test_code: 'NOTATEST', qty: 1 }] }).expect(400);
      expect(bad.body.code).toBe('unknown_test');
    });

    it('purchases go request → order → partial and full receipt, in packs (INV-006)', async () => {
      const po = (await n().post('/api/v1/inventory/purchase-orders').set(as('tech'))
        .send({ note: 'Running low', lines: [{ item_id: items.GLUR.id, packs: 3 }, { item_id: items.TUBE.id, packs: 2 }] }).expect(201)).body;
      expect(po).toMatchObject({ status: 'requested' });
      expect(po.po_no).toMatch(/^KHI-PO-\d{2}-\d{6}$/);
      await n().post(`/api/v1/inventory/purchase-orders/${po.id}/order`).set(as('tech')).send({ supplier: 'Medilab' }).expect(403);
      await n().post(`/api/v1/inventory/purchase-orders/${po.id}/receipts`).set(as('stores'))
        .send({ lines: [{ line_id: po.lines[0].id, packs: 1, lot_no: 'G-1', expiry_date: '2099-01-31' }] }).expect(409);
      const ordered = (await n().post(`/api/v1/inventory/purchase-orders/${po.id}/order`).set(as('stores')).send({ supplier: 'Medilab' }).expect(201)).body;
      expect(ordered).toMatchObject({ status: 'ordered', supplier: 'Medilab' });

      const [glu, tube] = ordered.lines;
      await n().post(`/api/v1/inventory/purchase-orders/${po.id}/receipts`).set(as('stores'))
        .send({ lines: [{ line_id: glu.id, packs: 1, lot_no: 'G-NOEXP' }] }).expect(400); // a reagent lot needs an expiry date
      const part = (await n().post(`/api/v1/inventory/purchase-orders/${po.id}/receipts`).set(as('stores'))
        .send({ lines: [{ line_id: glu.id, packs: 2, lot_no: 'G-100', expiry_date: '2099-06-30', location: 'Fridge 1' }] }).expect(201)).body;
      expect(part.status).toBe('partially_received');
      const over = await n().post(`/api/v1/inventory/purchase-orders/${po.id}/receipts`).set(as('stores'))
        .send({ lines: [{ line_id: glu.id, packs: 2, lot_no: 'G-101', expiry_date: '2099-07-31' }] }).expect(409);
      expect(over.body.code).toBe('over_receipt');
      const full = (await n().post(`/api/v1/inventory/purchase-orders/${po.id}/receipts`).set(as('stores')).send({
        lines: [{ line_id: glu.id, packs: 1, lot_no: 'G-100', expiry_date: '2099-06-30' }, { line_id: tube.id, packs: 2, lot_no: 'T-1' }],
      }).expect(201)).body;
      expect(full.status).toBe('received');
      expect(full.receipts).toHaveLength(3);
      await n().post(`/api/v1/inventory/purchase-orders/${po.id}/cancel`).set(as('stores')).send({ reason: 'Changed mind' }).expect(409);

      const stock = (await n().get('/api/v1/inventory/stock').set(as('stores')).expect(200)).body;
      const g = stock.items.find((i: { code: string }) => i.code === 'GLUR');
      expect(g.lots.find((l: { lot_no: string }) => l.lot_no === 'G-100').balance).toBe(300); // 3 packs of 100
      expect(stock.items.find((i: { code: string }) => i.code === 'TUBE').on_hand).toBe(200);
    });

    it('a result consumes its reagents once, from the lot that expires first, never an expired one (INV-004)', async () => {
      // A lot that expires sooner than G-100, and one already expired with stock in it.
      await n().post('/api/v1/inventory/stock').set(as('stores'))
        .send({ item_id: items.GLUR.id, lot_no: 'G-SOON', expiry_date: '2098-01-31', qty: 2, source: 'opening' }).expect(201);
      await n().post('/api/v1/inventory/stock').set(as('stores'))
        .send({ item_id: items.GLUR.id, lot_no: 'G-OLD', expiry_date: '2020-01-31', qty: 40, source: 'opening' }).expect(201);
      const lotOf = async (no: string) => (await n().get('/api/v1/inventory/stock').set(as('stores'))).body.items
        .find((i: { code: string }) => i.code === 'GLUR').lots.find((l: { lot_no: string }) => l.lot_no === no);
      const resulted = async () => {
        const o = await newOrder(['GLUF']);
        const s = o.specimens[0];
        await n().post(`/api/v1/specimens/${s.id}/collect`).set(as('phleb')).send({ accession: s.accession_no }).expect(200);
        await n().post('/api/v1/specimens/receive').set(as('tech')).send({ accession: s.accession_no }).expect(200);
        await n().post(`/api/v1/order-items/${o.items[0].id}/results`).set(as('tech')).send({ values: { GLU: 95 } }).expect(200);
        return o;
      };
      const o = await resulted();
      expect((await lotOf('G-SOON')).balance).toBe(1);
      // Saving the result again does not consume again.
      await n().post(`/api/v1/order-items/${o.items[0].id}/results`).set(as('tech')).send({ values: { GLU: 96 } }).expect(200);
      expect((await lotOf('G-SOON')).balance).toBe(1);
      await resulted();
      expect((await lotOf('G-SOON')).balance).toBe(0);
      await resulted(); // G-SOON is empty now: the next one with stock is G-100
      expect((await lotOf('G-100')).balance).toBe(299);
      expect((await lotOf('G-OLD')).balance).toBe(40);
      expect(await scalar(nodeDb.ownerUrl, `select count(*) as n from stock_movement where order_item_id = $1 and type = 'consume'`, [o.items[0].id])).toBe(1);
    }, 60_000);

    it('stock may go negative offline, is flagged, and alerts show low, expiring, expired and negative lots (INV-005/007)', async () => {
      await goOffline();
      const lot = (await n().post('/api/v1/inventory/stock').set(as('stores'))
        .send({ item_id: items.TSHR.id, lot_no: 'TS-1', expiry_date: '2099-01-01', qty: 3, source: 'opening' }).expect(201)).body;
      const mv = (await n().post(`/api/v1/inventory/lots/${lot.lot_id}/movements`).set(as('stores')).send({ type: 'issue', qty: 5 }).expect(201)).body;
      expect(mv).toMatchObject({ balance_after: -2, negative_balance: true });
      await n().post(`/api/v1/inventory/lots/${lot.lot_id}/movements`).set(as('tech')).send({ type: 'issue', qty: 1 }).expect(403);
      await n().post(`/api/v1/inventory/lots/${lot.lot_id}/movements`).set(as('stores')).send({ type: 'waste', qty: 1 }).expect(400); // needs a reason
      const soon = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
      await n().post('/api/v1/inventory/stock').set(as('stores')).send({ item_id: items.TUBE.id, lot_no: 'T-SOON', expiry_date: soon, qty: 5, source: 'opening' }).expect(201);

      const alerts = (await n().get('/api/v1/inventory/alerts').set(as('tech')).expect(200)).body;
      expect(alerts.negative.map((l: { lot_no: string }) => l.lot_no)).toContain('TS-1');
      expect(alerts.low_stock.map((i: { code: string }) => i.code)).toContain('TSHR');
      expect(alerts.expiring.map((l: { lot_no: string }) => l.lot_no)).toContain('T-SOON');
      expect(alerts.expired.map((l: { lot_no: string }) => l.lot_no)).toContain('G-OLD');

      // Writing off the expired lot; a lot that has not expired cannot be "expired".
      const old = (await n().get('/api/v1/inventory/stock').set(as('stores'))).body.items.find((i: { code: string }) => i.code === 'GLUR')
        .lots.find((l: { lot_no: string }) => l.lot_no === 'G-OLD');
      await n().post(`/api/v1/inventory/lots/${old.id}/movements`).set(as('stores')).send({ type: 'expire', qty: 40, reason: 'Expired' }).expect(201);
      expect((await n().post(`/api/v1/inventory/lots/${lot.lot_id}/movements`).set(as('stores')).send({ type: 'expire', qty: 1, reason: 'x' }).expect(409)).body.code)
        .toBe('not_expired');
      // A count fixes the negative lot.
      await n().post(`/api/v1/inventory/lots/${lot.lot_id}/movements`).set(as('stores')).send({ type: 'adjust', qty: 2, reason: 'Stock count' }).expect(201);
      await goOnline();
      expect(await scalar(db().ownerUrl, 'select coalesce(sum(qty), 0) as n from stock_movement where lot_id = $1', [lot.lot_id])).toBe(0);
      expect(await scalar(db().ownerUrl, 'select count(*) as n from stock_movement where lot_id = $1 and negative_balance', [lot.lot_id])).toBe(1);
    });

    /**
     * M5 gate: inventory property. Random movements on several lots, some while the
     * node is offline: every lot's balance is the sum of its movements, the
     * negative flag is exactly "the running balance went below zero", FEFO always
     * takes the right lot, and the cloud ends up with the same numbers.
     */
    it.each([5, 17, 29])('property: balances, negative flags and FEFO hold for random movements, on the node and in the cloud (seed %i)', async (seed) => {
      const r = rng(seed);
      const code = `P${seed}`;
      const item = (await c().post('/api/v1/inventory/items').set(bearer(lab.token))
        .send({ code, name: `Property ${seed}`, kind: 'reagent', unit: 'test', pack_size: 10 }).expect(201)).body;
      await goOnline();
      const model = new Map<string, { expiry: string; balance: number }>();
      const lotIds: string[] = [];
      for (let i = 0; i < 3; i++) {
        const expiry = `2099-0${i * 3 + r.int(1, 3)}-15`; // distinct, so FEFO has one right answer
        const res = (await n().post('/api/v1/inventory/stock').set(as('stores'))
          .send({ item_id: item.id, lot_no: `${code}-L${i}`, expiry_date: expiry, qty: r.int(1, 8), source: 'opening' }).expect(201)).body;
        model.set(res.lot_id, { expiry, balance: res.balance_after });
        lotIds.push(res.lot_id);
      }
      const svc = node.app.get(InventoryService);
      const dbs = node.app.get(DbService);

      for (let step = 0; step < 30; step++) {
        if (step === 10) await goOffline();
        if (step === 22) await goOnline();
        const lotId = r.pick(lotIds);
        const type = r.pick(['issue', 'issue', 'adjust', 'waste', 'transfer_out', 'fefo'] as const);
        if (type === 'fefo') {
          // The lot FEFO must pick: not expired, with stock, earliest expiry; else earliest expiry.
          const lots = [...model.entries()].sort((a, b) => a[1].expiry.localeCompare(b[1].expiry));
          const want = (lots.find(([, l]) => l.balance > 0) ?? lots[0])[0];
          const got = await dbs.tx(lab.tenantId, (tx) => svc.fefoLot(tx, lab.branchId, item.id));
          expect(got).toBe(want);
          continue;
        }
        const qty = type === 'adjust' ? r.pick([-1, 1]) * r.int(1, 5) : r.int(1, 6);
        const body: Record<string, unknown> = { type, qty, reason: 'Property', ...(type === 'transfer_out' ? { transfer_no: `TR-${step}` } : {}) };
        const mv = (await n().post(`/api/v1/inventory/lots/${lotId}/movements`).set(as('stores')).send(body).expect(201)).body;
        const m = model.get(lotId)!;
        m.balance += type === 'adjust' ? qty : -qty;
        expect(mv).toMatchObject({ balance_after: m.balance, negative_balance: m.balance < 0 });
      }
      await goOnline();
      for (const id of lotIds) {
        for (const url of [nodeDb.ownerUrl, db().ownerUrl]) {
          expect(await scalar(url, 'select coalesce(sum(qty), 0) as n from stock_movement where lot_id = $1', [id])).toBe(model.get(id)!.balance);
          const cl = new Client({ connectionString: url });
          await cl.connect();
          try {
            expect(await stockInvariantError(cl as never, id)).toBeNull();
          } finally {
            await cl.end();
          }
        }
      }
    }, 120_000);
  });

  // ==========================================================================
  describe('Appointments, home collection and the phlebotomist offline (APT-001..003)', () => {
    let tomorrow: string;
    const slot = (hh: string) => new Date(`${tomorrow}T${hh}:00+05:00`).toISOString(); // Asia/Karachi

    beforeAll(async () => {
      tomorrow = new Date(Date.now() + 86_400_000 + 5 * 3600_000).toISOString().slice(0, 10);
      await n().put('/api/v1/appointments/schedule').set(as('recep')).set('If-Match', '"0"').send({
        rules: [
          { kind: 'branch', weekdays: [1, 2, 3, 4, 5, 6, 7], start: '08:00', end: '12:00', slot_minutes: 30, capacity: 2 },
          { kind: 'home', weekdays: [1, 2, 3, 4, 5, 6, 7], start: '07:00', end: '19:00', slot_minutes: 60, capacity: 3 },
        ],
      }).expect(200);
    });

    it('books branch slots up to their capacity (APT-001)', async () => {
      const avail = (await n().get(`/api/v1/appointments/availability?date=${tomorrow}&kind=branch`).set(as('recep')).expect(200)).body;
      expect(avail.slots).toHaveLength(8);
      expect(avail.slots[0]).toMatchObject({ starts_at: slot('08:00'), capacity: 2, free: 2 });
      const pids = [(await patient('Booked')).id, (await patient('Booked')).id, (await patient('Booked')).id];
      const book = (i: number) => n().post('/api/v1/appointments').set(as('recep'))
        .send({ kind: 'branch', patient_id: pids[i], starts_at: slot('09:30'), tests: ['GLUF'] });
      const a = (await book(0).expect(201)).body;
      expect(a).toMatchObject({ status: 'booked', kind: 'branch', tests: ['GLUF'], order_id: null });
      await book(1).expect(201);
      expect((await book(2).expect(409)).body.code).toBe('slot_full');
      const off = await n().post('/api/v1/appointments').set(as('recep'))
        .send({ kind: 'branch', patient_id: (await patient()).id, starts_at: slot('09:40'), tests: ['GLUF'] }).expect(409);
      expect(off.body.code).toBe('not_a_slot');

      const inn = (await n().post(`/api/v1/appointments/${a.id}/check-in`).set(as('recep')).expect(201)).body;
      expect(inn.status).toBe('checked_in');
      const o = (await n().post('/api/v1/orders').set(as('recep')).send({ patient_id: a.patient.id, items: ['GLUF'], priority: 'routine' }).expect(201)).body;
      const done = (await n().post(`/api/v1/appointments/${a.id}/complete`).set(as('recep')).send({ order_id: o.id }).expect(201)).body;
      expect(done).toMatchObject({ status: 'completed', order_id: o.id });
      expect(done.events.map((e: { action: string }) => e.action)).toEqual(['check_in', 'complete']);
      await n().post(`/api/v1/appointments/${a.id}/no-show`).set(as('recep')).expect(409);
    });

    /**
     * M5 gate: "the phlebotomist PWA works a full day offline". The run sheet is
     * downloaded once; the day's work is recorded on the phone with no connection
     * and uploaded at the end, cut off half way and sent again.
     */
    it('a full day of home visits recorded offline is applied once, at the times it happened (APT-002/003)', async () => {
      // The office books six visits for tomorrow, five for phleb, one for phleb2.
      const hours = ['08:00', '09:00', '10:00', '11:00', '14:00', '16:00'];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const visits: any[] = [];
      for (const [i, h] of hours.entries()) {
        const p = await patient(`Home${i}`);
        const v = (await n().post('/api/v1/appointments').set(as('recep')).send({
          kind: 'home', patient_id: p.id, starts_at: slot(h), tests: i % 2 ? ['CBC', 'GLUF'] : ['TSH'],
          home: { address: { line1: `House ${i}, Street 4`, area: 'DHA Phase 6', city: 'Karachi' }, lat: 24.8 + i / 100, lng: 67.06, charge_minor: 50000,
            ...(i === 5 ? {} : { assigned_to: (await n().get('/api/v1/appointments/collectors').set(as('recep'))).body.items.find((u: { username: string }) => u.username === 'phleb').id }) },
        }).expect(201)).body;
        visits.push(v);
      }
      expect(visits[0]).toMatchObject({ kind: 'home', status: 'booked', charge_minor: 50000, assigned_name: 'phleb' });
      expect(visits[0].invoice.total_minor).toBe(visits[0].invoice.balance_minor);
      const inv0 = await invoiceOf(visits[0].order_id);
      expect(inv0.lines.map((l: { description: string }) => l.description)).toContain('Home collection');
      const phleb2 = (await n().get('/api/v1/appointments/collectors').set(as('recep'))).body.items.find((u: { username: string }) => u.username === 'phleb2').id;
      await n().post(`/api/v1/appointments/${visits[5].id}/assign`).set(as('recep')).send({ user_id: phleb2 }).expect(201);

      // Morning: the phone downloads the day. Then the phone has no connection until evening.
      const sheet = (await n().get(`/api/v1/field/run-sheet?date=${tomorrow}`).set(as('phleb')).expect(200)).body;
      expect(sheet.visits.map((v: { id: string }) => v.id)).toEqual(visits.slice(0, 5).map((v) => v.id));
      expect(sheet.visits[1].specimens.length).toBeGreaterThan(0);
      expect(sheet.visits[1]).toMatchObject({ address: { line1: 'House 1, Street 4' }, patient: { given_name: 'Home1' } });

      // Meanwhile the branch loses its internet too, and the office cancels visit 4.
      await goOffline();
      await n().post(`/api/v1/appointments/${visits[4].id}/cancel`).set(as('recep')).send({ reason: 'Patient called to cancel' }).expect(201);

      // The phone's outbox, in the order things happened through the day.
      const t0 = Date.now() - 9 * 3600_000;
      let clock = 0;
      const at = () => new Date(t0 + (clock += 17 * 60_000)).toISOString();
      const outbox: { id: string; appointment_id: string; type: string; at: string; data?: Record<string, unknown> }[] = [];
      const act = (v: { id: string }, type: string, data?: Record<string, unknown>) => outbox.push({ id: randomUUID(), appointment_id: v.id, type, at: at(), data });
      const cashTaken: number[] = [];
      for (const v of sheet.visits.slice(0, 3)) {
        act(v, 'arrive');
        for (const s of v.specimens) act(v, 'collect', { specimen_id: s.id, barcode: s.accession_no });
        const amount = v.invoice.balance_minor;
        if (v === sheet.visits[1]) act(v, 'pay', { method: 'card', amount_minor: amount, reference: 'POS-88' });
        else {
          act(v, 'pay', { method: 'cash', amount_minor: amount });
          cashTaken.push(amount);
        }
        act(v, 'complete');
      }
      // Visit 3: nobody home. A tube of visit 0 scanned against the wrong visit is refused.
      act(sheet.visits[3], 'arrive');
      act(sheet.visits[3], 'collect', { specimen_id: sheet.visits[0].specimens[0].id, barcode: sheet.visits[0].specimens[0].accession_no });
      act(sheet.visits[3], 'fail', { reason: 'Nobody at home, phone off' });
      // Visit 4 was cancelled at the branch while the phone was offline.
      act(sheet.visits[4], 'arrive');

      // Evening: the upload is cut off after the first half, then the phone sends everything again.
      const half = Math.floor(outbox.length / 2);
      const first = (await n().post('/api/v1/field/sync').set(as('phleb')).send({ actions: outbox.slice(0, half) }).expect(201)).body.results;
      expect(first.every((r: { outcome: string }) => r.outcome === 'applied')).toBe(true);
      const all = (await n().post('/api/v1/field/sync').set(as('phleb')).send({ actions: outbox }).expect(201)).body.results;
      expect(all.slice(0, half).every((r: { repeated: boolean }) => r.repeated)).toBe(true);
      const byId = new Map(all.map((r: { id: string }) => [r.id, r]));
      const outcome = (i: number) => byId.get(outbox[i].id) as { outcome: string; detail: string };
      const wrongTube = outbox.findIndex((a) => a.appointment_id === visits[3].id && a.type === 'collect');
      expect(outcome(wrongTube)).toMatchObject({ outcome: 'rejected', detail: 'That tube is not part of this visit' });
      expect(outcome(outbox.length - 1)).toMatchObject({ outcome: 'rejected', detail: 'The visit was cancelled at the branch' });
      expect(all.filter((r: { outcome: string }) => r.outcome === 'rejected')).toHaveLength(2);
      // A third upload changes nothing.
      const third = (await n().post('/api/v1/field/sync').set(as('phleb')).send({ actions: outbox }).expect(201)).body.results;
      expect(third.every((r: { repeated: boolean }) => r.repeated)).toBe(true);

      // What the branch now knows, with the field's own times.
      const after = await Promise.all(visits.map(async (v) => (await n().get(`/api/v1/appointments/${v.id}`).set(as('recep')).expect(200)).body));
      expect(after.map((v) => v.status)).toEqual(['completed', 'completed', 'completed', 'failed', 'cancelled', 'booked']);
      expect(after[3].status_reason).toBe('Nobody at home, phone off');
      // Cancelling a home visit cancels its tests, which credits them: nothing is owed for a visit that never happened.
      expect(await scalar(nodeDb.ownerUrl, 'select count(*) as n from order_item where order_id = $1 and not cancelled', [visits[4].order_id])).toBe(0);
      const cancelledInvoice = await invoiceOf(visits[4].order_id);
      expect(cancelledInvoice).toMatchObject({ credited_minor: cancelledInvoice.total_minor, balance_minor: 0 });
      for (const [i, v] of sheet.visits.slice(0, 3).entries()) {
        for (const s of v.specimens) {
          const collect = outbox.find((a) => a.type === 'collect' && a.data?.specimen_id === s.id && a.appointment_id === v.id)!;
          const [row] = await ownerQuery<{ status: string; collected_at: Date; collected_by: string }>(
            nodeDb.ownerUrl, 'select status, collected_at, collected_by from specimen where id = $1', [s.id]);
          expect(row.status).toBe('collected');
          expect(row.collected_at.toISOString()).toBe(collect.at);
        }
        expect((await invoiceOf(visits[i].order_id)).balance_minor).toBe(0);
      }

      // The cash went into a field shift for the phlebotomist, opened by the first cash payment, with the field times.
      const fieldShift = (await n().get('/api/v1/shifts/current').set(as('phleb')).expect(200)).body.shift;
      expect(fieldShift).toMatchObject({ kind: 'field', opening_float_minor: 0, expected_minor: cashTaken.reduce((a, b) => a + b, 0) });
      const pays = await ownerQuery<{ received_at: Date; issued_offline: boolean; method: string }>(
        nodeDb.ownerUrl, `select received_at, issued_offline, method from payment where idempotency_key like 'field:%' order by received_at`);
      expect(pays).toHaveLength(3);
      expect(pays.every((p) => p.issued_offline)).toBe(true);
      const payActs = outbox.filter((a) => a.type === 'pay').map((a) => a.at);
      expect(pays.map((p) => p.received_at.toISOString())).toEqual(payActs);

      // Back at the branch the phlebotomist hands in the cash.
      await n().post(`/api/v1/shifts/${fieldShift.id}/close`).set(as('phleb')).send({ counted_minor: fieldShift.expected_minor }).expect(201);

      // The branch reconnects: all of it reaches the cloud once.
      await goOnline();
      expect(await scalar(db().ownerUrl, `select count(*) as n from payment where idempotency_key like 'field:%' and branch_id = $1`, [lab.branchId])).toBe(3);
      expect(await scalar(db().ownerUrl, `select count(*) as n from appointment_event where appointment_id = any($1) and client_action_id is not null`,
        [visits.map((v) => v.id)])).toBe(outbox.length);
      expect(await scalar(db().ownerUrl, `select count(*) as n from appointment where id = $1 and status = 'failed'`, [visits[3].id])).toBe(1);
    }, 120_000);

    it('a visit belongs to its phlebotomist, and actions dated in the future are refused', async () => {
      const p = await patient('Owner');
      const v = (await n().post('/api/v1/appointments').set(as('recep')).send({
        kind: 'home', patient_id: p.id, starts_at: slot('18:00'), tests: ['TSH'],
        home: { address: { line1: 'Flat 2', city: 'Karachi' }, assigned_to: (await n().get('/api/v1/appointments/collectors').set(as('recep'))).body.items.find((u: { username: string }) => u.username === 'phleb').id },
      }).expect(201)).body;
      const [r1] = (await n().post('/api/v1/field/sync').set(as('phleb2'))
        .send({ actions: [{ id: randomUUID(), appointment_id: v.id, type: 'arrive', at: new Date().toISOString() }] }).expect(201)).body.results;
      expect(r1).toMatchObject({ outcome: 'rejected', detail: 'This visit is not assigned to you' });
      const [r2] = (await n().post('/api/v1/field/sync').set(as('phleb'))
        .send({ actions: [{ id: randomUUID(), appointment_id: v.id, type: 'arrive', at: new Date(Date.now() + 3600_000).toISOString() }] }).expect(201)).body.results;
      expect(r2.outcome).toBe('rejected');
      expect(r2.detail).toMatch(/future/);
      // Assignment goes only to people who can collect specimens.
      const notCollector = (await n().get('/api/v1/auth/me').set(as('cashier'))).body.id;
      expect((await n().post(`/api/v1/appointments/${v.id}/assign`).set(as('recep')).send({ user_id: notCollector }).expect(400)).body.code).toBe('not_a_collector');
    });
  });

  it('a home booking needs order:create; a phlebotomist cannot book', async () => {
    await n().post('/api/v1/appointments').set(as('phleb')).send({ kind: 'branch', patient_id: randomUUID(), starts_at: new Date().toISOString(), tests: ['GLUF'] }).expect(403);
  });
});
