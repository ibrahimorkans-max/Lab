import Dexie, { Table } from 'dexie';

/**
 * SYN-040..042: what a workstation keeps for itself. A cache of the lists it
 * needs to keep working, and, when the branch server cannot be reached
 * (Degraded mode), an outbox of registrations, collections and result entries
 * that are sent, in order, as soon as the server answers again.
 */

export interface CachedResponse {
  key: string;
  value: unknown;
  at: string;
}

export type OutboxKind = 'patient' | 'collect' | 'results';

export interface OutboxItem {
  id: string;
  seq: number;
  kind: OutboxKind;
  method: string;
  path: string;
  body: unknown;
  /** Shown to people: "Registration of Ayesha Khan". */
  label: string;
  /** The record it concerns (patient id, specimen id, order item id), to badge it on screen. */
  ref: string;
  user: string;
  created_at: string;
  state: 'pending' | 'failed';
  error?: string;
  code?: string;
}

class WorkstationDb extends Dexie {
  cache!: Table<CachedResponse, string>;
  outbox!: Table<OutboxItem, string>;
  constructor() {
    super('lims-workstation');
    this.version(1).stores({ cache: 'key', outbox: 'id, seq, state, ref' });
  }
}

let db: WorkstationDb | null = null;
const wdb = () => (db ??= new WorkstationDb());

// ------------------------------------------------------------------ state shared with the screens

type Listener = () => void;
const listeners = new Set<Listener>();
let degraded = false;
export const workstation = {
  get degraded() {
    return degraded;
  },
  subscribe(l: Listener) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};
const notify = () => listeners.forEach((l) => l());

export function setDegraded(on: boolean) {
  if (on !== degraded) {
    degraded = on;
    notify();
  }
}

// ------------------------------------------------------------------ cache

/** Lists a workstation needs while the server is down. Nothing else is kept. */
const CACHEABLE = [/^\/auth\/me$/, /^\/catalog$/, /^\/worklist(\?.*)?$/, /^\/orders\/[0-9a-f-]{36}$/, /^\/specimens\/to-collect$/];
export const isCacheable = (path: string) => CACHEABLE.some((r) => r.test(path));

export async function cachePut(path: string, value: unknown) {
  try {
    await wdb().cache.put({ key: path, value, at: new Date().toISOString() });
  } catch {
    /* storage unavailable: the app still works online */
  }
}

export async function cacheGet<T>(path: string): Promise<{ value: T; at: string } | null> {
  try {
    const r = await wdb().cache.get(path);
    return r ? { value: r.value as T, at: r.at } : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ storage (SYN-042)

export interface StorageStatus { pct: number; persisted: boolean }

export async function storageStatus(): Promise<StorageStatus> {
  try {
    const persisted = (await navigator.storage?.persisted?.()) ?? false;
    const e = await navigator.storage?.estimate?.();
    return { pct: e?.quota ? Math.round(((e.usage ?? 0) / e.quota) * 100) : 0, persisted };
  } catch {
    return { pct: 0, persisted: false };
  }
}

/** Asks the browser not to clear this site's data under storage pressure. */
export async function askPersistence(): Promise<boolean> {
  try {
    return (await navigator.storage?.persist?.()) ?? false;
  } catch {
    return false;
  }
}

export class StorageFullError extends Error {}

// ------------------------------------------------------------------ outbox

/** A time-ordered id, so records created offline sort like the server's own. */
export function uuidv7(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  const t = Date.now();
  for (let i = 0; i < 6; i++) b[i] = Math.floor(t / 2 ** (8 * (5 - i))) & 0xff;
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export async function enqueue(item: Omit<OutboxItem, 'id' | 'seq' | 'state' | 'created_at'>): Promise<OutboxItem> {
  // SYN-042: at 95% of the quota new captures are refused, so nothing already captured is lost.
  if ((await storageStatus()).pct >= 95) throw new StorageFullError('This computer is out of storage. Nothing new can be saved until the server is reachable.');
  const last = await wdb().outbox.orderBy('seq').last();
  const row: OutboxItem = { ...item, id: uuidv7(), seq: (last?.seq ?? 0) + 1, state: 'pending', created_at: new Date().toISOString() };
  await wdb().outbox.add(row);
  notify();
  return row;
}

export async function outbox(): Promise<OutboxItem[]> {
  try {
    return await wdb().outbox.orderBy('seq').toArray();
  } catch {
    return [];
  }
}

export async function pendingRefs(): Promise<Set<string>> {
  return new Set((await outbox()).map((o) => o.ref));
}

export async function discard(id: string) {
  await wdb().outbox.delete(id);
  notify();
}

/** Puts a failed item back in the queue, optionally with a changed body (e.g. "not a duplicate"). */
export async function retry(id: string, body?: unknown) {
  await wdb().outbox.update(id, { state: 'pending', error: undefined, code: undefined, ...(body !== undefined ? { body } : {}) });
  notify();
}

let replaying = false;

/**
 * Sends the queue in the order it was captured. A refusal (4xx) parks that item
 * for a person and goes on; no connection stops the run. Items of a user other
 * than the one signed in wait for that user.
 */
export async function replay(send: (method: string, path: string, body: unknown) => Promise<Response>, userId: string): Promise<{ sent: number; failed: number }> {
  if (replaying) return { sent: 0, failed: 0 };
  replaying = true;
  let sent = 0;
  let failed = 0;
  try {
    for (const item of await outbox()) {
      if (item.state !== 'pending' || item.user !== userId) continue;
      let res: Response;
      try {
        res = await send(item.method, item.path, item.body);
      } catch {
        setDegraded(true);
        break;
      }
      setDegraded(false);
      if (res.ok) {
        await wdb().outbox.delete(item.id);
        sent++;
        continue;
      }
      if (res.status === 401) break; // signed out: wait for the next sign-in
      const p = (await res.json().catch(() => ({}))) as { detail?: string; message?: string; code?: string; errors?: string[] };
      await wdb().outbox.update(item.id, { state: 'failed', error: p.errors?.join('. ') ?? p.detail ?? p.message ?? `Refused (${res.status})`, code: p.code });
      failed++;
    }
  } finally {
    replaying = false;
    notify();
  }
  return { sent, failed };
}
