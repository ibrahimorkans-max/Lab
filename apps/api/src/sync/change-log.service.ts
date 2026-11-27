import { ConflictException, Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config/config';
import { newId } from '../common/ids';
import { Tx } from '../db/db.service';
import { HybridClock } from './envelope';

export interface NewChange {
  tenantId: string;
  aggregate: string;
  aggregateId: string;
  type: string;
  baseVersion: number | null;
  newVersion: number | null;
  payload: Record<string, unknown>;
  dependsOn?: string[];
}

/**
 * Writes change events in the caller's transaction, so a domain change and its
 * event commit or roll back together (spec 11.2).
 *  - Node: the event lands in the outbox as `pending`; the sync worker pushes it.
 *  - Cloud: the event is accepted at once and given the next feed position.
 */
@Injectable()
export class ChangeLogService {
  readonly clock: HybridClock;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.clock = new HybridClock(config.nodeId);
  }

  /** The id this process writes records under (origin_node_id). */
  get nodeId(): string {
    return this.config.nodeId;
  }

  async append(tx: Tx, c: NewChange): Promise<string> {
    const eventId = newId();
    const common = [
      eventId, c.tenantId, this.config.nodeId, c.aggregate, c.aggregateId, c.type, c.baseVersion, c.newVersion,
      this.clock.now(), new Date().toISOString(), c.dependsOn ?? [], JSON.stringify(c.payload), `${c.type}/v1`,
    ];

    if (this.config.deploymentMode === 'node') {
      if (!this.config.nodeIdentity) {
        throw new ConflictException({ code: 'node_not_registered', message: 'This Branch Node is not registered with the cloud yet' });
      }
      await tx.query(
        `insert into change_event (event_id, tenant_id, node_id, aggregate, aggregate_id, type, base_version, new_version,
           hlc, local_time, depends_on, payload, payload_schema, node_seq, sync_status)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, nextval('node_event_seq'), 'pending')`,
        common,
      );
      return eventId;
    }

    const seq = await this.nextFeedPosition(tx, c.tenantId);
    await tx.query(
      `insert into change_event (event_id, tenant_id, node_id, aggregate, aggregate_id, type, base_version, new_version,
         hlc, local_time, depends_on, payload, payload_schema, node_seq, cloud_seq, server_received_at, sync_status)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, nextval('node_event_seq'), $14, now(), 'accepted')`,
      [...common, seq],
    );
    return eventId;
  }

  /**
   * Cloud: next feed position for a tenant. The row lock is held until commit, so
   * positions become visible in order and a pull never skips one (spec 11.4).
   */
  async nextFeedPosition(tx: Tx, tenantId: string): Promise<number> {
    await tx.query('insert into tenant_feed (tenant_id) values ($1) on conflict do nothing', [tenantId]);
    const { rows } = await tx.query(
      'update tenant_feed set last_seq = last_seq + 1 where tenant_id = $1 returning last_seq',
      [tenantId],
    );
    return Number(rows[0].last_seq);
  }
}
