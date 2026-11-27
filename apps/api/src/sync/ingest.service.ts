import { createHash, createPublicKey, randomBytes, timingSafeEqual } from 'node:crypto';
import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { isUuid, newId } from '../common/ids';
import { DbService, Tx } from '../db/db.service';
import { InvalidPayload } from './aggregates';
import { ChangeLogService } from './change-log.service';
import { ChangeEnvelope, FeedEvent, PushResult, verifyEnvelope } from './envelope';
import { ReferenceService } from './reference';
import { AGGREGATES } from './registry';

export const MAX_PUSH_EVENTS = 500;
export const MAX_PULL_EVENTS = 1000;
export const CLOCK_SKEW_LIMIT_MS = 5 * 60_000;
export const MIN_NODE_VERSION = '0.1.0';

export interface AuthedNode {
  id: string;
  tenantId: string;
  branchId: string;
  publicKey: Buffer;
}

/** Cloud side of the sync protocol (spec 11.4): node auth, registration, push and pull. */
@Injectable()
export class IngestService {
  constructor(
    private readonly db: DbService,
    private readonly changes: ChangeLogService,
    private readonly audit: AuditService,
    private readonly reference: ReferenceService,
  ) {}

  /** `Authorization: Node <tenant_id>.<node_id>.<secret>` */
  async authenticate(header: string | undefined): Promise<AuthedNode> {
    const m = /^Node ([^.]+)\.([^.]+)\.([A-Za-z0-9_-]{43})$/.exec(header ?? '');
    if (!m || !isUuid(m[1]) || !isUuid(m[2])) throw nodeUnauthorized();
    const [, tenantId, nodeId, secret] = m;
    const row = await this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(`select branch_id, secret_hash, public_key from node where id = $1 and status = 'active'`, [nodeId]);
      return rows[0];
    });
    if (!row || !timingSafeEqual(sha256(secret), row.secret_hash)) throw nodeUnauthorized();
    return { id: nodeId, tenantId, branchId: row.branch_id, publicKey: row.public_key };
  }

  /** Exchanges a one-time enrolment token and the node's public key for a node credential. */
  async register(enrollmentToken: string, publicKeyB64: string, appVersion: string | undefined) {
    const [tenantId, nodeId, token, ...rest] = enrollmentToken.split('.');
    if (rest.length || !isUuid(tenantId) || !isUuid(nodeId) || !token) throw enrollmentInvalid();
    const publicKey = Buffer.from(publicKeyB64, 'base64');
    try {
      if (createPublicKey({ key: publicKey, format: 'der', type: 'spki' }).asymmetricKeyType !== 'ed25519') throw new Error();
    } catch {
      throw new BadRequestException({ code: 'invalid_public_key', message: 'public_key must be a base64 Ed25519 SPKI key' });
    }
    const secret = randomBytes(32).toString('base64url');
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select branch_id, enrollment_hash from node
          where id = $1 and status = 'pending' and enrollment_expires_at > now() for update`,
        [nodeId],
      );
      if (!rows[0] || !timingSafeEqual(sha256(token), rows[0].enrollment_hash)) throw enrollmentInvalid();
      await tx.query(
        `update node set status = 'active', public_key = $2, secret_hash = $3, app_version = $4, registered_at = now(),
                enrollment_hash = null, enrollment_expires_at = null where id = $1`,
        [nodeId, publicKey, sha256(secret), appVersion ?? null],
      );
      await this.audit.record(tx, { tenantId, branchId: rows[0].branch_id, action: 'node.registered', recordType: 'node', recordId: nodeId });
      await this.reference.publishSnapshot(tx, tenantId);
      return { node_id: nodeId, tenant_id: tenantId, branch_id: rows[0].branch_id, secret };
    });
  }

  /**
   * Handles each event in its own transaction, in the order sent. An event is
   * stored once, keyed by event_id; a resend returns `duplicate` (spec 11.4).
   * Processing stops at the first `deferred` event so dependent events keep order.
   */
  async push(node: AuthedNode, events: ChangeEnvelope[], sentAt: string | undefined): Promise<{ results: PushResult[]; server_time: string }> {
    if (!Array.isArray(events) || events.length > MAX_PUSH_EVENTS) {
      throw new BadRequestException({ code: 'batch_too_large', message: `Send between 0 and ${MAX_PUSH_EVENTS} events` });
    }
    const skewMs = sentAt && Number.isFinite(Date.parse(sentAt)) ? Date.now() - Date.parse(sentAt) : null;
    const skewed = skewMs !== null && Math.abs(skewMs) > CLOCK_SKEW_LIMIT_MS;
    await this.db.tx(node.tenantId, (tx) =>
      tx.query('update node set last_push_at = now(), last_clock_skew_ms = $2 where id = $1', [node.id, skewMs]),
    );

    const results: PushResult[] = [];
    let deferred = false;
    for (const e of events) {
      if (deferred) {
        results.push({ event_id: e?.event_id, status: 'deferred', error: 'An earlier event in this batch was deferred' });
        continue;
      }
      const r = await this.ingestOne(node, e, skewed ? ['clock_skew'] : []);
      if (r.status === 'deferred') deferred = true;
      results.push(r);
    }
    return { results, server_time: new Date().toISOString() };
  }

  private async ingestOne(node: AuthedNode, e: ChangeEnvelope, flags: string[]): Promise<PushResult> {
    const reject = (error: string): PushResult => ({ event_id: e?.event_id, status: 'rejected', error });
    const shapeError = envelopeShapeError(e);
    if (shapeError) return reject(shapeError);
    // Never accept anything for another tenant or in another node's name (spec 4.4 #15).
    if (e.tenant_id !== node.tenantId) return reject('tenant_mismatch');
    if (e.node_id !== node.id) return reject('node_mismatch');
    const handler = AGGREGATES.get(e.aggregate);
    if (!handler || !handler.nodeWritable) return reject(`aggregate ${e.aggregate} cannot be written by a node`);
    if (!verifyEnvelope(e, node.publicKey)) return reject('bad_signature');

    try {
      return await this.db.tx(node.tenantId, async (tx) => {
        // Serializes concurrent resends of the same event, so the second sees the first.
        await tx.query('select pg_advisory_xact_lock(hashtext($1))', [e.event_id]);
        const existing = await tx.query(
          `select ce.event_id, ce.node_id, ce.node_seq, ce.sync_status, c.id as conflict_id
             from change_event ce left join sync_conflict c on c.event_id = ce.event_id
            where ce.event_id = $1 or (ce.node_id = $2 and ce.node_seq = $3)`,
          [e.event_id, e.node_id, e.node_seq],
        );
        const same = existing.rows.find((r) => r.event_id === e.event_id);
        if (same) return { event_id: e.event_id, status: 'duplicate', conflict_id: same.conflict_id ?? undefined };
        if (existing.rows.length) return reject('node_seq_reused');

        if (e.depends_on.length) {
          const deps = await tx.query(`select count(*)::int as n from change_event where event_id = any($1) and sync_status = 'accepted'`, [e.depends_on]);
          if (deps.rows[0].n !== new Set(e.depends_on).size) {
            return { event_id: e.event_id, status: 'deferred', error: 'Waiting for events it depends on' } as PushResult;
          }
        }

        await tx.query('savepoint apply');
        let outcome;
        try {
          outcome = await handler.apply(tx, e, { side: 'cloud', sourceBranchId: node.branchId });
        } catch (err) {
          if (!(err instanceof InvalidPayload)) throw err;
          await tx.query('rollback to savepoint apply');
          return reject(`invalid_payload: ${err.message}`);
        }

        if (outcome.kind === 'deferred') {
          await tx.query('rollback to savepoint apply');
          return { event_id: e.event_id, status: 'deferred', error: outcome.reason } as PushResult;
        }
        if (outcome.kind === 'rejected') {
          await tx.query('rollback to savepoint apply');
          return reject(outcome.reason);
        }
        if (outcome.kind === 'applied') {
          const seq = await this.changes.nextFeedPosition(tx, node.tenantId);
          await this.storeEvent(tx, e, 'accepted', seq, outcome.review ? [...flags, 'review'] : flags);
          if (outcome.review) {
            await tx.query(
              `insert into sync_conflict (id, tenant_id, event_id, node_id, aggregate, aggregate_id, kind, detail)
               values ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [newId(), node.tenantId, e.event_id, node.id, e.aggregate, e.aggregate_id, outcome.review.kind, JSON.stringify(outcome.review.detail)],
            );
          }
          return { event_id: e.event_id, status: 'accepted' } as PushResult;
        }
        await tx.query('rollback to savepoint apply');
        await this.storeEvent(tx, e, 'conflict', null, flags);
        const conflictId = newId();
        await tx.query(
          `insert into sync_conflict (id, tenant_id, event_id, node_id, aggregate, aggregate_id, kind, detail)
           values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [conflictId, node.tenantId, e.event_id, node.id, e.aggregate, e.aggregate_id, outcome.conflict, JSON.stringify(outcome.detail)],
        );
        return { event_id: e.event_id, status: 'conflict', conflict_id: conflictId } as PushResult;
      });
    } catch (err) {
      // Lost race on a unique key: the other transaction stored it first.
      if ((err as { code?: string }).code === '23505') return { event_id: e.event_id, status: 'duplicate' };
      throw err;
    }
  }

  private storeEvent(tx: Tx, e: ChangeEnvelope, status: string, cloudSeq: number | null, flags: string[]) {
    return tx.query(
      `insert into change_event (event_id, tenant_id, node_id, node_seq, cloud_seq, aggregate, aggregate_id, type,
         base_version, new_version, hlc, local_time, server_received_at, depends_on, payload, payload_schema, sig,
         sync_status, flags)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now(), $13,$14,$15,$16,$17,$18)`,
      [e.event_id, e.tenant_id, e.node_id, e.node_seq, cloudSeq, e.aggregate, e.aggregate_id, e.type, e.base_version,
        e.new_version, e.hlc, e.local_time, e.depends_on, JSON.stringify(e.payload), e.payload_schema,
        Buffer.from(e.sig, 'base64'), status, flags],
    );
  }

  /** Feed for one node: accepted events of its tenant after `cursor`, excluding its own. */
  async pull(node: AuthedNode, cursor: number, limit: number) {
    const n = Math.min(Math.max(limit || MAX_PULL_EVENTS, 1), MAX_PULL_EVENTS);
    return this.db.tx(node.tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select event_id, tenant_id, node_id, node_seq::int as node_seq, cloud_seq::int as cloud_seq, aggregate,
                aggregate_id, type, base_version, new_version, hlc, local_time, depends_on, payload, payload_schema,
                coalesce(encode(sig, 'base64'), '') as sig
           from change_event
          where cloud_seq > $1 and sync_status = 'accepted' and node_id <> $2
          order by cloud_seq limit $3`,
        [cursor, node.id, n + 1],
      );
      const page = rows.slice(0, n);
      const feedEnd = await tx.query('select coalesce(max(last_seq), 0)::int as s from tenant_feed');
      // Own events are skipped, so the next cursor may jump past them.
      const nextCursor = page.length ? page[page.length - 1].cloud_seq : Math.max(cursor, feedEnd.rows[0].s);
      await tx.query('update node set last_pull_at = now(), last_pull_cursor = $2 where id = $1', [node.id, cursor]);
      return {
        events: page.map((r) => ({ ...r, local_time: new Date(r.local_time).toISOString() })) as FeedEvent[],
        next_cursor: nextCursor,
        has_more: rows.length > n,
      };
    });
  }
}

function envelopeShapeError(e: ChangeEnvelope): string | null {
  if (!e || typeof e !== 'object') return 'event must be an object';
  for (const k of ['event_id', 'tenant_id', 'node_id', 'aggregate_id'] as const) if (!isUuid(e[k])) return `${k} must be a uuid`;
  if (!Number.isSafeInteger(e.node_seq) || e.node_seq < 1) return 'node_seq must be a positive integer';
  for (const k of ['aggregate', 'type', 'hlc', 'payload_schema', 'sig'] as const) {
    if (typeof e[k] !== 'string' || !e[k]) return `${k} is required`;
  }
  if (!Number.isFinite(Date.parse(e.local_time))) return 'local_time must be an ISO timestamp';
  if (!e.payload || typeof e.payload !== 'object' || Array.isArray(e.payload)) return 'payload must be an object';
  if (!Array.isArray(e.depends_on) || !e.depends_on.every(isUuid)) return 'depends_on must be a uuid array';
  return null;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest();
const nodeUnauthorized = () => new UnauthorizedException({ code: 'node_unauthenticated', message: 'Unknown, revoked or invalid node credential' });
const enrollmentInvalid = () =>
  new UnauthorizedException({ code: 'enrollment_invalid', message: 'Enrollment token is invalid, used or expired' });
