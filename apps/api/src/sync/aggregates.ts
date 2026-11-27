import { Tx } from '../db/db.service';
import { ChangeEnvelope } from './envelope';

/** What applying one event did. Conflicts are stored for review, never auto-merged. */
export type ApplyOutcome =
  /** `review`: accepted, but a person must look at it (opens an open conflict case in the cloud). */
  | { kind: 'applied'; review?: { kind: string; detail: Record<string, unknown> } }
  | { kind: 'conflict'; conflict: string; detail: Record<string, unknown> }
  /** A record this event needs has not arrived yet; try again later. */
  | { kind: 'deferred'; reason: string }
  | { kind: 'rejected'; reason: string };

export interface ApplyContext {
  /** Where the event is being applied. */
  side: 'cloud' | 'node';
  /** Cloud ingest: the branch of the pushing node. Node-owned records may only change there. */
  sourceBranchId?: string;
}

export interface AggregateHandler {
  aggregate: string;
  /** May a Branch Node push this aggregate? Reference data only flows cloud → node. */
  nodeWritable: boolean;
  apply(tx: Tx, e: ChangeEnvelope, ctx: ApplyContext): Promise<ApplyOutcome>;
}

export class InvalidPayload extends Error {}

export const str = (v: unknown, field: string, max = 200): string => {
  if (typeof v !== 'string' || v.length === 0 || v.length > max) throw new InvalidPayload(`${field} must be a string of 1-${max} chars`);
  return v;
};

export const int = (v: unknown, field: string): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw new InvalidPayload(`${field} must be an integer`);
  return v;
};
