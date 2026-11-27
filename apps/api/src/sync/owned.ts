import { Tx } from '../db/db.service';
import { AggregateHandler, ApplyContext, ApplyOutcome, InvalidPayload } from './aggregates';
import { ChangeLogService } from './change-log.service';
import { ChangeEnvelope } from './envelope';

/**
 * Records owned by one Branch Node (spec 11.1): patients, orders, specimens,
 * results, reports. Each event carries the full state of the record after the
 * change (`root`), its child rows, rows appended to append-only history, and the
 * transition taken. The receiver checks version, branch and lifecycle rules and
 * then writes the snapshot. Nothing is merged field by field.
 */
export interface TableSpec {
  table: string;
  columns: string[];
  json?: string[];
  /** bytea columns travel as base64 strings. */
  bytea?: string[];
}

export interface ChildSpec extends TableSpec {
  /** Column holding the root id. */
  parentKey: string;
  /** Conflict target for upsert / dedupe. */
  key: string[];
}

export type Row = Record<string, unknown>;

export interface OwnedPayload {
  root: Row;
  children?: Record<string, Row[]>;
  append?: Record<string, Row[]>;
  transition?: { action: string; [k: string]: unknown };
}

export interface OwnedSpec {
  aggregate: string;
  root: TableSpec;
  /** Upserted with the root (e.g. order items). */
  children?: ChildSpec[];
  /** Insert-only history (e.g. result versions); only the rows created by this change travel. */
  append?: ChildSpec[];
  /** Lifecycle check; returns why the change is not allowed, or null. */
  validate?(prev: Row | null, next: Row, payload: OwnedPayload): string | null;
  /**
   * Cloud only, after a valid change: a reason to open a review case while still
   * accepting the event (e.g. the signer's permission was revoked, AUT-007).
   */
  review?(tx: Tx, prev: Row | null, next: Row, e: ChangeEnvelope): Promise<{ kind: string; detail: Row } | null>;
  /**
   * Invariants checked against the stored state after the change is written
   * (spec 4.4 #16), e.g. refunds never exceed payments. A violation undoes the
   * change and turns the event into a conflict.
   */
  check?(tx: Tx, id: string): Promise<string | null>;
}

const ROOT_REQUIRED = ['id', 'tenant_id', 'branch_id', 'version'];

export function ownedAggregate(spec: OwnedSpec): AggregateHandler {
  for (const c of ROOT_REQUIRED) {
    if (!spec.root.columns.includes(c)) throw new Error(`${spec.aggregate}: root needs column ${c}`);
  }
  return {
    aggregate: spec.aggregate,
    nodeWritable: true,
    async apply(tx: Tx, e: ChangeEnvelope, ctx: ApplyContext): Promise<ApplyOutcome> {
      const p = e.payload as unknown as OwnedPayload;
      if (!p?.root || typeof p.root !== 'object') throw new InvalidPayload('payload.root is required');
      const next = p.root;
      if (next.id !== e.aggregate_id) throw new InvalidPayload('root id must equal aggregate_id');
      if (next.tenant_id !== e.tenant_id) throw new InvalidPayload('root tenant_id must equal the event tenant');
      if (Number(next.version) !== e.new_version) throw new InvalidPayload('root version must equal new_version');

      const { rows } = await tx.query(`select ${spec.root.columns.join(', ')} from ${spec.root.table} where id = $1 for update`, [e.aggregate_id]);
      const prev: Row | null = rows[0] ?? null;

      if (ctx.sourceBranchId && (next.branch_id !== ctx.sourceBranchId || (prev && prev.branch_id !== ctx.sourceBranchId))) {
        return { kind: 'rejected', reason: "A node may only write its own branch's records" };
      }

      const created = e.type.endsWith('.created');
      if (created && prev) return { kind: 'conflict', conflict: 'duplicate_id', detail: { current: prev, incoming: next } };
      if (!created) {
        if (!prev) return { kind: 'deferred', reason: 'The record has not arrived here yet' };
        if (ctx.side === 'node' && Number(prev.version) >= Number(next.version)) return { kind: 'applied' };
        if (Number(prev.version) !== e.base_version) {
          return { kind: 'conflict', conflict: 'stale_version', detail: { current: prev, incoming: next, base_version: e.base_version } };
        }
      }
      const invalid = spec.validate?.(prev, next, p);
      if (invalid) return { kind: 'conflict', conflict: 'invalid_transition', detail: { reason: invalid, current: prev, incoming: next } };

      // Rows that refer to records which have not arrived yet (other aggregates) defer the event.
      await tx.query('savepoint owned_apply');
      try {
        await upsert(tx, spec.root, next, ['id'], e.tenant_id);
        for (const c of spec.children ?? []) {
          for (const row of p.children?.[c.table] ?? []) await upsert(tx, c, checkChild(row, c, next, e), c.key, e.tenant_id);
        }
        for (const a of spec.append ?? []) {
          for (const row of p.append?.[a.table] ?? []) await insertOnce(tx, a, checkChild(row, a, next, e), a.key);
        }
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === '23503') {
          await tx.query('rollback to savepoint owned_apply');
          return { kind: 'deferred', reason: 'Waiting for a related record' };
        }
        // A database rule (unique key, check constraint) refused the change: keep it for review, never drop it silently.
        if (code === '23505' || code === '23514') {
          await tx.query('rollback to savepoint owned_apply');
          return { kind: 'conflict', conflict: 'constraint_violation', detail: { reason: (err as Error).message, incoming: next } };
        }
        throw err;
      }
      const broken = spec.check ? await spec.check(tx, e.aggregate_id) : null;
      if (broken) {
        await tx.query('rollback to savepoint owned_apply');
        return { kind: 'conflict', conflict: 'invariant_violation', detail: { reason: broken, incoming: next } };
      }

      if (ctx.side === 'cloud' && spec.review) {
        const review = await spec.review(tx, prev, next, e);
        if (review) return { kind: 'applied', review };
      }
      return { kind: 'applied' };
    },
  };
}

function checkChild(row: Row, c: ChildSpec, root: Row, e: ChangeEnvelope): Row {
  if (row[c.parentKey] !== root.id) throw new InvalidPayload(`${c.table}.${c.parentKey} must refer to the record`);
  if (row.tenant_id !== e.tenant_id) throw new InvalidPayload(`${c.table}.tenant_id must equal the event tenant`);
  return row;
}

function values(spec: TableSpec, row: Row): unknown[] {
  return spec.columns.map((c) => {
    const v = row[c];
    if (v === undefined || v === null) return null;
    if (spec.json?.includes(c)) return JSON.stringify(v);
    if (spec.bytea?.includes(c)) return Buffer.from(String(v), 'base64');
    return v;
  });
}

async function upsert(tx: Tx, spec: TableSpec, row: Row, key: string[], tenantId: string) {
  if (row.tenant_id !== tenantId) throw new InvalidPayload(`${spec.table}.tenant_id must equal the event tenant`);
  const cols = spec.columns;
  // A row never moves between tenants, so tenant_id is never part of the update.
  const updates = cols.filter((c) => !key.includes(c) && c !== 'tenant_id').map((c) => `${c} = excluded.${c}`).join(', ');
  await tx.query(
    `insert into ${spec.table} (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})
     on conflict (${key.join(', ')}) do ${updates ? `update set ${updates}` : 'nothing'}`,
    values(spec, row),
  );
}

async function insertOnce(tx: Tx, spec: TableSpec, row: Row, key: string[]) {
  const cols = spec.columns;
  await tx.query(
    `insert into ${spec.table} (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})
     on conflict (${key.join(', ')}) do nothing`,
    values(spec, row),
  );
}

/** Reads a table row as it should travel: json as objects, bytea as base64. */
async function readRows(tx: Tx, spec: TableSpec, where: string, params: unknown[]): Promise<Row[]> {
  const select = spec.columns.map((c) => (spec.bytea?.includes(c) ? `encode(${c}, 'base64') as ${c}` : c)).join(', ');
  const { rows } = await tx.query(`select ${select} from ${spec.table} where ${where}`, params);
  return rows.map((r) => JSON.parse(JSON.stringify(r)) as Row);
}

/**
 * Writes the change event for an owned record after the service has changed it,
 * in the same transaction. Reads the record back so the event is exactly what was
 * stored.
 */
export async function emitOwned(
  tx: Tx,
  changes: ChangeLogService,
  spec: OwnedSpec,
  id: string,
  type: string,
  opts: { baseVersion: number | null; append?: Record<string, Row[]>; transition?: OwnedPayload['transition'] },
): Promise<void> {
  const [root] = await readRows(tx, spec.root, 'id = $1', [id]);
  if (!root) throw new Error(`${spec.aggregate} ${id} not found`);
  const children: Record<string, Row[]> = {};
  for (const c of spec.children ?? []) children[c.table] = await readRows(tx, c, `${c.parentKey} = $1`, [id]);
  const append: Record<string, Row[]> = {};
  for (const a of spec.append ?? []) {
    const wanted = opts.append?.[a.table];
    if (!wanted?.length) continue;
    // Re-read so the event carries the stored form of each appended row.
    const keyCol = a.key.length === 1 ? a.key[0] : 'id';
    append[a.table] = await readRows(tx, a, `${keyCol} = any($1)`, [wanted.map((w) => w[keyCol])]);
  }
  await changes.append(tx, {
    tenantId: String(root.tenant_id),
    aggregate: spec.aggregate,
    aggregateId: id,
    type,
    baseVersion: opts.baseVersion,
    newVersion: Number(root.version),
    payload: { root, children, append, ...(opts.transition ? { transition: opts.transition } : {}) },
  });
}
