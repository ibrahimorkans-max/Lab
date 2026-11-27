import { Tx } from '../db/db.service';
import { AggregateHandler, ApplyContext, ApplyOutcome, int, InvalidPayload, str } from './aggregates';
import { ChangeEnvelope } from './envelope';

export const PROBE = 'sync_probe';

export interface ProbeRow {
  id: string;
  tenant_id: string;
  branch_id: string;
  label: string;
  counter: number;
  version: number;
  origin_node_id: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export const PROBE_COLUMNS = 'id, tenant_id, branch_id, label, counter::int as counter, version, origin_node_id, created_by, created_at, updated_at';

/**
 * The sync probe: versioned, writable from a node or the cloud, so it exercises
 * every path including stale-version conflicts.
 *   created  {branch_id, label, counter}
 *   updated  {label?, counter?}            base_version must match
 *   resolved {full snapshot}               cloud only; overrides after a conflict
 */
export const probeAggregate: AggregateHandler = {
  aggregate: PROBE,
  nodeWritable: true,

  async apply(tx: Tx, e: ChangeEnvelope, ctx: ApplyContext): Promise<ApplyOutcome> {
    const p = e.payload;
    const current = await lockProbe(tx, e.aggregate_id);

    switch (e.type) {
      case 'sync_probe.created': {
        const branchId = str(p.branch_id, 'branch_id', 36);
        const label = str(p.label, 'label');
        const counter = int(p.counter, 'counter');
        if (e.new_version !== 1) throw new InvalidPayload('a created event must have new_version 1');
        if (ctx.sourceBranchId && ctx.sourceBranchId !== branchId) {
          return { kind: 'rejected', reason: 'A node may only create records for its own branch' };
        }
        if (current) {
          return { kind: 'conflict', conflict: 'duplicate_id', detail: { current, incoming: p } };
        }
        await tx.query(
          `insert into sync_probe (id, tenant_id, branch_id, label, counter, version, origin_node_id, created_by, created_at, updated_at)
           values ($1, $2, $3, $4, $5, 1, $6, $7, $8, $8)`,
          [e.aggregate_id, e.tenant_id, branchId, label, counter, e.node_id, p.created_by ?? null, e.local_time],
        );
        return { kind: 'applied' };
      }

      case 'sync_probe.updated': {
        const label = p.label === undefined ? undefined : str(p.label, 'label');
        const counter = p.counter === undefined ? undefined : int(p.counter, 'counter');
        if (!current) return { kind: 'deferred', reason: 'The record has not been created here yet' };
        if (ctx.sourceBranchId && ctx.sourceBranchId !== current.branch_id) {
          return { kind: 'rejected', reason: "A node may only change its own branch's records" };
        }
        if (e.base_version === null || e.new_version !== e.base_version + 1) {
          throw new InvalidPayload('an update must have new_version = base_version + 1');
        }
        if (current.version >= e.new_version && ctx.side === 'node') {
          return { kind: 'applied' }; // already have this or a later version
        }
        if (current.version !== e.base_version) {
          return { kind: 'conflict', conflict: 'stale_version', detail: { current, incoming: p, base_version: e.base_version } };
        }
        await tx.query(
          `update sync_probe set label = coalesce($2, label), counter = coalesce($3, counter), version = $4, updated_at = $5
            where id = $1`,
          [e.aggregate_id, label ?? null, counter ?? null, e.new_version, e.local_time],
        );
        return { kind: 'applied' };
      }

      case 'sync_probe.resolved': {
        if (ctx.side === 'cloud') return { kind: 'rejected', reason: 'Only the cloud resolves conflicts' };
        const s = p as unknown as ProbeRow;
        await tx.query(
          `insert into sync_probe (id, tenant_id, branch_id, label, counter, version, origin_node_id, created_by, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           on conflict (id) do update set label = excluded.label, counter = excluded.counter, version = excluded.version,
             updated_at = excluded.updated_at`,
          [s.id, e.tenant_id, s.branch_id, s.label, s.counter, s.version, s.origin_node_id, s.created_by, s.created_at, s.updated_at],
        );
        return { kind: 'applied' };
      }

      default:
        throw new InvalidPayload(`unknown event type ${e.type}`);
    }
  },
};

export async function lockProbe(tx: Tx, id: string): Promise<ProbeRow | undefined> {
  const { rows } = await tx.query(`select ${PROBE_COLUMNS} from sync_probe where id = $1 for update`, [id]);
  return rows[0];
}
