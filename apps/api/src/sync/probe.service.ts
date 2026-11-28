import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { APP_CONFIG, AppConfig } from '../config/config';
import { newId } from '../common/ids';
import { DbService } from '../db/db.service';
import { ChangeLogService } from './change-log.service';
import { lockProbe, PROBE, PROBE_COLUMNS } from './probe.aggregate';

/** Conflicts that kept the incoming change and only ask a person to look at it. */
const REVIEW_KINDS = ['authorization_review', 'possible_duplicate'];

/**
 * Writes to the sync probe. The same code runs on a node (event goes to the
 * outbox) and in the cloud (event is accepted and published at once).
 */
@Injectable()
export class ProbeService {
  constructor(
    private readonly db: DbService,
    private readonly changes: ChangeLogService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  list(tenantId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(`select ${PROBE_COLUMNS} from sync_probe order by created_at desc limit 500`);
      return rows;
    });
  }

  create(tenantId: string, userId: string, branchId: string, label: string, counter = 0) {
    return this.db.tx(tenantId, async (tx) => {
      const id = newId();
      const now = new Date().toISOString();
      await tx.query(
        `insert into sync_probe (id, tenant_id, branch_id, label, counter, version, origin_node_id, created_by, created_at, updated_at)
         values ($1, $2, $3, $4, $5, 1, $6, $7, $8, $8)`,
        [id, tenantId, branchId, label, counter, this.config.nodeId, userId, now],
      );
      await this.changes.append(tx, {
        tenantId, aggregate: PROBE, aggregateId: id, type: 'sync_probe.created', baseVersion: null, newVersion: 1,
        payload: { branch_id: branchId, label, counter, created_by: userId },
      });
      const { rows } = await tx.query(`select ${PROBE_COLUMNS} from sync_probe where id = $1`, [id]);
      return rows[0];
    });
  }

  update(tenantId: string, id: string, expectedVersion: number, change: { label?: string; counter?: number }) {
    if (change.label === undefined && change.counter === undefined) {
      throw new BadRequestException({ code: 'nothing_to_change', message: 'Send label or counter' });
    }
    return this.db.tx(tenantId, async (tx) => {
      const current = await lockProbe(tx, id);
      if (!current) throw new NotFoundException();
      if (current.version !== expectedVersion) {
        throw new ConflictException({ code: 'version_conflict', message: 'The record was changed by someone else', current });
      }
      const { rows } = await tx.query(
        `update sync_probe set label = coalesce($2, label), counter = coalesce($3, counter), version = version + 1, updated_at = now()
          where id = $1 returning ${PROBE_COLUMNS}`,
        [id, change.label ?? null, change.counter ?? null],
      );
      await this.changes.append(tx, {
        tenantId, aggregate: PROBE, aggregateId: id, type: 'sync_probe.updated',
        baseVersion: current.version, newVersion: current.version + 1, payload: change,
      });
      return rows[0];
    });
  }

  /**
   * Cloud: settles a conflict by a person's decision. Either way the result is
   * published as a `resolved` snapshot with a new version, which every node applies
   * over its local copy.
   */
  resolve(tenantId: string, userId: string, conflictId: string, choice: 'keep_current' | 'accept_incoming', note: string) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select c.*, e.payload as incoming from sync_conflict c join change_event e on e.event_id = c.event_id
          where c.id = $1 for update of c`,
        [conflictId],
      );
      const c = rows[0];
      if (!c) throw new NotFoundException();
      if (c.status !== 'open') throw new ConflictException({ code: 'already_resolved', message: 'This conflict is already resolved' });
      // Review cases (AUT-007, PAT-005) kept the incoming change; resolving one records who reviewed it and why.
      if (REVIEW_KINDS.includes(c.kind)) {
        if (choice !== 'keep_current') throw new BadRequestException({ code: 'invalid_choice', message: 'A review case is closed with keep_current' });
        await tx.query(
          `update sync_conflict set status = 'resolved', resolution = 'reviewed', note = $2, resolved_by = $3, resolved_at = now() where id = $1`,
          [conflictId, note, userId],
        );
        await this.audit.record(tx, {
          tenantId, userId, action: 'sync.review_closed', recordType: c.aggregate, recordId: c.aggregate_id, after: { kind: c.kind, detail: c.detail }, reason: note,
        });
        return { id: conflictId, status: 'resolved', resolution: 'reviewed' };
      }
      if (c.aggregate !== PROBE) throw new BadRequestException({ code: 'unsupported_aggregate', message: `No resolver for ${c.aggregate}` });

      let current = await lockProbe(tx, c.aggregate_id);
      if (!current) throw new NotFoundException({ code: 'record_missing', message: 'The record no longer exists' });
      const before = current;
      if (choice === 'accept_incoming') {
        const label = typeof c.incoming.label === 'string' ? c.incoming.label : null;
        const counter = typeof c.incoming.counter === 'number' ? c.incoming.counter : null;
        await tx.query('update sync_probe set label = coalesce($2, label), counter = coalesce($3, counter) where id = $1', [current.id, label, counter]);
      }
      const updated = await tx.query(
        `update sync_probe set version = version + 1, updated_at = now() where id = $1 returning ${PROBE_COLUMNS}`,
        [current.id],
      );
      current = updated.rows[0];
      await this.changes.append(tx, {
        tenantId, aggregate: PROBE, aggregateId: current!.id, type: 'sync_probe.resolved',
        baseVersion: before.version, newVersion: current!.version, payload: { ...current!, conflict_id: conflictId, choice },
      });
      await tx.query(
        `update sync_conflict set status = 'resolved', resolution = $2, note = $3, resolved_by = $4, resolved_at = now() where id = $1`,
        [conflictId, choice, note, userId],
      );
      await this.audit.record(tx, {
        tenantId, userId, action: 'sync.conflict_resolved', recordType: PROBE, recordId: current!.id,
        before, after: current, reason: `${choice}: ${note}`,
      });
      return { conflict_id: conflictId, resolution: choice, record: current };
    });
  }
}
