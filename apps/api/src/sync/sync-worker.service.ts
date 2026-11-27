import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config/config';
import { newId } from '../common/ids';
import { DbService, Tx } from '../db/db.service';
import { InvalidPayload } from './aggregates';
import { ChangeLogService } from './change-log.service';
import { CloudClient, FetchFn } from './cloud-client';
import { ChangeEnvelope, FeedEvent, signEnvelope } from './envelope';
import { NodeIdentity, privateKeyOf } from './node-identity';
import { AGGREGATES } from './registry';

export const APP_VERSION = '0.1.0';
const PUSH_BATCH = 500;
const ONLINE_WINDOW_MS = 15_000;
const MAX_BACKOFF_MS = 5 * 60_000;

export interface SyncRunSummary {
  pushed: number;
  accepted: number;
  duplicates: number;
  conflicts: number;
  rejected: number;
  pulled: number;
  error?: string;
}

/**
 * Branch Node sync worker (spec 11.4). Pushes the outbox in node_seq order and
 * applies the cloud feed. An event is marked done only after the cloud's answer
 * arrives, so a lost response simply means the event is sent again and comes back
 * as `duplicate`. The pull cursor moves in the same transaction as the events it
 * covers, so a crash never skips or double-applies a page.
 */
@Injectable()
export class SyncWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Sync');
  private client?: CloudClient;
  private timer?: NodeJS.Timeout;
  private running: Promise<SyncRunSummary> | null = null;
  private failures = 0;
  private nextAttemptAt = 0;
  lastSuccessAt: Date | null = null;
  lastError: { message: string; at: Date } | null = null;

  constructor(
    private readonly db: DbService,
    private readonly changes: ChangeLogService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    if (config.deploymentMode === 'node' && config.nodeIdentity) this.client = new CloudClient(config.nodeIdentity);
  }

  get identity(): NodeIdentity | undefined {
    return this.config.nodeIdentity;
  }

  /** Tests swap in a flaky network here. */
  useTransport(fetchFn: FetchFn) {
    if (this.identity) this.client = new CloudClient(this.identity, fetchFn);
  }

  onModuleInit() {
    if (this.client && this.config.syncIntervalMs > 0) {
      this.timer = setInterval(() => {
        if (Date.now() >= this.nextAttemptAt) void this.runOnce().catch(() => {});
      }, this.config.syncIntervalMs);
    }
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Last successful exchange with the cloud, surviving restarts. */
  async lastContactAt(): Promise<Date | null> {
    if (this.lastSuccessAt) return this.lastSuccessAt;
    const identity = this.identity;
    if (!identity) return null;
    const { rows } = await this.db.tx(identity.tenant_id, (tx) =>
      tx.query('select last_success_at from node_sync_state where tenant_id = $1', [identity.tenant_id]),
    );
    return rows[0]?.last_success_at ?? null;
  }

  /**
   * SYN-030/031: users may work on a node offline only while its copy of users and
   * permissions is recent. After `OFFLINE_CREDENTIAL_HOURS` without reaching the
   * cloud, logins and sessions are refused, so a revocation cannot be outrun forever.
   */
  async credentialsFresh(): Promise<boolean> {
    if (this.config.deploymentMode === 'cloud') return true;
    const at = await this.lastContactAt();
    return !!at && Date.now() - at.getTime() < this.config.offlineCredentialHours * 3_600_000;
  }

  get online(): boolean {
    return !!this.lastSuccessAt && Date.now() - this.lastSuccessAt.getTime() < ONLINE_WINDOW_MS &&
      (!this.lastError || this.lastError.at <= this.lastSuccessAt);
  }

  /** One push + pull cycle. Concurrent callers share the cycle in progress. */
  runOnce(): Promise<SyncRunSummary> {
    if (!this.running) {
      this.running = this.cycle().finally(() => (this.running = null));
    }
    return this.running;
  }

  /** Repeats cycles until nothing is left to push or pull, or the network fails. */
  async syncUntilIdle(maxCycles = 50): Promise<SyncRunSummary> {
    const total: SyncRunSummary = { pushed: 0, accepted: 0, duplicates: 0, conflicts: 0, rejected: 0, pulled: 0 };
    for (let i = 0; i < maxCycles; i++) {
      const s = await this.runOnce();
      for (const k of ['pushed', 'accepted', 'duplicates', 'conflicts', 'rejected', 'pulled'] as const) total[k] += s[k];
      if (s.error) return { ...total, error: s.error };
      if (s.pushed === 0 && s.pulled === 0) break;
    }
    return total;
  }

  private async cycle(): Promise<SyncRunSummary> {
    const summary: SyncRunSummary = { pushed: 0, accepted: 0, duplicates: 0, conflicts: 0, rejected: 0, pulled: 0 };
    if (!this.client || !this.identity) return { ...summary, error: 'node_not_registered' };
    try {
      await this.push(summary);
      await this.pull(summary);
      await this.pushAudit();
      this.failures = 0;
      this.nextAttemptAt = 0;
      this.lastSuccessAt = new Date();
      await this.recordState({ success: true });
    } catch (e) {
      this.failures++;
      // 2 s doubling to 5 min (spec 11.4).
      this.nextAttemptAt = Date.now() + Math.min(2000 * 2 ** (this.failures - 1), MAX_BACKOFF_MS);
      this.lastError = { message: (e as Error).message, at: new Date() };
      await this.recordState({ error: this.lastError.message }).catch(() => {});
      summary.error = this.lastError.message;
    }
    return summary;
  }

  private async push(summary: SyncRunSummary) {
    const identity = this.identity!;
    const batch = await this.db.tx(identity.tenant_id, async (tx) => {
      const { rows } = await tx.query(
        `update change_event set attempts = attempts + 1, last_attempt_at = now()
          where event_id in (select event_id from change_event where sync_status = 'pending' order by node_seq limit $1)
          returning event_id, tenant_id, node_id, node_seq::int as node_seq, aggregate, aggregate_id, type, base_version,
                    new_version, hlc, local_time, depends_on, payload, payload_schema`,
        [PUSH_BATCH],
      );
      return rows.sort((a, b) => a.node_seq - b.node_seq);
    });
    if (!batch.length) return;

    const key = privateKeyOf(identity);
    const envelopes: ChangeEnvelope[] = batch.map((r) => {
      const unsigned = { ...r, local_time: new Date(r.local_time).toISOString(), depends_on: r.depends_on ?? [] };
      return { ...unsigned, sig: signEnvelope(unsigned, key) };
    });

    const { results } = await this.client!.push(envelopes, APP_VERSION);
    summary.pushed += envelopes.length;

    await this.db.tx(identity.tenant_id, async (tx) => {
      for (const r of results) {
        if (r.status === 'deferred') continue;
        // A resend of an event the cloud already stored: it keeps the outcome it got the first time.
        const status = r.status === 'duplicate' ? (r.conflict_id ? 'conflict' : 'accepted') : r.status;
        await tx.query(
          `update change_event set sync_status = $2, status_detail = $3,
                  flags = case when $4::bool then array_append(flags, 'resent') else flags end
            where event_id = $1 and sync_status = 'pending'`,
          [r.event_id, status, r.error ?? r.conflict_id ?? null, r.status === 'duplicate'],
        );
        if (r.status === 'accepted') summary.accepted++;
        if (r.status === 'duplicate') summary.duplicates++;
        if (r.status === 'conflict') summary.conflicts++;
        if (r.status === 'rejected') summary.rejected++;
      }
    });
  }

  /**
   * AUD-001: sends this node's audit chain to the cloud in seq order, so history
   * that has left the node can no longer be rewritten unnoticed. The cloud refuses a
   * broken chain; that error stays visible in Sync Center until it is investigated.
   */
  private async pushAudit() {
    const identity = this.identity!;
    for (;;) {
      const batch = await this.db.tx(identity.tenant_id, async (tx) => {
        const state = await tx.query('select audit_pushed_seq::int as s from node_sync_state where tenant_id = $1', [identity.tenant_id]);
        if (!state.rows[0]) return null; // nothing synced yet
        const { rows } = await tx.query(
          `select id, seq::int as seq, branch_id, user_id, device_id, action, record_type, record_id, before, after, reason, local_time,
                  encode(prev_hash, 'hex') as prev_hash, encode(hash, 'hex') as hash
             from audit_event where node_id = $1 and seq > $2 order by seq limit $3`,
          [identity.node_id, state.rows[0].s, PUSH_BATCH],
        );
        return rows.map((r) => ({ ...r, local_time: new Date(r.local_time).toISOString() }));
      });
      if (!batch?.length) return;
      const { received_to_seq } = await this.client!.pushAudit(batch);
      await this.db.tx(identity.tenant_id, (tx) =>
        tx.query('update node_sync_state set audit_pushed_seq = greatest(audit_pushed_seq, $2) where tenant_id = $1', [identity.tenant_id, received_to_seq]),
      );
      if (batch.length < PUSH_BATCH) return;
    }
  }

  private async pull(summary: SyncRunSummary) {
    const identity = this.identity!;
    for (;;) {
      const cursor = await this.currentCursor();
      const page = await this.client!.pull(cursor);
      if (!page.events.length && page.next_cursor === cursor) return;
      const applied = await this.applyPage(page.events, cursor, page.next_cursor);
      summary.pulled += applied;
      if (!page.has_more || applied < page.events.length) return;
    }
  }

  /** Applies a feed page in one transaction and moves the cursor with it. Returns how many events were consumed. */
  async applyPage(events: FeedEvent[], cursor: number, nextCursor: number): Promise<number> {
    const identity = this.identity!;
    return this.db.tx(identity.tenant_id, async (tx) => {
      let position = cursor;
      let consumed = 0;
      for (const e of events) {
        this.changes.clock.observe(e.hlc);
        const seen = await tx.query('select 1 from change_event where event_id = $1', [e.event_id]);
        if (seen.rowCount) {
          position = e.cloud_seq;
          consumed++;
          continue;
        }
        const handler = AGGREGATES.get(e.aggregate);
        await tx.query('savepoint ev');
        let outcome;
        try {
          if (!handler) throw new InvalidPayload(`unknown aggregate ${e.aggregate}`);
          const localEdits = e.type.endsWith('.resolved')
            ? null
            : await tx.query(
                `select event_id, sync_status from change_event
                  where aggregate = $1 and aggregate_id = $2 and node_id = $3 and sync_status in ('pending', 'conflict')
                  order by node_seq`,
                [e.aggregate, e.aggregate_id, identity.node_id],
              );
          // Someone else changed a record this node also changed and has not settled with the cloud:
          // keep the local value and flag it. The cloud's resolution will settle both.
          outcome = localEdits?.rowCount
            ? { kind: 'conflict' as const, conflict: 'unsettled_local_changes', detail: { local_events: localEdits.rows, incoming: e.payload } }
            : await handler.apply(tx, e, { side: 'node' });
        } catch (err) {
          await tx.query('rollback to savepoint ev');
          this.log.error(`Cannot apply pulled event ${e.event_id}: ${(err as Error).message}`);
          break; // stop here; the cursor stays before this event and an operator is alerted via Sync Center
        }
        if (outcome.kind === 'deferred') {
          await tx.query('rollback to savepoint ev');
          break;
        }
        // Store after applying: the very first event creates the tenant row the event row refers to.
        const stored = outcome.kind === 'conflict' ? 'conflict' : outcome.kind === 'rejected' ? 'rejected' : 'applied';
        await this.storePulled(tx, e, stored, outcome.kind === 'rejected' ? outcome.reason : null);
        if (outcome.kind === 'conflict') {
          await tx.query(
            `insert into sync_conflict (id, tenant_id, event_id, node_id, aggregate, aggregate_id, kind, detail)
             values ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [newId(), e.tenant_id, e.event_id, e.node_id, e.aggregate, e.aggregate_id, `local_${outcome.conflict}`, JSON.stringify(outcome.detail)],
          );
        }
        if (e.type.endsWith('.resolved')) {
          // The cloud's decision replaces any local edits to this record that were still waiting to be sent.
          await tx.query(
            `update change_event set sync_status = 'superseded', status_detail = $3
              where aggregate = $1 and aggregate_id = $2 and sync_status in ('pending', 'conflict') and node_id = $4`,
            [e.aggregate, e.aggregate_id, `superseded by ${e.event_id}`, identity.node_id],
          );
          await tx.query(
            `update sync_conflict set status = 'resolved', resolution = 'cloud_resolution', resolved_at = now(), note = $3
              where aggregate = $1 and aggregate_id = $2 and status = 'open'`,
            [e.aggregate, e.aggregate_id, `settled by ${e.event_id}`],
          );
        }
        position = e.cloud_seq;
        consumed++;
      }
      if (consumed === events.length) position = Math.max(position, nextCursor);
      if (position !== cursor) {
        await tx.query(
          `insert into node_sync_state (tenant_id, pull_cursor, last_pull_at) values ($1, $2, now())
           on conflict (tenant_id) do update set pull_cursor = excluded.pull_cursor, last_pull_at = now()`,
          [identity.tenant_id, position],
        );
      }
      return consumed;
    });
  }

  private storePulled(tx: Tx, e: FeedEvent, status: string, detail: string | null) {
    return tx.query(
      `insert into change_event (event_id, tenant_id, node_id, node_seq, cloud_seq, aggregate, aggregate_id, type,
         base_version, new_version, hlc, local_time, depends_on, payload, payload_schema, sig, sync_status, status_detail)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [e.event_id, e.tenant_id, e.node_id, e.node_seq, e.cloud_seq, e.aggregate, e.aggregate_id, e.type, e.base_version,
        e.new_version, e.hlc, e.local_time, e.depends_on ?? [], JSON.stringify(e.payload), e.payload_schema,
        e.sig ? Buffer.from(e.sig, 'base64') : null, status, detail],
    );
  }

  private async currentCursor(): Promise<number> {
    const identity = this.identity!;
    return this.db.tx(identity.tenant_id, async (tx) => {
      const { rows } = await tx.query('select pull_cursor::int as c from node_sync_state where tenant_id = $1', [identity.tenant_id]);
      return rows[0]?.c ?? 0;
    });
  }

  private async recordState(s: { success?: boolean; error?: string }) {
    const identity = this.identity!;
    await this.db.tx(identity.tenant_id, async (tx) => {
      // Before the first pull the tenant row does not exist yet, so there is nowhere to record state.
      const t = await tx.query('select 1 from tenant where id = $1', [identity.tenant_id]);
      if (!t.rowCount) return;
      await tx.query(
        `insert into node_sync_state (tenant_id) values ($1) on conflict do nothing`,
        [identity.tenant_id],
      );
      if (s.success) {
        await tx.query('update node_sync_state set last_success_at = now(), last_push_at = now() where tenant_id = $1', [identity.tenant_id]);
      } else {
        await tx.query('update node_sync_state set last_error = $2, last_error_at = now() where tenant_id = $1', [identity.tenant_id, s.error]);
      }
    });
  }
}
