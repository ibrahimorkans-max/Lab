import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config/config';
import { newId } from '../common/ids';
import { Tx } from '../db/db.service';
import { canonicalJson } from './canonical-json';

export interface AuditInput {
  tenantId: string;
  action: string;
  recordType: string;
  recordId?: string | null;
  userId?: string | null;
  branchId?: string | null;
  deviceId?: string | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
}

/** prev_hash of the first event in a chain. */
export const GENESIS = Buffer.alloc(32);

/** Fields that never go into audit `before`/`after` snapshots. */
const REDACT = new Set(['password_hash', 'mfa_secret', 'refresh_hash', 'password']);

/**
 * Append-only, hash-chained audit trail (spec 5.3, AUD-001). Each event's hash is
 * sha256(prev_hash || canonical event), chained per (tenant, node). Writes happen
 * in the caller's transaction, so an action and its audit record commit together.
 */
@Injectable()
export class AuditService {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  async record(tx: Tx, e: AuditInput): Promise<void> {
    const nodeId = this.config.nodeId;
    // Serialize chain writers for this tenant+node until the transaction ends.
    await tx.query('select pg_advisory_xact_lock(hashtext($1))', [`audit:${e.tenantId}:${nodeId}`]);
    const last = await tx.query(
      'select seq, hash from audit_event where tenant_id = $1 and node_id = $2 order by seq desc limit 1',
      [e.tenantId, nodeId],
    );
    const seq = last.rows.length ? Number(last.rows[0].seq) + 1 : 1;
    const prevHash: Buffer = last.rows.length ? last.rows[0].hash : GENESIS;
    const event: ChainedEvent = {
      id: newId(),
      tenant_id: e.tenantId,
      node_id: nodeId,
      seq,
      branch_id: e.branchId ?? null,
      user_id: e.userId ?? null,
      device_id: e.deviceId ?? null,
      action: e.action,
      record_type: e.recordType,
      record_id: e.recordId ?? null,
      before: redact(e.before),
      after: redact(e.after),
      reason: e.reason ?? null,
      local_time: new Date().toISOString(),
    };
    const hash = chainHash(prevHash, event);
    await tx.query(
      `insert into audit_event (id, tenant_id, node_id, seq, branch_id, user_id, device_id, action, record_type,
         record_id, before, after, reason, local_time, server_time, prev_hash, hash)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [
        event.id, event.tenant_id, event.node_id, event.seq, event.branch_id, event.user_id, event.device_id,
        event.action, event.record_type, event.record_id, toJson(event.before), toJson(event.after), event.reason,
        event.local_time, this.config.deploymentMode === 'cloud' ? event.local_time : null, prevHash, hash,
      ],
    );
  }

  /** Recomputes the chain for one tenant+node. Returns the first broken seq, or null if intact. */
  async verifyChain(tx: Tx, tenantId: string, nodeId = this.config.nodeId): Promise<number | null> {
    const { rows } = await tx.query(
      `select id, tenant_id, node_id, seq, branch_id, user_id, device_id, action, record_type, record_id,
              before, after, reason, local_time, prev_hash, hash
         from audit_event where tenant_id = $1 and node_id = $2 order by seq`,
      [tenantId, nodeId],
    );
    let prev = GENESIS;
    let expectedSeq = 1;
    for (const r of rows) {
      const seq = Number(r.seq);
      const event: ChainedEvent = {
        id: r.id, tenant_id: r.tenant_id, node_id: r.node_id, seq, branch_id: r.branch_id, user_id: r.user_id,
        device_id: r.device_id, action: r.action, record_type: r.record_type, record_id: r.record_id,
        before: r.before, after: r.after, reason: r.reason, local_time: new Date(r.local_time).toISOString(),
      };
      if (seq !== expectedSeq || !prev.equals(r.prev_hash) || !chainHash(prev, event).equals(r.hash)) return seq;
      prev = r.hash;
      expectedSeq++;
    }
    return null;
  }
}

/** The fields an audit hash covers, in the form they are hashed. */
export interface ChainedEvent {
  id: string;
  tenant_id: string;
  node_id: string;
  seq: number;
  branch_id: string | null;
  user_id: string | null;
  device_id: string | null;
  action: string;
  record_type: string;
  record_id: string | null;
  before: unknown;
  after: unknown;
  reason: string | null;
  local_time: string;
}

export function chainHash(prev: Buffer, event: ChainedEvent): Buffer {
  return createHash('sha256').update(prev).update(canonicalJson(event)).digest();
}

function redact(v: unknown): unknown {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) return v;
  // Round-trip through JSON so the hashed value equals what jsonb gives back (dates become strings).
  const plain = JSON.parse(JSON.stringify(v)) as Record<string, unknown>;
  return Object.fromEntries(Object.entries(plain).filter(([k]) => !REDACT.has(k)));
}

const toJson = (v: unknown) => (v === null ? null : JSON.stringify(v));
