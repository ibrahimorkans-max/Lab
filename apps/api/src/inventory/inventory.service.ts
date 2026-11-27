import { BadRequestException, ConflictException, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { formatDocNo, nextNumber } from '../clinical/numbers';
import { ResultsService } from '../clinical/results.service';
import { newId } from '../common/ids';
import { DbService, Tx } from '../db/db.service';
import { ChangeLogService } from '../sync/change-log.service';
import { emitOwned } from '../sync/owned';
import { ReferenceService } from '../sync/reference';
import { PURCHASE_ORDER, STOCK_LOT } from './aggregate';

export type MovementType = 'receive' | 'issue' | 'consume' | 'transfer_out' | 'transfer_in' | 'adjust' | 'waste' | 'expire';
/** Movements a person records by hand; receive and consume come from purchases and results. */
export const MANUAL_MOVEMENTS = ['issue', 'adjust', 'waste', 'transfer_out', 'expire'] as const;
export type ManualMovement = (typeof MANUAL_MOVEMENTS)[number];

export interface ItemInput {
  code: string;
  name: string;
  kind: 'reagent' | 'consumable' | 'equipment';
  unit: string;
  pack_size: number;
  default_min?: number;
  default_reorder?: number;
  levels?: Record<string, { min: number; reorder: number }>;
  consumption?: { test_code: string; qty: number }[];
  status?: 'active' | 'inactive';
}

interface LotRow {
  id: string;
  branch_id: string;
  item_id: string;
  lot_no: string;
  expiry_date: string | null;
  version: number;
}

const EXPIRY_ALERT_DAYS = 30;

/** Spec module 13: inventory. Stock lives on the branch server and works offline. */
@Injectable()
export class InventoryService implements OnModuleInit {
  constructor(
    private readonly db: DbService,
    private readonly changes: ChangeLogService,
    private readonly audit: AuditService,
    private readonly reference: ReferenceService,
    private readonly results: ResultsService,
  ) {}

  /** INV-004: reagents are used up when a test's result is first entered. */
  onModuleInit() {
    this.results.onEntered.push((tx, e) => this.consumeForTest(tx, e.tenantId, e.branchId, e.orderItemId, e.testCode, e.userId));
  }

  // ------------------------------------------------------------------ item master (cloud)

  listItems(tenantId: string) {
    return this.db.tx(tenantId, async (tx) => ({ items: (await tx.query('select * from inv_item order by status, name')).rows }));
  }

  saveItem(tenantId: string, userId: string, id: string | null, input: ItemInput, ifVersion?: number) {
    this.checkItem(input);
    return this.db.tx(tenantId, async (tx) => {
      const codes = (input.consumption ?? []).map((c) => c.test_code);
      if (codes.length) {
        const doc = (await tx.query('select doc from catalog_version order by number desc limit 1')).rows[0]?.doc;
        const known = new Set<string>((doc?.tests ?? []).map((t: { code: string }) => t.code));
        const unknown = codes.filter((c) => !known.has(c));
        if (unknown.length) throw new BadRequestException({ code: 'unknown_test', message: `Not in the catalog: ${unknown.join(', ')}` });
      }
      let itemId = id;
      if (!itemId) {
        itemId = newId();
        await tx.query(
          `insert into inv_item (id, tenant_id, code, name, kind, unit, pack_size, default_min, default_reorder, levels, consumption, status, version, created_at, created_by)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,1,now(),$13)`,
          [itemId, tenantId, input.code.trim().toUpperCase(), input.name.trim(), input.kind, input.unit.trim(), input.pack_size, input.default_min ?? 0,
            input.default_reorder ?? 0, JSON.stringify(input.levels ?? {}), JSON.stringify(input.consumption ?? []), input.status ?? 'active', userId],
        ).catch((e) => {
          if (e.code === '23505') throw new ConflictException({ code: 'duplicate_code', message: `An item with code ${input.code} exists` });
          throw e;
        });
      } else {
        const cur = (await tx.query('select version from inv_item where id = $1 for update', [itemId])).rows[0];
        if (!cur) throw new NotFoundException();
        if (ifVersion !== undefined && cur.version !== ifVersion) throw new ConflictException({ code: 'version_conflict', message: 'Someone else changed this item; reload it' });
        await tx.query(
          `update inv_item set name = $2, kind = $3, unit = $4, pack_size = $5, default_min = $6, default_reorder = $7, levels = $8, consumption = $9,
                  status = $10, version = version + 1 where id = $1`,
          [itemId, input.name.trim(), input.kind, input.unit.trim(), input.pack_size, input.default_min ?? 0, input.default_reorder ?? 0,
            JSON.stringify(input.levels ?? {}), JSON.stringify(input.consumption ?? []), input.status ?? 'active'],
        );
      }
      await this.reference.publish(tx, tenantId, 'inv_item', itemId);
      await this.audit.record(tx, { tenantId, userId, action: id ? 'inventory.item_update' : 'inventory.item_create', recordType: 'inv_item', recordId: itemId, after: input });
      return (await tx.query('select * from inv_item where id = $1', [itemId])).rows[0];
    });
  }

  // ------------------------------------------------------------------ stock

  /** Stock by item for one branch, with each lot's balance (the sum of its movements). */
  stock(tenantId: string, branchId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const today = await this.today(tx, branchId);
      const items = (await tx.query(`select * from inv_item where status = 'active' order by name`)).rows;
      const lots = (await tx.query(
        `select l.id, l.item_id, l.lot_no, l.expiry_date, l.location, l.received_at,
                coalesce(sum(m.qty), 0)::int as balance, count(m.id)::int as movements
           from stock_lot l left join stock_movement m on m.lot_id = l.id
          where l.branch_id = $1 group by l.id order by l.expiry_date nulls last, l.received_at`,
        [branchId],
      )).rows;
      return {
        branch_id: branchId,
        today,
        items: items.map((it) => {
          const mine = lots.filter((l) => l.item_id === it.id).map((l) => ({ ...l, expired: !!l.expiry_date && l.expiry_date < today }));
          const usable = mine.filter((l) => !l.expired);
          const onHand = usable.reduce((s, l) => s + Math.max(l.balance, 0), 0);
          const lv = levelsOf(it, branchId);
          return {
            id: it.id, code: it.code, name: it.name, kind: it.kind, unit: it.unit, pack_size: it.pack_size, ...lv,
            on_hand: onHand,
            expired_on_hand: mine.filter((l) => l.expired).reduce((s, l) => s + Math.max(l.balance, 0), 0),
            low: onHand <= lv.min,
            lots: mine.filter((l) => l.balance !== 0 || l.movements === 0 || !l.expired),
          };
        }),
      };
    });
  }

  movements(tenantId: string, lotId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const lot = (await tx.query('select l.*, i.code as item_code, i.name as item_name, i.unit from stock_lot l join inv_item i on i.id = l.item_id where l.id = $1', [lotId])).rows[0];
      if (!lot) throw new NotFoundException();
      const { rows } = await tx.query(
        `select m.id, m.seq, m.type, m.qty, m.balance_after, m.negative_balance, m.reason, m.order_item_id, m.po_id, m.transfer_no, m.at, u.display_name as by_name
           from stock_movement m left join app_user u on u.id = m.created_by where m.lot_id = $1 order by m.seq desc`,
        [lotId],
      );
      return { lot, items: rows };
    });
  }

  /** A movement a person records: issue to a bench, adjust after a count, waste, transfer out, write off expired stock. */
  move(tenantId: string, branchId: string, userId: string, lotId: string, m: { type: ManualMovement; qty: number; reason?: string; transfer_no?: string }) {
    if (!MANUAL_MOVEMENTS.includes(m.type)) throw new BadRequestException({ code: 'invalid_type', message: `Type must be one of ${MANUAL_MOVEMENTS.join(', ')}` });
    if (!Number.isSafeInteger(m.qty) || m.qty === 0 || (m.type !== 'adjust' && m.qty < 0)) {
      throw new BadRequestException({ code: 'invalid_qty', message: m.type === 'adjust' ? 'An adjustment is a non-zero whole number (negative to reduce)' : 'Quantity must be a positive whole number' });
    }
    if (m.type !== 'issue' && !m.reason?.trim()) throw new BadRequestException({ code: 'reason_required', message: 'Give a reason' });
    if (m.type === 'transfer_out' && !m.transfer_no?.trim()) throw new BadRequestException({ code: 'transfer_no_required', message: 'A transfer needs its transfer number' });
    return this.db.tx(tenantId, async (tx) => {
      const lot = await this.lockLot(tx, lotId, branchId);
      if (m.type === 'expire') {
        const today = await this.today(tx, branchId);
        if (!lot.expiry_date || lot.expiry_date >= today) throw new ConflictException({ code: 'not_expired', message: 'This lot has not expired' });
      }
      const qty = m.type === 'adjust' ? m.qty : -m.qty;
      const mv = await this.addMovement(tx, tenantId, lot, m.type, qty, { reason: m.reason?.trim() || null, transferNo: m.transfer_no?.trim() || null, userId });
      await this.audit.record(tx, {
        tenantId, userId, branchId, action: `stock.${m.type}`, recordType: 'stock_lot', recordId: lot.id, after: { qty, balance_after: mv.balance_after }, reason: m.reason,
      });
      return mv;
    });
  }

  /**
   * Stock that arrives without a purchase order here: opening stock when a lab
   * starts using the system, or a transfer in from another branch.
   */
  addStock(tenantId: string, branchId: string, userId: string, s: { item_id: string; lot_no: string; expiry_date?: string; location?: string; qty: number; source: 'opening' | 'transfer_in'; transfer_no?: string; reason?: string }) {
    if (!Number.isSafeInteger(s.qty) || s.qty <= 0) throw new BadRequestException({ code: 'invalid_qty', message: 'Quantity must be a positive whole number' });
    if (s.source === 'transfer_in' && !s.transfer_no?.trim()) throw new BadRequestException({ code: 'transfer_no_required', message: 'A transfer needs its transfer number' });
    return this.db.tx(tenantId, async (tx) => {
      const lot = await this.lotFor(tx, tenantId, branchId, s.item_id, s.lot_no, s.expiry_date ?? null, s.location ?? null);
      const mv = await this.addMovement(tx, tenantId, lot, s.source === 'opening' ? 'adjust' : 'transfer_in', s.qty, {
        reason: s.reason?.trim() || (s.source === 'opening' ? 'Opening stock' : null), transferNo: s.transfer_no?.trim() || null, userId,
      });
      await this.audit.record(tx, { tenantId, userId, branchId, action: `stock.${s.source}`, recordType: 'stock_lot', recordId: lot.id, after: { qty: s.qty } });
      return mv;
    });
  }

  /**
   * INV-004: the reagents mapped to a test are consumed from the lot that expires
   * first (FEFO), once per test, however often the result is saved. With no stock
   * left the movement is still recorded and flagged (INV-005): the test was run.
   */
  async consumeForTest(tx: Tx, tenantId: string, branchId: string, orderItemId: string, testCode: string, userId: string | null): Promise<void> {
    const items = (await tx.query(
      `select id, consumption from inv_item where status = 'active' and consumption @> $1::jsonb`,
      [JSON.stringify([{ test_code: testCode }])],
    )).rows;
    for (const it of items) {
      const qty = Number((it.consumption as { test_code: string; qty: number }[]).find((c) => c.test_code === testCode)?.qty ?? 0);
      if (qty <= 0) continue;
      const done = await tx.query(`select 1 from stock_movement where order_item_id = $1 and item_id = $2 and type = 'consume'`, [orderItemId, it.id]);
      if (done.rowCount) continue;
      const lotId = await this.fefoLot(tx, branchId, it.id);
      if (!lotId) {
        await this.audit.record(tx, {
          tenantId, userId, branchId, action: 'stock.no_lot', recordType: 'inv_item', recordId: it.id, after: { order_item_id: orderItemId, test_code: testCode, qty },
        });
        continue;
      }
      const lot = await this.lockLot(tx, lotId, branchId);
      await this.addMovement(tx, tenantId, lot, 'consume', -qty, { orderItemId, userId, reason: testCode });
    }
  }

  /**
   * First expiry, first out: among lots that have not expired, the one with stock
   * that expires first; if none has stock, the one that expires first (it goes
   * negative and is flagged). Expired lots are never used.
   */
  async fefoLot(tx: Tx, branchId: string, itemId: string): Promise<string | null> {
    const today = await this.today(tx, branchId);
    const { rows } = await tx.query(
      `select l.id, coalesce(sum(m.qty), 0)::int as balance
         from stock_lot l left join stock_movement m on m.lot_id = l.id
        where l.branch_id = $1 and l.item_id = $2 and (l.expiry_date is null or l.expiry_date >= $3::date)
        group by l.id, l.expiry_date, l.received_at
        order by (coalesce(sum(m.qty), 0) > 0) desc, l.expiry_date nulls last, l.received_at, l.id
        limit 1`,
      [branchId, itemId, today],
    );
    return rows[0]?.id ?? null;
  }

  /** INV-007 plus INV-005: what needs a person's attention in this branch. */
  alerts(tenantId: string, branchId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const settings = (await tx.query('select settings from tenant limit 1')).rows[0]?.settings ?? {};
      const days = Number(settings.inventory_expiry_alert_days ?? EXPIRY_ALERT_DAYS);
      const today = await this.today(tx, branchId);
      const stock = await this.stockIn(tx, branchId, today);
      const low = stock.filter((s) => s.on_hand <= s.min).map((s) => ({ item_id: s.id, code: s.code, name: s.name, unit: s.unit, on_hand: s.on_hand, min: s.min, reorder: s.reorder }));
      const { rows: lots } = await tx.query(
        `select l.id, l.lot_no, l.expiry_date, i.code, i.name, i.unit, coalesce(sum(m.qty), 0)::int as balance,
                bool_or(m.negative_balance and m.seq = (select max(seq) from stock_movement where lot_id = l.id)) as negative_now
           from stock_lot l join inv_item i on i.id = l.item_id left join stock_movement m on m.lot_id = l.id
          where l.branch_id = $1 group by l.id, i.id order by l.expiry_date nulls last`,
        [branchId],
      );
      const soon = (await tx.query(`select ($1::date + $2::int)::text as d`, [today, days])).rows[0].d;
      return {
        expiry_days: days,
        low_stock: low,
        expiring: lots.filter((l) => l.expiry_date && l.expiry_date >= today && l.expiry_date <= soon && l.balance > 0),
        expired: lots.filter((l) => l.expiry_date && l.expiry_date < today && l.balance > 0),
        negative: lots.filter((l) => l.balance < 0),
      };
    });
  }

  // ------------------------------------------------------------------ purchasing (INV-006)

  requestPurchase(tenantId: string, branchId: string, userId: string, r: { supplier?: string; note?: string; lines: { item_id: string; packs: number; unit_cost_minor?: number }[] }) {
    if (!r.lines?.length) throw new BadRequestException({ code: 'no_lines', message: 'Add at least one item' });
    return this.db.tx(tenantId, async (tx) => {
      const b = (await tx.query('select code from branch where id = $1', [branchId])).rows[0];
      const now = new Date();
      const id = newId();
      const no = formatDocNo(b.code, 'PO', now, await nextNumber(tx, tenantId, `po:${b.code}:${now.getUTCFullYear()}`));
      await tx.query(
        `insert into purchase_order (id, tenant_id, branch_id, po_no, status, supplier, note, requested_by, requested_at, version, origin_node_id, created_at, updated_at)
         values ($1,$2,$3,$4,'requested',$5,$6,$7,now(),1,$8,now(),now())`,
        [id, tenantId, branchId, no, r.supplier?.trim() || null, r.note?.trim() || null, userId, this.changes.nodeId],
      );
      let sort = 0;
      for (const l of r.lines) {
        if (!Number.isSafeInteger(l.packs) || l.packs <= 0) throw new BadRequestException({ code: 'invalid_qty', message: 'Packs must be a positive whole number' });
        const item = (await tx.query(`select id from inv_item where id = $1 and status = 'active'`, [l.item_id])).rows[0];
        if (!item) throw new BadRequestException({ code: 'unknown_item', message: 'Unknown or inactive item' });
        await tx.query(
          `insert into purchase_order_line (id, tenant_id, po_id, item_id, packs, received_packs, unit_cost_minor, sort) values ($1,$2,$3,$4,$5,0,$6,$7)`,
          [newId(), tenantId, id, l.item_id, l.packs, l.unit_cost_minor ?? null, sort++],
        );
      }
      await emitOwned(tx, this.changes, PURCHASE_ORDER, id, 'purchase_order.created', { baseVersion: null, transition: { action: 'request' } });
      await this.audit.record(tx, { tenantId, userId, branchId, action: 'purchase.request', recordType: 'purchase_order', recordId: id, after: { po_no: no } });
      return this.poView(tx, id);
    });
  }

  placeOrder(tenantId: string, branchId: string, userId: string, id: string, supplier: string) {
    return this.poChange(tenantId, branchId, userId, id, 'order', async (tx, po) => {
      if (po.status !== 'requested') throw new ConflictException({ code: 'invalid_transition', message: `This purchase order is ${po.status}` });
      await tx.query(`update purchase_order set status = 'ordered', supplier = $2, ordered_by = $3, ordered_at = now() where id = $1`, [id, supplier.trim(), userId]);
      return {};
    });
  }

  cancelPurchase(tenantId: string, branchId: string, userId: string, id: string, reason: string) {
    return this.poChange(tenantId, branchId, userId, id, 'cancel', async (tx, po) => {
      if (!['requested', 'ordered'].includes(po.status)) throw new ConflictException({ code: 'invalid_transition', message: 'Goods were received against this order; it cannot be cancelled' });
      await tx.query(`update purchase_order set status = 'cancelled', cancel_reason = $2 where id = $1`, [id, reason.trim()]);
      return {};
    });
  }

  /** A delivery, full or partial. Each line becomes stock in a lot (new or existing). */
  receive(tenantId: string, branchId: string, userId: string, id: string, lines: { line_id: string; packs: number; lot_no: string; expiry_date?: string; location?: string }[]) {
    if (!lines?.length) throw new BadRequestException({ code: 'no_lines', message: 'Nothing to receive' });
    return this.poChange(tenantId, branchId, userId, id, 'receive', async (tx, po) => {
      if (!['ordered', 'partially_received'].includes(po.status)) throw new ConflictException({ code: 'invalid_transition', message: `This purchase order is ${po.status}` });
      const receipts: { id: string }[] = [];
      for (const r of lines) {
        const line = (await tx.query(
          'select l.*, i.pack_size from purchase_order_line l join inv_item i on i.id = l.item_id where l.id = $1 and l.po_id = $2 for update of l', [r.line_id, id],
        )).rows[0];
        if (!line) throw new BadRequestException({ code: 'unknown_line', message: 'That line is not on this purchase order' });
        if (!Number.isSafeInteger(r.packs) || r.packs <= 0) throw new BadRequestException({ code: 'invalid_qty', message: 'Packs must be a positive whole number' });
        if (line.received_packs + r.packs > line.packs) {
          throw new ConflictException({ code: 'over_receipt', message: `Only ${line.packs - line.received_packs} pack(s) of this line are still due` });
        }
        const lot = await this.lotFor(tx, tenantId, branchId, line.item_id, r.lot_no, r.expiry_date ?? null, r.location ?? null);
        await this.addMovement(tx, tenantId, lot, 'receive', r.packs * line.pack_size, { poId: id, userId, reason: po.po_no });
        await tx.query('update purchase_order_line set received_packs = received_packs + $2 where id = $1', [line.id, r.packs]);
        const gid = newId();
        await tx.query(
          'insert into goods_receipt (id, tenant_id, po_id, line_id, lot_id, packs, received_by, received_at) values ($1,$2,$3,$4,$5,$6,$7,now())',
          [gid, tenantId, id, line.id, lot.id, r.packs, userId],
        );
        receipts.push({ id: gid });
      }
      const open = (await tx.query('select count(*)::int as n from purchase_order_line where po_id = $1 and received_packs < packs', [id])).rows[0].n;
      await tx.query('update purchase_order set status = $2 where id = $1', [id, open ? 'partially_received' : 'received']);
      return { append: { goods_receipt: receipts } };
    });
  }

  purchases(tenantId: string, branchIds: string[] | 'all', status?: string) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select id from purchase_order where ($1::uuid[] is null or branch_id = any($1)) and ($2::text is null or status = $2) order by created_at desc limit 200`,
        [branchIds === 'all' ? null : branchIds, status ?? null],
      );
      return { items: await Promise.all(rows.map((r) => this.poView(tx, r.id))) };
    });
  }

  purchase(tenantId: string, id: string) {
    return this.db.tx(tenantId, (tx) => this.poView(tx, id));
  }

  // ---------------------------------------------------------------------------

  /**
   * Appends one movement under the lot's row lock. Its sequence number and the
   * balance after it are computed here, so they always agree with the sum.
   */
  async addMovement(
    tx: Tx, tenantId: string, lot: LotRow, type: MovementType, qty: number,
    o: { reason?: string | null; orderItemId?: string; poId?: string; transferNo?: string | null; userId: string | null; at?: Date },
  ) {
    const { rows } = await tx.query('select coalesce(sum(qty), 0)::int as bal, coalesce(max(seq), 0)::int as seq from stock_movement where lot_id = $1', [lot.id]);
    const balance = rows[0].bal + qty;
    const id = newId();
    await tx.query(
      `insert into stock_movement (id, tenant_id, branch_id, lot_id, item_id, seq, type, qty, balance_after, negative_balance, reason, order_item_id, po_id,
         transfer_no, created_by, at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [id, tenantId, lot.branch_id, lot.id, lot.item_id, rows[0].seq + 1, type, qty, balance, balance < 0, o.reason ?? null, o.orderItemId ?? null,
        o.poId ?? null, o.transferNo ?? null, o.userId, (o.at ?? new Date()).toISOString()],
    );
    await tx.query('update stock_lot set version = version + 1, updated_at = now() where id = $1', [lot.id]);
    await emitOwned(tx, this.changes, STOCK_LOT, lot.id, 'stock_lot.updated', { baseVersion: lot.version, append: { stock_movement: [{ id }] }, transition: { action: type } });
    lot.version += 1;
    return { id, lot_id: lot.id, seq: rows[0].seq + 1, type, qty, balance_after: balance, negative_balance: balance < 0 };
  }

  /** Finds the lot (same item and lot number) or creates it; a lot number has one expiry date. */
  private async lotFor(tx: Tx, tenantId: string, branchId: string, itemId: string, lotNo: string, expiry: string | null, location: string | null): Promise<LotRow> {
    const no = lotNo?.trim();
    if (!no) throw new BadRequestException({ code: 'lot_required', message: 'Enter the lot number' });
    if (expiry && !/^\d{4}-\d{2}-\d{2}$/.test(expiry)) throw new BadRequestException({ code: 'invalid_date', message: 'Expiry must be YYYY-MM-DD' });
    const item = (await tx.query('select kind from inv_item where id = $1', [itemId])).rows[0];
    if (!item) throw new BadRequestException({ code: 'unknown_item', message: 'Unknown item' });
    if (item.kind === 'reagent' && !expiry) throw new BadRequestException({ code: 'expiry_required', message: 'A reagent lot needs its expiry date' });
    const existing = (await tx.query('select id from stock_lot where branch_id = $1 and item_id = $2 and lot_no = $3', [branchId, itemId, no])).rows[0];
    if (existing) {
      const lot = await this.lockLot(tx, existing.id, branchId);
      if (expiry && lot.expiry_date !== expiry) {
        throw new ConflictException({ code: 'expiry_mismatch', message: `Lot ${no} is recorded with expiry ${lot.expiry_date ?? 'none'}` });
      }
      return lot;
    }
    const id = newId();
    await tx.query(
      `insert into stock_lot (id, tenant_id, branch_id, item_id, lot_no, expiry_date, location, received_at, version, origin_node_id, created_at, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,now(),1,$8,now(),now())`,
      [id, tenantId, branchId, itemId, no, expiry, location?.trim() || null, this.changes.nodeId],
    );
    await emitOwned(tx, this.changes, STOCK_LOT, id, 'stock_lot.created', { baseVersion: null, transition: { action: 'create' } });
    return this.lockLot(tx, id, branchId);
  }

  private async lockLot(tx: Tx, id: string, branchId: string): Promise<LotRow> {
    const { rows } = await tx.query('select id, branch_id, item_id, lot_no, expiry_date, version from stock_lot where id = $1 for update', [id]);
    if (!rows[0] || rows[0].branch_id !== branchId) throw new NotFoundException({ code: 'lot_not_found', message: 'Lot not found in this branch' });
    return rows[0];
  }

  private async poChange(
    tenantId: string, branchId: string, userId: string, id: string, action: string,
    change: (tx: Tx, po: { status: string; po_no: string; version: number }) => Promise<{ append?: Record<string, { id: string }[]> }>,
  ) {
    return this.db.tx(tenantId, async (tx) => {
      const po = (await tx.query('select * from purchase_order where id = $1 for update', [id])).rows[0];
      if (!po || po.branch_id !== branchId) throw new NotFoundException({ code: 'po_not_found', message: 'Purchase order not found' });
      const out = await change(tx, po);
      await tx.query('update purchase_order set version = version + 1, updated_at = now() where id = $1', [id]);
      await emitOwned(tx, this.changes, PURCHASE_ORDER, id, 'purchase_order.updated', { baseVersion: po.version, append: out.append, transition: { action } });
      await this.audit.record(tx, { tenantId, userId, branchId, action: `purchase.${action}`, recordType: 'purchase_order', recordId: id });
      return this.poView(tx, id);
    });
  }

  private async poView(tx: Tx, id: string) {
    const po = (await tx.query(
      `select p.*, u.display_name as requested_by_name from purchase_order p left join app_user u on u.id = p.requested_by where p.id = $1`, [id],
    )).rows[0];
    if (!po) throw new NotFoundException();
    const lines = (await tx.query(
      `select l.id, l.item_id, i.code, i.name, i.unit, i.pack_size, l.packs, l.received_packs, l.unit_cost_minor
         from purchase_order_line l join inv_item i on i.id = l.item_id where l.po_id = $1 order by l.sort`,
      [id],
    )).rows;
    const receipts = (await tx.query(
      `select g.id, g.line_id, g.packs, g.received_at, l.lot_no, l.expiry_date from goods_receipt g join stock_lot l on l.id = g.lot_id where g.po_id = $1 order by g.received_at`,
      [id],
    )).rows;
    return { ...po, lines, receipts };
  }

  private async stockIn(tx: Tx, branchId: string, today: string) {
    const items = (await tx.query(`select * from inv_item where status = 'active'`)).rows;
    const bal = (await tx.query(
      `select l.item_id, coalesce(sum(m.qty), 0)::int as balance from stock_lot l left join stock_movement m on m.lot_id = l.id
        where l.branch_id = $1 and (l.expiry_date is null or l.expiry_date >= $2::date) group by l.id`,
      [branchId, today],
    )).rows;
    return items.map((it) => ({
      id: it.id, code: it.code, name: it.name, unit: it.unit, ...levelsOf(it, branchId),
      on_hand: bal.filter((b) => b.item_id === it.id).reduce((s, b) => s + Math.max(b.balance, 0), 0),
    }));
  }

  /** The branch's calendar date: an expiry date means "usable through that day" there. */
  private async today(tx: Tx, branchId: string): Promise<string> {
    const { rows } = await tx.query(
      `select to_char(now() at time zone coalesce(b.timezone, t.timezone), 'YYYY-MM-DD') as d from branch b join tenant t on t.id = b.tenant_id where b.id = $1`,
      [branchId],
    );
    return rows[0]?.d ?? new Date().toISOString().slice(0, 10);
  }

  private checkItem(i: ItemInput) {
    const bad = (message: string) => new BadRequestException({ code: 'invalid_item', message });
    if (!/^[A-Za-z0-9_\-]{2,30}$/.test(i.code ?? '')) throw bad('Code: 2-30 letters, digits, - or _');
    if (!i.name?.trim()) throw bad('Name is required');
    if (!['reagent', 'consumable', 'equipment'].includes(i.kind)) throw bad('Kind must be reagent, consumable or equipment');
    if (!i.unit?.trim()) throw bad('Unit is required');
    if (!Number.isSafeInteger(i.pack_size) || i.pack_size <= 0) throw bad('Pack size must be a positive whole number');
    for (const [b, l] of Object.entries(i.levels ?? {})) {
      if (!/^[0-9a-f-]{36}$/.test(b) || !Number.isSafeInteger(l.min) || l.min < 0 || !Number.isSafeInteger(l.reorder) || l.reorder < 0) throw bad('Invalid branch level');
    }
    for (const c of i.consumption ?? []) {
      if (!c.test_code || !Number.isSafeInteger(c.qty) || c.qty <= 0) throw bad('Each test needs a positive whole quantity');
    }
  }
}

function levelsOf(item: { levels: Record<string, { min: number; reorder: number }>; default_min: number; default_reorder: number }, branchId: string) {
  const l = item.levels?.[branchId];
  return { min: l?.min ?? item.default_min, reorder: l?.reorder ?? item.default_reorder };
}
