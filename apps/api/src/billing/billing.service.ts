import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { verifyPassword } from '../auth/password';
import { formatDocNo, nextNumber } from '../clinical/numbers';
import { newId } from '../common/ids';
import { DbService, Tx } from '../db/db.service';
import { ChangeLogService } from '../sync/change-log.service';
import { emitOwned } from '../sync/owned';
import { SyncWorkerService } from '../sync/sync-worker.service';
import { INVOICE } from './aggregate';
import { openShiftOf, openShiftTx } from './shifts.service';

export type PaymentMethod = 'cash' | 'card' | 'bank_transfer' | 'wallet';
export const PAYMENT_METHODS: PaymentMethod[] = ['cash', 'card', 'bank_transfer', 'wallet'];

export interface DiscountInput {
  percent?: number;
  amount_minor?: number;
  reason: string;
  /** A supervisor approves at the desk with their own password (BIL-007). */
  approver?: { username: string; password: string };
}

export interface BillableItem {
  orderItemId: string;
  description: string;
  unitMinor: number;
  /** Tax in basis points of the line amount (0 for exempt medical tests). */
  taxBp: number;
}

interface Actor {
  tenantId: string;
  userId: string;
  /** May this user give any discount without a supervisor? */
  canApproveDiscount: boolean;
}

/** Spec module 11. All amounts are integers in minor units (BIL-002). */
@Injectable()
export class BillingService {
  constructor(
    private readonly db: DbService,
    private readonly changes: ChangeLogService,
    private readonly audit: AuditService,
    private readonly sync: SyncWorkerService,
  ) {}

  /** BIL-001: the invoice is created with the order, from its frozen item prices. */
  async createForOrder(
    tx: Tx, actor: Actor, order: { id: string; branchId: string; branchCode: string; patientId: string; currency: string },
    items: BillableItem[], discount?: DiscountInput,
  ): Promise<string> {
    const lines = items.map((it, i) => lineOf(it, i));
    const subtotal = lines.reduce((s, l) => s + l.unit_minor, 0);
    const tax = lines.reduce((s, l) => s + l.tax_minor, 0);
    const disc = discount ? await this.approveDiscount(tx, actor, order.branchId, subtotal, discount) : null;

    const id = newId();
    const now = new Date();
    const invoiceNo = formatDocNo(order.branchCode, 'INV', now, await nextNumber(tx, actor.tenantId, docScope('INV', order.branchCode, now)));
    await tx.query(
      `insert into invoice (id, tenant_id, branch_id, invoice_no, order_id, patient_id, currency, subtotal_minor, discount_minor, tax_minor, total_minor,
         discount_reason, discount_approved_by, status, issued_offline, version, origin_node_id, created_by, created_at, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'open',$14,1,$15,$16,$17,$17)`,
      [id, actor.tenantId, order.branchId, invoiceNo, order.id, order.patientId, order.currency, subtotal, disc?.amount ?? 0, tax,
        subtotal - (disc?.amount ?? 0) + tax, disc?.reason ?? null, disc?.approvedBy ?? null, this.offline, this.changes.nodeId, actor.userId, now.toISOString()],
    );
    for (const l of lines) await this.insertLine(tx, actor.tenantId, id, l);
    await emitOwned(tx, this.changes, INVOICE, id, 'invoice.created', { baseVersion: null, transition: { action: 'issue' } });
    if (disc) {
      await this.audit.record(tx, {
        tenantId: actor.tenantId, userId: actor.userId, branchId: order.branchId, action: 'invoice.discount', recordType: 'invoice', recordId: id,
        after: { amount_minor: disc.amount, approved_by: disc.approvedBy }, reason: disc.reason,
      });
    }
    return id;
  }

  /** Add-on tests (ORD-005) add lines; the total grows. */
  async addLines(tx: Tx, tenantId: string, orderId: string, items: BillableItem[]): Promise<void> {
    const inv = await this.lockByOrder(tx, orderId);
    const start = (await tx.query('select count(*)::int as n from invoice_line where invoice_id = $1', [inv.id])).rows[0].n;
    const lines = items.map((it, i) => lineOf(it, start + i));
    for (const l of lines) await this.insertLine(tx, tenantId, inv.id, l);
    const sub = lines.reduce((s, l) => s + l.unit_minor, 0);
    const tax = lines.reduce((s, l) => s + l.tax_minor, 0);
    await tx.query(
      `update invoice set subtotal_minor = subtotal_minor + $2, tax_minor = tax_minor + $3, total_minor = total_minor + $2 + $3,
              version = version + 1, updated_at = now() where id = $1`,
      [inv.id, sub, tax],
    );
    await emitOwned(tx, this.changes, INVOICE, inv.id, 'invoice.updated', { baseVersion: inv.version, transition: { action: 'add_lines' } });
  }

  /** Credits the lines that are not tests (e.g. a home-collection charge) when the visit is called off. */
  async creditCharges(tx: Tx, actor: { tenantId: string; userId: string }, orderId: string, reason: string): Promise<void> {
    const inv = await this.lockByOrder(tx, orderId);
    const lines = (await tx.query(
      `select l.line_total_minor::bigint as amount from invoice_line l where l.invoice_id = $1 and l.order_item_id is null`, [inv.id],
    )).rows;
    const charges = lines.reduce((s, l) => s + Number(l.amount), 0);
    const credited = Number((await tx.query('select coalesce(sum(amount_minor), 0)::bigint as c from credit_note where invoice_id = $1', [inv.id])).rows[0].c);
    const already = Number((await tx.query('select coalesce(sum(amount_minor), 0)::bigint as c from credit_note where invoice_id = $1 and order_item_id is null', [inv.id])).rows[0].c);
    const amount = Math.min(charges - already, Number(inv.total_minor) - credited);
    if (amount <= 0) return;
    const id = newId();
    const now = new Date();
    const branchCode = await this.branchCode(tx, inv.branch_id);
    await tx.query(
      `insert into credit_note (id, tenant_id, branch_id, invoice_id, credit_no, order_item_id, amount_minor, reason, created_by, created_at)
       values ($1,$2,$3,$4,$5,null,$6,$7,$8,$9)`,
      [id, actor.tenantId, inv.branch_id, inv.id, formatDocNo(branchCode, 'CN', now, await nextNumber(tx, actor.tenantId, docScope('CN', branchCode, now))),
        amount, reason, actor.userId, now.toISOString()],
    );
    await tx.query('update invoice set version = version + 1, updated_at = now() where id = $1', [inv.id]);
    await emitOwned(tx, this.changes, INVOICE, inv.id, 'invoice.updated', { baseVersion: inv.version, append: { credit_note: [{ id }] }, transition: { action: 'credit' } });
  }

  /** A charge that is not a test, e.g. home collection (APT-002). */
  async addCharge(tx: Tx, tenantId: string, orderId: string, description: string, amountMinor: number): Promise<void> {
    const inv = await this.lockByOrder(tx, orderId);
    const start = (await tx.query('select count(*)::int as n from invoice_line where invoice_id = $1', [inv.id])).rows[0].n;
    await tx.query(
      `insert into invoice_line (id, tenant_id, invoice_id, order_item_id, description, qty, unit_minor, discount_minor, tax_minor, line_total_minor, sort)
       values ($1,$2,$3,null,$4,1,$5,0,0,$5,$6)`,
      [newId(), tenantId, inv.id, description, amountMinor, start],
    );
    await tx.query(
      'update invoice set subtotal_minor = subtotal_minor + $2, total_minor = total_minor + $2, version = version + 1, updated_at = now() where id = $1',
      [inv.id, amountMinor],
    );
    await emitOwned(tx, this.changes, INVOICE, inv.id, 'invoice.updated', { baseVersion: inv.version, transition: { action: 'add_charge' } });
  }

  /**
   * BIL-009: a cancelled test is credited, never deleted from the invoice. The
   * credit is the line's share after the invoice discount, so credits can never
   * exceed what was charged.
   */
  async creditForCancelledItem(tx: Tx, actor: { tenantId: string; userId: string }, orderId: string, orderItemId: string, reason: string): Promise<void> {
    const inv = await this.lockByOrder(tx, orderId);
    const { rows } = await tx.query('select line_total_minor::bigint as amount from invoice_line where invoice_id = $1 and order_item_id = $2', [inv.id, orderItemId]);
    if (!rows[0]) return;
    const line = Number(rows[0].amount);
    const subtotal = Number(inv.subtotal_minor);
    const share = subtotal > 0 ? Math.round((line * (subtotal - Number(inv.discount_minor))) / subtotal) : 0;
    const credited = Number((await tx.query('select coalesce(sum(amount_minor), 0)::bigint as c from credit_note where invoice_id = $1', [inv.id])).rows[0].c);
    const amount = Math.min(share + Math.round((line / Math.max(subtotal, 1)) * Number(inv.tax_minor)), Number(inv.total_minor) - credited);
    if (amount <= 0) return;
    const id = newId();
    const now = new Date();
    const branchCode = await this.branchCode(tx, inv.branch_id);
    await tx.query(
      `insert into credit_note (id, tenant_id, branch_id, invoice_id, credit_no, order_item_id, amount_minor, reason, created_by, created_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [id, actor.tenantId, inv.branch_id, inv.id, formatDocNo(branchCode, 'CN', now, await nextNumber(tx, actor.tenantId, docScope('CN', branchCode, now))),
        orderItemId, amount, reason, actor.userId, now.toISOString()],
    );
    await tx.query('update invoice set version = version + 1, updated_at = now() where id = $1', [inv.id]);
    await emitOwned(tx, this.changes, INVOICE, inv.id, 'invoice.updated', { baseVersion: inv.version, append: { credit_note: [{ id }] }, transition: { action: 'credit' } });
  }

  /**
   * Takes a payment (works offline). The client's Idempotency-Key makes a retried
   * request return the first payment instead of charging twice (BIL-004). Receipt
   * numbers are gapless per branch and year (BIL-006): the counter row is updated in
   * this transaction, so a rolled-back payment never burns a number.
   */
  pay(tenantId: string, userId: string, invoiceId: string, p: { method: PaymentMethod; amount_minor: number; reference?: string }, idempotencyKey: string) {
    return this.db.tx(tenantId, (tx) => this.payTx(tx, tenantId, userId, invoiceId, p, idempotencyKey));
  }

  /**
   * The payment inside a caller's transaction. Cash goes into the receiver's open
   * shift (BIL-010). A phlebotomist's field cash opens a field shift on its own,
   * and keeps the time it was taken (APT-003).
   */
  async payTx(
    tx: Tx, tenantId: string, userId: string, invoiceId: string, p: { method: PaymentMethod; amount_minor: number; reference?: string }, idempotencyKey: string,
    opts: { receivedAt?: Date; field?: boolean } = {},
  ) {
    if (!idempotencyKey || idempotencyKey.length < 8 || idempotencyKey.length > 100) {
      throw new BadRequestException({ code: 'idempotency_key_required', message: 'Send an Idempotency-Key header with every payment' });
    }
    if (!PAYMENT_METHODS.includes(p.method)) throw new BadRequestException({ code: 'invalid_method', message: `Method must be one of ${PAYMENT_METHODS.join(', ')}` });
    if (!Number.isSafeInteger(p.amount_minor) || p.amount_minor <= 0) throw new BadRequestException({ code: 'invalid_amount', message: 'Amount must be a positive whole number of minor units' });
    {
      const inv = await this.lock(tx, invoiceId);
      const repeat = await tx.query('select id from payment where idempotency_key = $1', [idempotencyKey]);
      if (repeat.rows[0]) return { ...(await this.paymentView(tx, repeat.rows[0].id)), replayed: true };
      if (inv.status === 'void') throw new ConflictException({ code: 'invoice_void', message: 'This invoice is void' });
      const balance = (await this.totals(tx, inv.id)).balance_minor;
      if (p.amount_minor > balance) {
        throw new ConflictException({ code: 'overpayment', message: `The balance is ${balance}; the payment is ${p.amount_minor}`, balance_minor: balance });
      }
      const id = newId();
      const now = new Date();
      const receivedAt = opts.receivedAt ?? now;
      const offline = opts.field ? true : this.offline;
      let shift = await openShiftOf(tx, inv.branch_id, userId);
      if (p.method === 'cash' && !shift) {
        if (!opts.field) throw new ConflictException({ code: 'shift_required', message: 'Open your cash shift before taking cash' });
        const shiftId = await openShiftTx(tx, this.changes, this.audit, { tenantId, branchId: inv.branch_id, userId, floatMinor: 0, kind: 'field', at: receivedAt });
        shift = { id: shiftId, kind: 'field' };
      }
      const branchCode = await this.branchCode(tx, inv.branch_id);
      const receiptNo = formatDocNo(branchCode, 'R', now, await nextNumber(tx, tenantId, docScope('R', branchCode, now)));
      await tx.query(
        `insert into payment (id, tenant_id, branch_id, invoice_id, idempotency_key, receipt_no, method, amount_minor, currency, reference, received_by, received_at,
           issued_offline, shift_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [id, tenantId, inv.branch_id, inv.id, idempotencyKey, receiptNo, p.method, p.amount_minor, inv.currency, p.reference?.trim() || null, userId,
          receivedAt.toISOString(), offline, shift?.id ?? null],
      );
      await tx.query('update invoice set version = version + 1, updated_at = now() where id = $1', [inv.id]);
      await emitOwned(tx, this.changes, INVOICE, inv.id, 'invoice.updated', { baseVersion: inv.version, append: { payment: [{ id }] }, transition: { action: 'pay' } });
      await this.audit.record(tx, {
        tenantId, userId, branchId: inv.branch_id, action: 'payment.receive', recordType: 'payment', recordId: id,
        after: {
          receipt_no: receiptNo, method: p.method, amount_minor: p.amount_minor, offline, shift_id: shift?.id ?? null,
          ...(opts.field ? { field_at: receivedAt.toISOString() } : {}),
        },
      });
      return { ...(await this.paymentView(tx, id)), replayed: false };
    }
  }

  /** BIL-008: against a payment, never more than is left of it, with a reason. */
  refund(tenantId: string, userId: string, paymentId: string, amountMinor: number, reason: string, idempotencyKey: string) {
    if (!idempotencyKey || idempotencyKey.length < 8) throw new BadRequestException({ code: 'idempotency_key_required', message: 'Send an Idempotency-Key header with every refund' });
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new BadRequestException({ code: 'invalid_amount', message: 'Amount must be a positive whole number of minor units' });
    return this.db.tx(tenantId, async (tx) => {
      const pay = (await tx.query('select id, invoice_id, method, amount_minor::bigint as amount from payment where id = $1', [paymentId])).rows[0];
      if (!pay) throw new NotFoundException();
      const inv = await this.lock(tx, pay.invoice_id);
      const repeat = await tx.query('select id from refund where idempotency_key = $1', [idempotencyKey]);
      if (repeat.rows[0]) return { ...(await this.view(tx, inv.id)), replayed: true };
      const already = Number((await tx.query('select coalesce(sum(amount_minor), 0)::bigint as r from refund where payment_id = $1', [paymentId])).rows[0].r);
      if (amountMinor > Number(pay.amount) - already) {
        throw new ConflictException({ code: 'refund_exceeds_payment', message: `At most ${Number(pay.amount) - already} can still be refunded from this payment` });
      }
      // Cash is handed back from the refunder's own drawer.
      const shift = await openShiftOf(tx, inv.branch_id, userId);
      if (pay.method === 'cash' && !shift) throw new ConflictException({ code: 'shift_required', message: 'Open your cash shift before refunding cash' });
      const id = newId();
      const now = new Date();
      const branchCode = await this.branchCode(tx, inv.branch_id);
      await tx.query(
        `insert into refund (id, tenant_id, branch_id, invoice_id, payment_id, idempotency_key, refund_no, amount_minor, reason, approved_by, refunded_at,
           issued_offline, shift_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [id, tenantId, inv.branch_id, inv.id, paymentId, idempotencyKey,
          formatDocNo(branchCode, 'RF', now, await nextNumber(tx, tenantId, docScope('RF', branchCode, now))), amountMinor, reason, userId, now.toISOString(), this.offline,
          shift?.id ?? null],
      );
      await tx.query('update invoice set version = version + 1, updated_at = now() where id = $1', [inv.id]);
      await emitOwned(tx, this.changes, INVOICE, inv.id, 'invoice.updated', { baseVersion: inv.version, append: { refund: [{ id }] }, transition: { action: 'refund', reason } });
      await this.audit.record(tx, {
        tenantId, userId, branchId: inv.branch_id, action: 'payment.refund', recordType: 'refund', recordId: id, after: { payment_id: paymentId, amount_minor: amountMinor }, reason,
      });
      return { ...(await this.view(tx, inv.id)), replayed: false };
    });
  }

  forOrder(tenantId: string, orderId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query('select id from invoice where order_id = $1', [orderId]);
      if (!rows[0]) throw new NotFoundException({ code: 'no_invoice', message: 'This order has no invoice' });
      return this.view(tx, rows[0].id);
    });
  }

  receipt(tenantId: string, paymentId: string) {
    return this.db.tx(tenantId, (tx) => this.paymentView(tx, paymentId));
  }

  /** BIL-012: open balances with their age. */
  outstanding(tenantId: string, branchIds: string[] | 'all') {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select i.id, i.invoice_no, i.order_id, i.branch_id, i.currency, i.total_minor::bigint as total_minor, i.created_at,
                o.order_no, o.patient_snapshot, (current_date - i.created_at::date) as age_days,
                (i.total_minor - coalesce(c.credited, 0) - coalesce(p.paid, 0) + coalesce(r.refunded, 0))::bigint as balance_minor
           from invoice i join lab_order o on o.id = i.order_id
           left join (select invoice_id, sum(amount_minor) as credited from credit_note group by invoice_id) c on c.invoice_id = i.id
           left join (select invoice_id, sum(amount_minor) as paid from payment group by invoice_id) p on p.invoice_id = i.id
           left join (select invoice_id, sum(amount_minor) as refunded from refund group by invoice_id) r on r.invoice_id = i.id
          where i.status = 'open' and ($1::uuid[] is null or i.branch_id = any($1))
            and (i.total_minor - coalesce(c.credited, 0) - coalesce(p.paid, 0) + coalesce(r.refunded, 0)) > 0
          order by i.created_at`,
        [branchIds === 'all' ? null : branchIds],
      );
      const items = rows.map((r) => ({ ...r, total_minor: Number(r.total_minor), balance_minor: Number(r.balance_minor), bucket: bucketOf(r.age_days) }));
      const buckets = { '0-30': 0, '31-60': 0, '61-90': 0, '90+': 0 } as Record<string, number>;
      for (const r of items) buckets[r.bucket] += r.balance_minor;
      return { items, buckets, total_minor: items.reduce((s, r) => s + r.balance_minor, 0) };
    });
  }

  /**
   * BIL-014: one branch's day. Figures that have not reached the cloud yet are
   * marked provisional, so nobody mistakes a branch-local total for the final one.
   */
  daily(tenantId: string, branchId: string, date: string, mode: 'cloud' | 'node') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new BadRequestException({ code: 'invalid_date', message: 'Use YYYY-MM-DD' });
    return this.db.tx(tenantId, async (tx) => {
      const tz = (await tx.query('select coalesce(b.timezone, t.timezone) as tz from branch b join tenant t on t.id = b.tenant_id where b.id = $1', [branchId])).rows[0]?.tz;
      if (!tz) throw new NotFoundException({ code: 'branch_not_found', message: 'Branch not found' });
      const day = `(($2::date)::timestamp at time zone $3)`;
      const range = `>= ${day} and %s < ${day} + interval '1 day'`;
      const one = async (sql: string) => (await tx.query(sql, [branchId, date, tz])).rows[0];
      const inv = await one(
        `select count(*)::int as invoices, coalesce(sum(subtotal_minor), 0)::bigint as gross, coalesce(sum(discount_minor), 0)::bigint as discounts,
                coalesce(sum(tax_minor), 0)::bigint as tax, coalesce(sum(total_minor), 0)::bigint as net
           from invoice where branch_id = $1 and status = 'open' and created_at ${range.replace('%s', 'created_at')}`,
      );
      const methods = (await tx.query(
        `select method, count(*)::int as count, sum(amount_minor)::bigint as amount from payment
          where branch_id = $1 and received_at ${range.replace('%s', 'received_at')} group by method order by method`,
        [branchId, date, tz],
      )).rows.map((r) => ({ method: r.method, count: r.count, amount_minor: Number(r.amount) }));
      const refunds = await one(`select count(*)::int as count, coalesce(sum(amount_minor), 0)::bigint as amount from refund where branch_id = $1 and refunded_at ${range.replace('%s', 'refunded_at')}`);
      const credits = await one(`select count(*)::int as count, coalesce(sum(amount_minor), 0)::bigint as amount from credit_note where branch_id = $1 and created_at ${range.replace('%s', 'created_at')}`);
      const offline = await one(`select count(*)::int as n from payment where branch_id = $1 and issued_offline and received_at ${range.replace('%s', 'received_at')}`);

      let provisional: boolean;
      if (mode === 'node') {
        provisional = (await tx.query(`select 1 from change_event where aggregate = 'invoice' and sync_status = 'pending' limit 1`)).rowCount! > 0;
      } else {
        // In the cloud the day is final only once every active node of the branch has pushed after the day ended.
        provisional = (await tx.query(
          `select 1 from node where branch_id = $1 and status = 'active' and (last_push_at is null or last_push_at < ${day} + interval '1 day') limit 1`,
          [branchId, date, tz],
        )).rowCount! > 0;
      }
      const collected = methods.reduce((s, m) => s + m.amount_minor, 0);
      return {
        branch_id: branchId, date, timezone: tz, provisional,
        invoices: inv.invoices, gross_minor: Number(inv.gross), discounts_minor: Number(inv.discounts), tax_minor: Number(inv.tax), net_minor: Number(inv.net),
        collected_minor: collected, by_method: methods,
        refunds: { count: refunds.count, amount_minor: Number(refunds.amount) },
        credit_notes: { count: credits.count, amount_minor: Number(credits.amount) },
        net_collected_minor: collected - Number(refunds.amount),
        payments_issued_offline: offline.n,
      };
    });
  }

  // ---------------------------------------------------------------------------

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async view(tx: Tx, invoiceId: string): Promise<Record<string, any>> {
    const inv = (await tx.query(
      `select id, invoice_no, order_id, branch_id, patient_id, currency, subtotal_minor::bigint, discount_minor::bigint, tax_minor::bigint,
              total_minor::bigint, discount_reason, status, issued_offline, version, created_at
         from invoice where id = $1`,
      [invoiceId],
    )).rows[0];
    if (!inv) throw new NotFoundException();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const num = (r: Record<string, any>, ...keys: string[]): Record<string, any> => ({ ...r, ...Object.fromEntries(keys.map((k) => [k, Number(r[k])])) });
    const lines = (await tx.query('select id, order_item_id, description, qty, unit_minor, discount_minor, tax_minor, line_total_minor from invoice_line where invoice_id = $1 order by sort', [invoiceId]))
      .rows.map((r) => num(r, 'unit_minor', 'discount_minor', 'tax_minor', 'line_total_minor'));
    const payments = (await tx.query(
      `select p.id, p.receipt_no, p.method, p.amount_minor, p.reference, p.received_at, p.issued_offline, u.display_name as received_by_name,
              coalesce((select sum(r.amount_minor) from refund r where r.payment_id = p.id), 0) as refunded_minor
         from payment p left join app_user u on u.id = p.received_by where p.invoice_id = $1 order by p.received_at`,
      [invoiceId],
    )).rows.map((r) => num(r, 'amount_minor', 'refunded_minor'));
    const refunds = (await tx.query('select id, payment_id, refund_no, amount_minor, reason, refunded_at from refund where invoice_id = $1 order by refunded_at', [invoiceId]))
      .rows.map((r) => num(r, 'amount_minor'));
    const credits = (await tx.query('select id, credit_no, order_item_id, amount_minor, reason, created_at from credit_note where invoice_id = $1 order by created_at', [invoiceId]))
      .rows.map((r) => num(r, 'amount_minor'));
    const unsynced = (await tx.query(`select count(*)::int as n from change_event where aggregate_id = $1 and sync_status = 'pending'`, [invoiceId])).rows[0].n;
    return {
      ...num(inv, 'subtotal_minor', 'discount_minor', 'tax_minor', 'total_minor'),
      lines, payments, refunds, credit_notes: credits, ...(await this.totals(tx, invoiceId)), unsynced_changes: unsynced,
    };
  }

  async totals(tx: Tx, invoiceId: string) {
    const r = (await tx.query(
      `select i.total_minor::bigint as total,
              coalesce((select sum(amount_minor) from payment where invoice_id = i.id), 0)::bigint as paid,
              coalesce((select sum(amount_minor) from refund where invoice_id = i.id), 0)::bigint as refunded,
              coalesce((select sum(amount_minor) from credit_note where invoice_id = i.id), 0)::bigint as credited
         from invoice i where i.id = $1`,
      [invoiceId],
    )).rows[0];
    const [total, paid, refunded, credited] = [r.total, r.paid, r.refunded, r.credited].map(Number);
    const balance = total - credited - (paid - refunded);
    // A negative balance is money the lab owes back (e.g. a paid test was cancelled).
    return { paid_minor: paid, refunded_minor: refunded, credited_minor: credited, balance_minor: balance, refund_due_minor: Math.max(-balance, 0) };
  }

  private async paymentView(tx: Tx, paymentId: string) {
    const { rows } = await tx.query(
      `select p.id, p.receipt_no, p.method, p.amount_minor::bigint as amount_minor, p.currency, p.reference, p.received_at, p.issued_offline,
              u.display_name as received_by_name, i.id as invoice_id, i.invoice_no, i.total_minor::bigint as total_minor,
              o.order_no, o.patient_snapshot, t.name as lab_name, b.name as branch_name, b.phone as branch_phone
         from payment p join invoice i on i.id = p.invoice_id join lab_order o on o.id = i.order_id
         join tenant t on t.id = p.tenant_id join branch b on b.id = p.branch_id left join app_user u on u.id = p.received_by
        where p.id = $1`,
      [paymentId],
    );
    if (!rows[0]) throw new NotFoundException();
    const t = await this.totals(tx, rows[0].invoice_id);
    return { ...rows[0], amount_minor: Number(rows[0].amount_minor), total_minor: Number(rows[0].total_minor), balance_after_minor: t.balance_minor };
  }

  /**
   * BIL-007: a discount above the user's limit needs someone with
   * billing:approve_discount in this branch to enter their password at the desk.
   */
  private async approveDiscount(tx: Tx, actor: Actor, branchId: string, subtotal: number, d: DiscountInput) {
    if (!d.reason?.trim() || d.reason.trim().length < 3) throw new BadRequestException({ code: 'reason_required', message: 'A discount needs a reason' });
    const amount = d.amount_minor !== undefined ? d.amount_minor : Math.round((subtotal * (d.percent ?? 0)) / 100);
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > subtotal) {
      throw new BadRequestException({ code: 'invalid_discount', message: 'The discount must be more than zero and at most the order amount' });
    }
    const settings = (await tx.query('select settings from tenant limit 1')).rows[0]?.settings ?? {};
    const limitPct = Number(settings.discount_limit_pct ?? 0);
    if (actor.canApproveDiscount || (amount * 100) / subtotal <= limitPct) return { amount, reason: d.reason.trim(), approvedBy: actor.userId };
    if (!d.approver) {
      throw new ForbiddenException({ code: 'discount_approval_required', message: `Discounts above ${limitPct}% need a supervisor's approval`, limit_pct: limitPct });
    }
    const sup = (await tx.query(`select id, password_hash, status from app_user where username = $1`, [d.approver.username])).rows[0];
    if (!sup || sup.status !== 'active' || !(await verifyPassword(sup.password_hash, d.approver.password))) {
      throw new ForbiddenException({ code: 'approver_invalid', message: 'The approver username or password is incorrect' });
    }
    const allowed = await tx.query(
      `select 1 from user_role ur join role r on r.id = ur.role_id
        where ur.user_id = $1 and 'billing:approve_discount' = any(r.permissions) and (ur.all_branches or $2 = any(ur.branch_ids))
          and (ur.valid_from is null or ur.valid_from <= now()) and (ur.valid_until is null or ur.valid_until > now()) limit 1`,
      [sup.id, branchId],
    );
    if (!allowed.rowCount) throw new ForbiddenException({ code: 'approver_not_allowed', message: 'The approver may not approve discounts in this branch' });
    if (sup.id === actor.userId) throw new ForbiddenException({ code: 'approver_is_requester', message: 'Someone else must approve your discount' });
    return { amount, reason: d.reason.trim(), approvedBy: sup.id as string };
  }

  private async insertLine(tx: Tx, tenantId: string, invoiceId: string, l: ReturnType<typeof lineOf>) {
    await tx.query(
      `insert into invoice_line (id, tenant_id, invoice_id, order_item_id, description, qty, unit_minor, discount_minor, tax_minor, line_total_minor, sort)
       values ($1,$2,$3,$4,$5,1,$6,0,$7,$8,$9)`,
      [newId(), tenantId, invoiceId, l.order_item_id, l.description, l.unit_minor, l.tax_minor, l.line_total_minor, l.sort],
    );
  }

  private async lock(tx: Tx, id: string) {
    const { rows } = await tx.query('select * from invoice where id = $1 for update', [id]);
    if (!rows[0]) throw new NotFoundException({ code: 'invoice_not_found', message: 'Invoice not found' });
    return rows[0];
  }

  private async lockByOrder(tx: Tx, orderId: string) {
    const { rows } = await tx.query('select * from invoice where order_id = $1 for update', [orderId]);
    if (!rows[0]) throw new NotFoundException({ code: 'no_invoice', message: 'This order has no invoice' });
    return rows[0];
  }

  private async branchCode(tx: Tx, branchId: string): Promise<string> {
    return (await tx.query('select code from branch where id = $1', [branchId])).rows[0].code;
  }

  /** Only a branch server can be offline; in the cloud nothing is ever issued offline. */
  private get offline(): boolean {
    return !!this.sync.identity && !this.sync.online;
  }
}

function lineOf(it: BillableItem, sort: number) {
  const tax = Math.round((it.unitMinor * it.taxBp) / 10_000);
  return { order_item_id: it.orderItemId, description: it.description, unit_minor: it.unitMinor, tax_minor: tax, line_total_minor: it.unitMinor + tax, sort };
}

const docScope = (kind: string, branchCode: string, at: Date) => `${kind.toLowerCase()}:${branchCode}:${at.getUTCFullYear()}`;

const bucketOf = (days: number) => (days <= 30 ? '0-30' : days <= 60 ? '31-60' : days <= 90 ? '61-90' : '90+');
