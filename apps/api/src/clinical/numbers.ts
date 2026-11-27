import { Tx } from '../db/db.service';

/**
 * Human-readable numbers (BRN-003). Each Branch Node draws from its own local
 * sequence with its branch code as prefix, so numbers issued offline on
 * different branches never collide and need no coordination.
 */
export async function nextNumber(tx: Tx, tenantId: string, scope: string): Promise<number> {
  const { rows } = await tx.query(
    `insert into number_sequence (tenant_id, scope, next) values ($1, $2, 2)
     on conflict (tenant_id, scope) do update set next = number_sequence.next + 1
     returning next - 1 as n`,
    [tenantId, scope],
  );
  return Number(rows[0].n);
}

const pad = (n: number, width: number) => String(n).padStart(width, '0');
const yy = (d: Date) => pad(d.getUTCFullYear() % 100, 2);
const mm = (d: Date) => pad(d.getUTCMonth() + 1, 2);

/** KHI-000123 */
export const formatMrn = (branchCode: string, n: number) => `${branchCode}-${pad(n, 6)}`;
/** KHI-2611-000184 */
export const formatOrderNo = (branchCode: string, at: Date, n: number) => `${branchCode}-${yy(at)}${mm(at)}-${pad(n, 6)}`;
/** KHI260001842: Code 128 friendly, no separators (SPC-001). */
export const formatAccession = (branchCode: string, at: Date, n: number) => `${branchCode}${yy(at)}${pad(n, 7)}`;

/** KHI-INV-26-000001, KHI-R-26-000001 (receipt), KHI-RF-… (refund), KHI-CN-… (credit note); gapless per branch and year (BIL-006). */
export const formatDocNo = (branchCode: string, kind: string, at: Date, n: number) => `${branchCode}-${kind}-${yy(at)}-${pad(n, 6)}`;
