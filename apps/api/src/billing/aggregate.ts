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
        'received_by', 'received_at', 'issued_offline'],
    },
    {
      table: 'refund',
      parentKey: 'invoice_id',
      key: ['id'],
      columns: ['id', 'tenant_id', 'branch_id', 'invoice_id', 'payment_id', 'idempotency_key', 'refund_no', 'amount_minor', 'reason', 'approved_by',
        'refunded_at', 'issued_offline'],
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
