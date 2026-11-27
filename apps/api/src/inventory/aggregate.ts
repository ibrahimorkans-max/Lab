import { Tx } from '../db/db.service';
import { OwnedSpec } from '../sync/owned';

/**
 * A lot and its movements (INV-002). Movements are appended, never changed; the
 * lot's stock is their sum. The root only carries descriptive fields and a
 * version that moves with each movement.
 */
export const STOCK_LOT: OwnedSpec = {
  aggregate: 'stock_lot',
  root: {
    table: 'stock_lot',
    columns: ['id', 'tenant_id', 'branch_id', 'item_id', 'lot_no', 'expiry_date', 'location', 'received_at', 'version', 'origin_node_id', 'created_at', 'updated_at'],
  },
  append: [{
    table: 'stock_movement',
    parentKey: 'lot_id',
    key: ['id'],
    columns: ['id', 'tenant_id', 'branch_id', 'lot_id', 'item_id', 'seq', 'type', 'qty', 'balance_after', 'negative_balance', 'reason', 'order_item_id',
      'po_id', 'transfer_no', 'created_by', 'at'],
  }],
  validate: (prev, next) => {
    if (prev && (prev.item_id !== next.item_id || prev.lot_no !== next.lot_no)) return 'A lot never changes item or lot number';
    return null;
  },
  check: (tx, id) => stockInvariantError(tx, id),
};

/**
 * INV-002/005, wherever the lot is stored: each movement's balance is the sum of
 * the movements up to it, the sequence has no gaps, and the negative flag says
 * exactly whether that balance went below zero.
 */
export async function stockInvariantError(tx: Tx, lotId: string): Promise<string | null> {
  const { rows } = await tx.query(
    `select seq, balance_after, negative_balance,
            sum(qty) over (order by seq rows between unbounded preceding and current row)::int as running,
            row_number() over (order by seq)::int as n
       from stock_movement where lot_id = $1 order by seq`,
    [lotId],
  );
  for (const r of rows) {
    if (r.seq !== r.n) return `Movement sequence of the lot has a gap at ${r.n}`;
    if (r.balance_after !== r.running) return `Movement ${r.seq} says the balance is ${r.balance_after}, the movements add up to ${r.running}`;
    if (r.negative_balance !== r.running < 0) return `Movement ${r.seq} has the wrong negative-balance flag`;
  }
  return null;
}

const PO_FLOW: Record<string, string[]> = {
  requested: ['ordered', 'cancelled'],
  ordered: ['partially_received', 'received', 'cancelled'],
  partially_received: ['partially_received', 'received'],
  received: [],
  cancelled: [],
};

/** INV-006: request, then order, then receipts against it. */
export const PURCHASE_ORDER: OwnedSpec = {
  aggregate: 'purchase_order',
  root: {
    table: 'purchase_order',
    columns: ['id', 'tenant_id', 'branch_id', 'po_no', 'status', 'supplier', 'note', 'requested_by', 'requested_at', 'ordered_by', 'ordered_at',
      'cancel_reason', 'version', 'origin_node_id', 'created_at', 'updated_at'],
  },
  children: [{
    table: 'purchase_order_line',
    parentKey: 'po_id',
    key: ['id'],
    columns: ['id', 'tenant_id', 'po_id', 'item_id', 'packs', 'received_packs', 'unit_cost_minor', 'sort'],
  }],
  append: [{
    table: 'goods_receipt',
    parentKey: 'po_id',
    key: ['id'],
    columns: ['id', 'tenant_id', 'po_id', 'line_id', 'lot_id', 'packs', 'received_by', 'received_at'],
  }],
  validate: (prev, next, p) => {
    if (prev && prev.status !== next.status && !PO_FLOW[String(prev.status)]?.includes(String(next.status))) {
      return `A purchase order cannot go from ${prev.status} to ${next.status}`;
    }
    for (const l of p.children?.purchase_order_line ?? []) {
      if (Number(l.received_packs) > Number(l.packs)) return 'More was received than was ordered';
    }
    return null;
  },
};

export const INVENTORY_AGGREGATES = [STOCK_LOT, PURCHASE_ORDER];
