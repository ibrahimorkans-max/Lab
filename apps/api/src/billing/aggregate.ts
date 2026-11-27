import { Tx } from '../db/db.service';
import { OwnedSpec } from '../sync/owned';

/**
 * The invoice and its money movements travel as one owned record (spec 11.1):
 * lines are upserted with it; payments, refunds and credit notes are appended and
 * never change once written.
 */
export const INVOICE: OwnedSpec = {
  aggregate: 'invoice',
  root: {
    table: 'invoice',
    columns: ['id', 'tenant_id', 'branch_id', 'invoice_no', 'order_id', 'patient_id', 'currency', 'subtotal_minor', 'discount_minor', 'tax_minor',
      'total_minor', 'discount_reason', 'discount_approved_by', 'status', 'issued_offline', 'version', 'origin_node_id', 'created_by', 'created_at', 'updated_at'],
  },
  children: [{
    table: 'invoice_line',
    parentKey: 'invoice_id',
    key: ['id'],
    columns: ['id', 'tenant_id', 'invoice_id', 'order_item_id', 'description', 'qty', 'unit_minor', 'discount_minor', 'tax_minor', 'line_total_minor', 'sort'],
  }],
  append: [
    {
      table: 'payment',
      parentKey: 'invoice_id',
      key: ['id'],
      columns: ['id', 'tenant_id', 'branch_id', 'invoice_id', 'idempotency_key', 'receipt_no', 'method', 'amount_minor', 'currency', 'reference',
        'received_by', 'received_at', 'issued_offline', 'shift_id'],
    },
    {
      table: 'refund',
      parentKey: 'invoice_id',
      key: ['id'],
      columns: ['id', 'tenant_id', 'branch_id', 'invoice_id', 'payment_id', 'idempotency_key', 'refund_no', 'amount_minor', 'reason', 'approved_by',
        'refunded_at', 'issued_offline', 'shift_id'],
    },
    {
      table: 'credit_note',
      parentKey: 'invoice_id',
      key: ['id'],
      columns: ['id', 'tenant_id', 'branch_id', 'invoice_id', 'credit_no', 'order_item_id', 'amount_minor', 'reason', 'created_by', 'created_at'],
    },
  ],
  validate: (prev, next) => {
    if (prev?.status === 'void' && next.status !== 'void') return 'A void invoice cannot be reopened';
    if (prev && Number(next.total_minor) !== Number(prev.total_minor) && Number(next.version) <= Number(prev.version)) return 'Invoice total changed without a new version';
    return null;
  },
  check: (tx, id) => moneyInvariantError(tx, id),
};

/**
 * Money rules that must hold after any change, wherever it is applied:
 * payments minus refunds never exceed the invoice total, credits never exceed it,
 * and no payment is refunded for more than it was.
 */
export async function moneyInvariantError(tx: Tx, invoiceId: string): Promise<string | null> {
  const { rows } = await tx.query(
    `select i.total_minor::bigint as total,
            coalesce((select sum(amount_minor) from payment where invoice_id = i.id), 0)::bigint as paid,
            coalesce((select sum(amount_minor) from refund where invoice_id = i.id), 0)::bigint as refunded,
            coalesce((select sum(amount_minor) from credit_note where invoice_id = i.id), 0)::bigint as credited,
            exists (select 1 from payment p where p.invoice_id = i.id
                     and p.amount_minor < (select coalesce(sum(r.amount_minor), 0) from refund r where r.payment_id = p.id)) as over_refunded
       from invoice i where i.id = $1`,
    [invoiceId],
  );
  const r = rows[0];
  if (!r) return null;
  const [total, paid, refunded, credited] = [r.total, r.paid, r.refunded, r.credited].map(Number);
  if (paid - refunded > total) return `Payments (${paid - refunded}) exceed the invoice total (${total})`;
  if (credited > total) return `Credit notes (${credited}) exceed the invoice total (${total})`;
  if (r.over_refunded) return 'A payment was refunded for more than its amount';
  return null;
}

/**
 * BIL-010/011: a cashier's drawer. Payments point at the shift they were taken in;
 * the shift itself only changes when it is closed. After that it is locked and
 * corrected by appended adjustments.
 */
export const CASH_SHIFT: OwnedSpec = {
  aggregate: 'cash_shift',
  root: {
    table: 'cash_shift',
    columns: ['id', 'tenant_id', 'branch_id', 'shift_no', 'cashier_id', 'kind', 'currency', 'opening_float_minor', 'opened_at', 'status', 'closed_at',
      'closed_by', 'counted_minor', 'expected_minor', 'breakdown', 'note', 'version', 'origin_node_id', 'created_at', 'updated_at'],
    json: ['breakdown'],
  },
  append: [{
    table: 'shift_adjustment',
    parentKey: 'shift_id',
    key: ['id'],
    columns: ['id', 'tenant_id', 'branch_id', 'shift_id', 'amount_minor', 'reason', 'created_by', 'created_at'],
  }],
  validate: (prev, next) => {
    if (prev?.status !== 'closed') return null;
    const frozen = ['status', 'closed_at', 'counted_minor', 'expected_minor', 'opening_float_minor', 'cashier_id'];
    // Stored rows hold Dates and the event holds ISO strings: compare instants, not text.
    const same = (a: unknown, b: unknown) => {
      if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
      const [ta, tb] = [a, b].map((v) => (v instanceof Date ? v.getTime() : typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) ? Date.parse(v) : NaN));
      return !Number.isNaN(ta) && !Number.isNaN(tb) ? ta === tb : String(a) === String(b);
    };
    const changed = frozen.filter((k) => !same(prev[k], next[k]));
    return changed.length ? `A closed shift is locked (${changed.join(', ')} changed)` : null;
  },
};

/** BIL-015 */
export const EXPENSE: OwnedSpec = {
  aggregate: 'expense',
  root: {
    table: 'expense',
    columns: ['id', 'tenant_id', 'branch_id', 'expense_no', 'category', 'description', 'amount_minor', 'currency', 'payee', 'paid_from', 'shift_id',
      'spent_on', 'attachment_name', 'attachment_type', 'attachment', 'status', 'void_reason', 'version', 'origin_node_id', 'created_by', 'created_at', 'updated_at'],
    bytea: ['attachment'],
  },
  validate: (prev, next) => {
    if (prev?.status === 'void' && next.status !== 'void') return 'A void expense cannot be restored';
    if (prev && Number(prev.amount_minor) !== Number(next.amount_minor)) return 'An expense amount never changes; void it and record a new one';
    return null;
  },
};
