import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { formatDocNo, nextNumber } from '../clinical/numbers';
import { newId } from '../common/ids';
import { DbService, Tx } from '../db/db.service';
import { ChangeLogService } from '../sync/change-log.service';
import { emitOwned } from '../sync/owned';
import { CASH_SHIFT, EXPENSE } from './aggregate';

export interface ShiftFigures {
  opening_float_minor: number;
  cash_payments_minor: number;
  cash_refunds_minor: number;
  drawer_expenses_minor: number;
  /** What should be in the drawer: float + cash in - cash out. */
  expected_minor: number;
  /** Every method taken in the shift (BIL-010 per-method breakdown). */
  by_method: { method: string; count: number; amount_minor: number; refunded_minor: number }[];
  adjustments_minor: number;
}

/** Locks and returns the user's open shift in the branch, if any. */
export async function openShiftOf(tx: Tx, branchId: string, userId: string): Promise<{ id: string; kind: string } | null> {
  const { rows } = await tx.query(`select id, kind from cash_shift where branch_id = $1 and cashier_id = $2 and status = 'open' for update`, [branchId, userId]);
  return rows[0] ?? null;
}

/** Opens a shift inside a caller's transaction (also used for a phlebotomist's field cash). */
export async function openShiftTx(
  tx: Tx, changes: ChangeLogService, audit: AuditService,
  a: { tenantId: string; branchId: string; userId: string; floatMinor: number; kind: 'desk' | 'field'; at: Date; note?: string | null },
): Promise<string> {
  if (await openShiftOf(tx, a.branchId, a.userId)) throw new ConflictException({ code: 'shift_already_open', message: 'You already have an open shift' });
  const b = (await tx.query('select b.code, t.currency from branch b join tenant t on t.id = b.tenant_id where b.id = $1', [a.branchId])).rows[0];
  const id = newId();
  const shiftNo = formatDocNo(b.code, 'SH', a.at, await nextNumber(tx, a.tenantId, `sh:${b.code}:${a.at.getUTCFullYear()}`));
  await tx.query(
    `insert into cash_shift (id, tenant_id, branch_id, shift_no, cashier_id, kind, currency, opening_float_minor, opened_at, status, note, version,
       origin_node_id, created_at, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'open',$10,1,$11,now(),now())`,
    [id, a.tenantId, a.branchId, shiftNo, a.userId, a.kind, b.currency, a.floatMinor, a.at.toISOString(), a.note ?? null, changes.nodeId],
  );
  await emitOwned(tx, changes, CASH_SHIFT, id, 'cash_shift.created', { baseVersion: null, transition: { action: 'open' } });
  await audit.record(tx, {
    tenantId: a.tenantId, userId: a.userId, branchId: a.branchId, action: 'shift.open', recordType: 'cash_shift', recordId: id,
    after: { shift_no: shiftNo, opening_float_minor: a.floatMinor, kind: a.kind },
  });
  return id;
}

/**
 * BIL-010: the drawer's expected cash is the opening float, plus cash taken, minus
 * cash refunded and cash paid out for expenses. Adjustments (BIL-011) are kept
 * apart so the figures frozen at closing never change.
 */
export async function shiftFigures(tx: Tx, shiftId: string): Promise<ShiftFigures> {
  const { rows } = await tx.query(
    `select s.opening_float_minor::bigint as float,
            coalesce((select sum(amount_minor) from payment where shift_id = s.id and method = 'cash'), 0)::bigint as cash_in,
            coalesce((select sum(r.amount_minor) from refund r join payment p on p.id = r.payment_id where r.shift_id = s.id and p.method = 'cash'), 0)::bigint as cash_out,
            coalesce((select sum(amount_minor) from expense where shift_id = s.id and status = 'recorded'), 0)::bigint as expenses,
            coalesce((select sum(amount_minor) from shift_adjustment where shift_id = s.id), 0)::bigint as adjustments
       from cash_shift s where s.id = $1`,
    [shiftId],
  );
  if (!rows[0]) throw new NotFoundException({ code: 'shift_not_found', message: 'Shift not found' });
  const r = rows[0];
  const methods = (await tx.query(
    `select p.method, count(*)::int as count, sum(p.amount_minor)::bigint as amount,
            coalesce(sum((select sum(r.amount_minor) from refund r where r.payment_id = p.id and r.shift_id = $1)), 0)::bigint as refunded
       from payment p where p.shift_id = $1 group by p.method order by p.method`,
    [shiftId],
  )).rows;
  const [float, cashIn, cashOut, expenses] = [r.float, r.cash_in, r.cash_out, r.expenses].map(Number);
  return {
    opening_float_minor: float,
    cash_payments_minor: cashIn,
    cash_refunds_minor: cashOut,
    drawer_expenses_minor: expenses,
    expected_minor: float + cashIn - cashOut - expenses,
    by_method: methods.map((m) => ({ method: m.method, count: m.count, amount_minor: Number(m.amount), refunded_minor: Number(m.refunded) })),
    adjustments_minor: Number(r.adjustments),
  };
}

const EXPENSE_FROM = ['drawer', 'bank', 'card', 'other'] as const;
export type ExpenseSource = (typeof EXPENSE_FROM)[number];

export interface ExpenseInput {
  category: string;
  description?: string;
  amount_minor: number;
  payee: string;
  paid_from: ExpenseSource;
  spent_on?: string;
  attachment?: { name: string; type: string; base64: string };
}

const ATTACHMENT_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];

/** BIL-010/011 shifts and BIL-015 expenses, on the branch server. */
@Injectable()
export class ShiftsService {
  constructor(
    private readonly db: DbService,
    private readonly changes: ChangeLogService,
    private readonly audit: AuditService,
  ) {}

  open(tenantId: string, branchId: string, userId: string, floatMinor: number, note?: string) {
    if (!Number.isSafeInteger(floatMinor) || floatMinor < 0) throw new BadRequestException({ code: 'invalid_amount', message: 'The opening float must be zero or more' });
    return this.db.tx(tenantId, async (tx) => {
      const id = await openShiftTx(tx, this.changes, this.audit, { tenantId, branchId, userId, floatMinor, kind: 'desk', at: new Date(), note });
      return this.view(tx, id);
    });
  }

  /** The caller's open shift in this branch, with live figures; null when there is none. */
  current(tenantId: string, branchId: string, userId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(`select id from cash_shift where branch_id = $1 and cashier_id = $2 and status = 'open'`, [branchId, userId]);
      return { shift: rows[0] ? await this.view(tx, rows[0].id) : null };
    });
  }

  get(tenantId: string, id: string) {
    return this.db.tx(tenantId, (tx) => this.view(tx, id));
  }

  list(tenantId: string, branchIds: string[] | 'all', filter: { status?: string; date?: string }) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select s.id from cash_shift s
          where ($1::uuid[] is null or s.branch_id = any($1)) and ($2::text is null or s.status = $2)
            and ($3::date is null or s.opened_at::date = $3::date)
          order by s.opened_at desc limit 100`,
        [branchIds === 'all' ? null : branchIds, filter.status ?? null, filter.date ?? null],
      );
      return { items: await Promise.all(rows.map((r) => this.view(tx, r.id))) };
    });
  }

  /**
   * Closing freezes what the drawer should hold and what was counted. Only the
   * cashier closes their own shift, unless the user may adjust shifts.
   */
  close(tenantId: string, userId: string, mayCloseOthers: boolean, id: string, countedMinor: number, note?: string) {
    if (!Number.isSafeInteger(countedMinor) || countedMinor < 0) throw new BadRequestException({ code: 'invalid_amount', message: 'The counted amount must be zero or more' });
    return this.db.tx(tenantId, async (tx) => {
      const s = await this.lock(tx, id);
      if (s.status !== 'open') throw new ConflictException({ code: 'shift_closed', message: 'This shift is already closed' });
      if (s.cashier_id !== userId && !mayCloseOthers) throw new ForbiddenException({ code: 'not_your_shift', message: "Only the cashier or a supervisor can close this shift" });
      const f = await shiftFigures(tx, id);
      const breakdown = { ...f, difference_minor: countedMinor - f.expected_minor };
      await tx.query(
        `update cash_shift set status = 'closed', closed_at = now(), closed_by = $2, counted_minor = $3, expected_minor = $4, breakdown = $5,
                note = coalesce($6, note), version = version + 1, updated_at = now() where id = $1`,
        [id, userId, countedMinor, f.expected_minor, JSON.stringify(breakdown), note?.trim() || null],
      );
      await emitOwned(tx, this.changes, CASH_SHIFT, id, 'cash_shift.updated', { baseVersion: s.version, transition: { action: 'close' } });
      await this.audit.record(tx, {
        tenantId, userId, branchId: s.branch_id, action: 'shift.close', recordType: 'cash_shift', recordId: id,
        after: { counted_minor: countedMinor, expected_minor: f.expected_minor, difference_minor: countedMinor - f.expected_minor },
      });
      return this.view(tx, id);
    });
  }

  /** BIL-011: a correction to a closed shift is a new entry with a reason. */
  adjust(tenantId: string, userId: string, id: string, amountMinor: number, reason: string) {
    if (!Number.isSafeInteger(amountMinor) || amountMinor === 0) throw new BadRequestException({ code: 'invalid_amount', message: 'The adjustment must be a non-zero whole amount' });
    return this.db.tx(tenantId, async (tx) => {
      const s = await this.lock(tx, id);
      if (s.status !== 'closed') throw new ConflictException({ code: 'shift_open', message: 'Adjust a shift after it is closed' });
      const adjId = newId();
      await tx.query(
        `insert into shift_adjustment (id, tenant_id, branch_id, shift_id, amount_minor, reason, created_by, created_at) values ($1,$2,$3,$4,$5,$6,$7,now())`,
        [adjId, tenantId, s.branch_id, id, amountMinor, reason.trim(), userId],
      );
      // The root only moves its version: everything it froze stays as it was.
      await tx.query('update cash_shift set version = version + 1, updated_at = now() where id = $1', [id]);
      await emitOwned(tx, this.changes, CASH_SHIFT, id, 'cash_shift.updated', {
        baseVersion: s.version, append: { shift_adjustment: [{ id: adjId }] }, transition: { action: 'adjust' },
      });
      await this.audit.record(tx, {
        tenantId, userId, branchId: s.branch_id, action: 'shift.adjust', recordType: 'cash_shift', recordId: id, after: { amount_minor: amountMinor }, reason,
      });
      return this.view(tx, id);
    });
  }

  // ------------------------------------------------------------------ expenses

  recordExpense(tenantId: string, branchId: string, userId: string, e: ExpenseInput) {
    if (!EXPENSE_FROM.includes(e.paid_from)) throw new BadRequestException({ code: 'invalid_source', message: `paid_from must be one of ${EXPENSE_FROM.join(', ')}` });
    if (!Number.isSafeInteger(e.amount_minor) || e.amount_minor <= 0) throw new BadRequestException({ code: 'invalid_amount', message: 'Amount must be a positive whole number of minor units' });
    let file: Buffer | null = null;
    if (e.attachment) {
      if (!ATTACHMENT_TYPES.includes(e.attachment.type)) throw new BadRequestException({ code: 'invalid_attachment', message: 'Attach a PDF or an image' });
      file = Buffer.from(e.attachment.base64, 'base64');
      if (!file.length || file.length > 1024 * 1024) throw new BadRequestException({ code: 'attachment_too_large', message: 'The attachment must be at most 1 MB' });
    }
    return this.db.tx(tenantId, async (tx) => {
      let shiftId: string | null = null;
      if (e.paid_from === 'drawer') {
        const s = await openShiftOf(tx, branchId, userId);
        if (!s) throw new ConflictException({ code: 'shift_required', message: 'Open your cash shift before paying an expense from the drawer' });
        shiftId = s.id;
      }
      const b = (await tx.query('select b.code, t.currency, coalesce(b.timezone, t.timezone) as tz from branch b join tenant t on t.id = b.tenant_id where b.id = $1', [branchId])).rows[0];
      const now = new Date();
      const today = (await tx.query(`select to_char(now() at time zone $1, 'YYYY-MM-DD') as d`, [b.tz])).rows[0].d;
      if (e.spent_on && (!/^\d{4}-\d{2}-\d{2}$/.test(e.spent_on) || e.spent_on > today)) {
        throw new BadRequestException({ code: 'invalid_date', message: 'The date must be today or earlier (YYYY-MM-DD)' });
      }
      const id = newId();
      const no = formatDocNo(b.code, 'EXP', now, await nextNumber(tx, tenantId, `exp:${b.code}:${now.getUTCFullYear()}`));
      await tx.query(
        `insert into expense (id, tenant_id, branch_id, expense_no, category, description, amount_minor, currency, payee, paid_from, shift_id, spent_on,
           attachment_name, attachment_type, attachment, status, version, origin_node_id, created_by, created_at, updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'recorded',1,$16,$17,now(),now())`,
        [id, tenantId, branchId, no, e.category.trim(), e.description?.trim() || null, e.amount_minor, b.currency, e.payee.trim(), e.paid_from, shiftId,
          e.spent_on ?? today, e.attachment?.name ?? null, e.attachment?.type ?? null, file, this.changes.nodeId, userId],
      );
      await emitOwned(tx, this.changes, EXPENSE, id, 'expense.created', { baseVersion: null, transition: { action: 'record' } });
      await this.audit.record(tx, {
        tenantId, userId, branchId, action: 'expense.record', recordType: 'expense', recordId: id,
        after: { expense_no: no, amount_minor: e.amount_minor, category: e.category, paid_from: e.paid_from },
      });
      return this.expenseView(tx, id);
    });
  }

  /** A cash expense in a closed shift is part of that shift's frozen figures: correct it with an adjustment. */
  voidExpense(tenantId: string, userId: string, id: string, reason: string) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select e.*, s.status as shift_status from expense e left join cash_shift s on s.id = e.shift_id where e.id = $1 for update of e`, [id],
      );
      const e = rows[0];
      if (!e) throw new NotFoundException();
      if (e.status === 'void') throw new ConflictException({ code: 'already_void', message: 'This expense is already void' });
      if (e.shift_status === 'closed') throw new ConflictException({ code: 'shift_closed', message: 'The shift is closed. Record an adjustment to the shift instead.' });
      await tx.query(`update expense set status = 'void', void_reason = $2, version = version + 1, updated_at = now() where id = $1`, [id, reason.trim()]);
      await emitOwned(tx, this.changes, EXPENSE, id, 'expense.updated', { baseVersion: e.version, transition: { action: 'void', reason } });
      await this.audit.record(tx, { tenantId, userId, branchId: e.branch_id, action: 'expense.void', recordType: 'expense', recordId: id, reason });
      return this.expenseView(tx, id);
    });
  }

  /** Defaults to this month so far, in the lab's own calendar (expenses are dated there). */
  expenses(tenantId: string, branchIds: string[] | 'all', fromDate?: string, toDate?: string) {
    if (![fromDate, toDate].every((d) => d === undefined || /^\d{4}-\d{2}-\d{2}$/.test(d))) throw new BadRequestException({ code: 'invalid_date', message: 'Use YYYY-MM-DD' });
    return this.db.tx(tenantId, async (tx) => {
      const today = (await tx.query(`select to_char(now() at time zone timezone, 'YYYY-MM-DD') as d from tenant limit 1`)).rows[0].d as string;
      const from = fromDate ?? `${today.slice(0, 8)}01`;
      const to = toDate ?? today;
      const { rows } = await tx.query(
        `select e.id from expense e where ($1::uuid[] is null or e.branch_id = any($1)) and e.spent_on between $2 and $3 order by e.spent_on desc, e.created_at desc`,
        [branchIds === 'all' ? null : branchIds, from, to],
      );
      const items = await Promise.all(rows.map((r) => this.expenseView(tx, r.id)));
      const recorded = items.filter((i) => i.status === 'recorded');
      const byCategory: Record<string, number> = {};
      for (const i of recorded) byCategory[i.category] = (byCategory[i.category] ?? 0) + i.amount_minor;
      return { items, total_minor: recorded.reduce((s, i) => s + i.amount_minor, 0), by_category: byCategory };
    });
  }

  attachment(tenantId: string, id: string) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query('select branch_id, attachment, attachment_type, attachment_name from expense where id = $1', [id]);
      if (!rows[0]?.attachment) throw new NotFoundException({ code: 'no_attachment', message: 'This expense has no attachment' });
      return rows[0] as { branch_id: string; attachment: Buffer; attachment_type: string; attachment_name: string };
    });
  }

  // ---------------------------------------------------------------------------

  async view(tx: Tx, id: string) {
    const { rows } = await tx.query(
      `select s.id, s.branch_id, s.shift_no, s.cashier_id, u.display_name as cashier_name, s.kind, s.currency, s.opening_float_minor::bigint, s.opened_at,
              s.status, s.closed_at, s.counted_minor::bigint, s.expected_minor::bigint, s.breakdown, s.note, s.version
         from cash_shift s left join app_user u on u.id = s.cashier_id where s.id = $1`,
      [id],
    );
    if (!rows[0]) throw new NotFoundException({ code: 'shift_not_found', message: 'Shift not found' });
    const s = rows[0];
    const live = await shiftFigures(tx, id);
    const adjustments = (await tx.query(
      `select a.id, a.amount_minor::bigint, a.reason, a.created_at, u.display_name as by_name
         from shift_adjustment a left join app_user u on u.id = a.created_by where a.shift_id = $1 order by a.created_at`,
      [id],
    )).rows.map((a) => ({ ...a, amount_minor: Number(a.amount_minor) }));
    const closed = s.status === 'closed';
    const expected = closed ? Number(s.expected_minor) : live.expected_minor;
    const counted = closed ? Number(s.counted_minor) : null;
    return {
      ...s,
      opening_float_minor: Number(s.opening_float_minor),
      // A closed shift reports what was frozen at closing; an open one, the drawer now.
      figures: closed ? (s.breakdown as ShiftFigures) : live,
      expected_minor: expected,
      counted_minor: counted,
      difference_minor: counted === null ? null : counted - expected,
      adjustments,
      adjustments_minor: live.adjustments_minor,
      // The difference after corrections: an adjustment explains part of a shortage or surplus.
      adjusted_difference_minor: counted === null ? null : counted - (expected + live.adjustments_minor),
    };
  }

  private async expenseView(tx: Tx, id: string) {
    const { rows } = await tx.query(
      `select e.id, e.branch_id, e.expense_no, e.category, e.description, e.amount_minor::bigint, e.currency, e.payee, e.paid_from, e.shift_id,
              e.spent_on, e.attachment_name, e.attachment_type, (e.attachment is not null) as has_attachment, e.status, e.void_reason, e.created_at,
              u.display_name as created_by_name
         from expense e left join app_user u on u.id = e.created_by where e.id = $1`,
      [id],
    );
    if (!rows[0]) throw new NotFoundException();
    return { ...rows[0], amount_minor: Number(rows[0].amount_minor) } as Record<string, unknown> & { amount_minor: number; status: string; category: string };
  }

  private async lock(tx: Tx, id: string) {
    const { rows } = await tx.query('select * from cash_shift where id = $1 for update', [id]);
    if (!rows[0]) throw new NotFoundException({ code: 'shift_not_found', message: 'Shift not found' });
    return rows[0];
  }
}
