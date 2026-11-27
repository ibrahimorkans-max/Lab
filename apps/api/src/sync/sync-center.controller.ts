import {
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { IsIn, IsString, Length } from 'class-validator';
import { Auth, AuthContext, OnlyIn, RequirePermission, RequireReauth } from '../auth/auth.decorators';
import { APP_CONFIG, AppConfig } from '../config/config';
import { DbService } from '../db/db.service';
import { ProbeService } from './probe.service';
import { StorageService } from './storage.service';
import { SyncWorkerService } from './sync-worker.service';

class ResolveDto {
  @IsIn(['keep_current', 'accept_incoming']) choice: 'keep_current' | 'accept_incoming';
  @IsString() @Length(3, 500) note: string;
}

const EVENT_STATUSES = ['pending', 'accepted', 'conflict', 'rejected', 'superseded', 'applied'];

/** Sync Center (spec SYN-052, UI-015/016): the numbers and actions behind the screen. */
@Controller('sync')
export class SyncCenterController {
  constructor(
    private readonly db: DbService,
    private readonly worker: SyncWorkerService,
    private readonly probes: ProbeService,
    private readonly storage: StorageService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Connection state for the indicator every user sees (UI-000); details below need sync:read. */
  @Get('status')
  async status(@Auth() a: AuthContext) {
    const db = await this.db.tx(a.tenantId, async (tx) => {
      const counts = await tx.query(
        `select sync_status, count(*)::int as n, min(created_at) as oldest
           from change_event where node_id = $1 group by sync_status`,
        [this.config.nodeId],
      );
      const conflicts = await tx.query(`select count(*)::int as n from sync_conflict where status = 'open'`);
      const state = await tx.query('select * from node_sync_state where tenant_id = $1', [a.tenantId]);
      const feed = await tx.query('select coalesce(max(last_seq), 0)::int as s from tenant_feed');
      return { counts: counts.rows, openConflicts: conflicts.rows[0].n, state: state.rows[0], feed: feed.rows[0].s };
    });
    const by = Object.fromEntries(db.counts.map((r) => [r.sync_status, r.n]));
    const pendingRow = db.counts.find((r) => r.sync_status === 'pending');
    const outbox = {
      pending: by.pending ?? 0,
      accepted: by.accepted ?? 0,
      conflict: by.conflict ?? 0,
      rejected: by.rejected ?? 0,
      superseded: by.superseded ?? 0,
      oldest_pending_at: pendingRow?.oldest ?? null,
    };

    if (this.config.deploymentMode === 'cloud') {
      return { mode: 'cloud', node_id: this.config.nodeId, feed_position: db.feed, open_conflicts: db.openConflicts };
    }
    const connection = !this.worker.identity
      ? 'not_registered'
      : this.worker.online
        ? outbox.pending
          ? 'syncing'
          : 'online'
        : this.worker.lastError
          ? 'sync_error'
          : 'offline';
    return {
      mode: 'node',
      node_id: this.config.nodeId,
      registered: !!this.worker.identity,
      connection,
      last_success_at: this.worker.lastSuccessAt ?? db.state?.last_success_at ?? null,
      last_error: this.worker.lastError?.message ?? db.state?.last_error ?? null,
      last_pull_at: db.state?.last_pull_at ?? null,
      pull_cursor: Number(db.state?.pull_cursor ?? 0),
      outbox,
      open_conflicts: db.openConflicts,
      storage: await this.storage.status(),
      audit_pushed_seq: Number(db.state?.audit_pushed_seq ?? 0),
    };
  }

  /** Node: run a sync cycle now (the "Sync now" button). */
  @Post('run')
  @OnlyIn('node')
  @RequirePermission('sync:read')
  @HttpCode(200)
  run() {
    return this.worker.syncUntilIdle();
  }

  @Get('events')
  @RequirePermission('sync:read')
  events(@Auth() a: AuthContext, @Query('status') status?: string, @Query('limit') limit?: string) {
    const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const filter = status && EVENT_STATUSES.includes(status) ? status : null;
    return this.db.tx(a.tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select event_id, node_id, node_seq::int as node_seq, cloud_seq::int as cloud_seq, aggregate, aggregate_id, type,
                base_version, new_version, local_time, server_received_at, sync_status, status_detail, flags, attempts,
                last_attempt_at, created_at
           from change_event where ($1::text is null or sync_status = $1) order by created_at desc, node_seq desc limit $2`,
        [filter, n],
      );
      return { items: rows };
    });
  }

  /** Node: send a rejected event again (e.g. after the cloud fixed a bug). */
  @Post('events/:id/retry')
  @OnlyIn('node')
  @RequirePermission('sync:resolve')
  @HttpCode(204)
  async retry(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    await this.db.tx(a.tenantId, async (tx) => {
      const { rowCount } = await tx.query(
        `update change_event set sync_status = 'pending', status_detail = null where event_id = $1 and sync_status = 'rejected'`,
        [id],
      );
      if (!rowCount) throw new ConflictException({ code: 'not_retryable', message: 'Only rejected events can be retried' });
    });
  }

  @Get('conflicts')
  @RequirePermission('sync:read')
  conflicts(@Auth() a: AuthContext, @Query('status') status?: string) {
    return this.db.tx(a.tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select c.id, c.event_id, c.node_id, c.aggregate, c.aggregate_id, c.kind, c.detail, c.status, c.resolution, c.note,
                c.resolved_by, c.resolved_at, c.created_at, e.type, e.local_time, e.payload as incoming
           from sync_conflict c join change_event e on e.event_id = c.event_id
          where ($1::text is null or c.status = $1) order by c.created_at desc limit 200`,
        [status === 'open' || status === 'resolved' ? status : null],
      );
      return { items: rows };
    });
  }

  @Post('conflicts/:id/resolve')
  @OnlyIn('cloud')
  @RequirePermission('sync:resolve')
  @RequireReauth()
  @HttpCode(200)
  async resolve(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ResolveDto) {
    const r = await this.probes.resolve(a.tenantId, a.userId, id, dto.choice, dto.note);
    if (!r) throw new NotFoundException();
    return r;
  }
}
