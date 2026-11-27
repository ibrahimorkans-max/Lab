import { ChangeEnvelope, FeedEvent, PushResult } from './envelope';
import { NodeIdentity } from './node-identity';

export type FetchFn = typeof fetch;

export class SyncTransportError extends Error {}

/** HTTP client a Branch Node uses to talk to the cloud's `/sync/v1` endpoints. */
export class CloudClient {
  constructor(
    private readonly identity: NodeIdentity,
    private readonly fetchFn: FetchFn = fetch,
    private readonly timeoutMs = 15_000,
  ) {}

  push(events: ChangeEnvelope[], appVersion: string): Promise<{ results: PushResult[]; server_time: string }> {
    return this.call('POST', '/sync/v1/push', { node_id: this.identity.node_id, sent_at: new Date().toISOString(), app_version: appVersion, events });
  }

  pushAudit(events: unknown[]): Promise<{ received_to_seq: number }> {
    return this.call('POST', '/sync/v1/audit', { events });
  }

  pull(cursor: number, limit = 1000): Promise<{ events: FeedEvent[]; next_cursor: number; has_more: boolean }> {
    return this.call('GET', `/sync/v1/pull?cursor=${cursor}&limit=${limit}`);
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchFn(new URL(path, this.identity.cloud_url), {
        method,
        headers: {
          authorization: `Node ${this.identity.tenant_id}.${this.identity.node_id}.${this.identity.secret}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new SyncTransportError(`cloud unreachable: ${(e as Error).message}`);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new SyncTransportError(`cloud answered ${res.status}: ${text.slice(0, 300)}`);
    }
    return (await res.json()) as T;
  }
}

/** One-time registration, run by the installer or `npm run node:register`. */
export async function registerWithCloud(
  cloudUrl: string,
  enrollmentToken: string,
  publicKeyDer: Buffer,
  appVersion: string,
  fetchFn: FetchFn = fetch,
): Promise<{ node_id: string; tenant_id: string; branch_id: string; secret: string }> {
  const res = await fetchFn(new URL('/sync/v1/register', cloudUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enrollment_token: enrollmentToken, public_key: publicKeyDer.toString('base64'), app_version: appVersion }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, string>;
  if (!res.ok) throw new Error(`Registration failed (${res.status}): ${body.detail ?? body.code ?? 'unknown error'}`);
  return body as { node_id: string; tenant_id: string; branch_id: string; secret: string };
}
