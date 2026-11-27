import { createPublicKey, KeyObject, sign, verify } from 'node:crypto';
import { canonicalJson } from '../audit/canonical-json';

/** The change event as it travels between node and cloud (spec 11.3). */
export interface ChangeEnvelope {
  event_id: string;
  tenant_id: string;
  node_id: string;
  node_seq: number;
  aggregate: string;
  aggregate_id: string;
  type: string;
  base_version: number | null;
  new_version: number | null;
  hlc: string;
  local_time: string;
  depends_on: string[];
  payload: Record<string, unknown>;
  payload_schema: string;
  /** Base64 Ed25519 signature over `signingBytes(envelope)`. */
  sig: string;
}

/** A pulled event also carries its feed position. */
export interface FeedEvent extends ChangeEnvelope {
  cloud_seq: number;
}

export type PushStatus = 'accepted' | 'duplicate' | 'conflict' | 'rejected' | 'deferred';

export interface PushResult {
  event_id: string;
  status: PushStatus;
  conflict_id?: string;
  error?: string;
}

/** The exact bytes that are signed: every field except `sig`, keys sorted. */
export function signingBytes(e: Omit<ChangeEnvelope, 'sig'>): Buffer {
  return Buffer.from(
    canonicalJson({
      event_id: e.event_id,
      tenant_id: e.tenant_id,
      node_id: e.node_id,
      node_seq: Number(e.node_seq),
      aggregate: e.aggregate,
      aggregate_id: e.aggregate_id,
      type: e.type,
      base_version: e.base_version ?? null,
      new_version: e.new_version ?? null,
      hlc: e.hlc,
      local_time: e.local_time,
      depends_on: e.depends_on ?? [],
      payload: e.payload,
      payload_schema: e.payload_schema,
    }),
  );
}

export const signEnvelope = (e: Omit<ChangeEnvelope, 'sig'>, key: KeyObject) =>
  sign(null, signingBytes(e), key).toString('base64');

export function verifyEnvelope(e: ChangeEnvelope, publicKeyDer: Buffer): boolean {
  try {
    const key = createPublicKey({ key: publicKeyDer, format: 'der', type: 'spki' });
    return verify(null, signingBytes(e), key, Buffer.from(e.sig ?? '', 'base64'));
  } catch {
    return false;
  }
}

/**
 * Hybrid logical clock (SYN-032): wall time in ms, a counter for events in the
 * same ms or when the wall clock steps back, and the node id. Strictly increasing
 * per process even if the system clock is changed.
 */
export class HybridClock {
  private lastMs = 0;
  private counter = 0;

  constructor(private readonly nodeId: string) {}

  now(wallMs = Date.now()): string {
    if (wallMs > this.lastMs) {
      this.lastMs = wallMs;
      this.counter = 0;
    } else {
      this.counter++;
    }
    return `${new Date(this.lastMs).toISOString()}/${String(this.counter).padStart(4, '0')}/${this.nodeId.slice(-12)}`;
  }

  /** Fold in a timestamp seen from another clock so later local events sort after it. */
  observe(hlc: string) {
    const ms = Date.parse(hlc.split('/')[0]);
    if (Number.isFinite(ms) && ms > this.lastMs) {
      this.lastMs = ms;
      this.counter = 0;
    }
  }
}
