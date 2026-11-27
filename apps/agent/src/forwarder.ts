import { Spool, SpooledMessage } from './spool';

export interface NodeConnection {
  url: string;
  /** `<agent id>.<secret>` from the Branch Node's Instruments screen. */
  token: string;
}

export interface NodeAnswer {
  status: string;
  /** ASTM records to send back to the analyzer (host query answer, INS-008). */
  reply?: string[];
}

export type ReplySink = (analyzer: string, records: string[]) => Promise<void>;

/**
 * Delivers spooled messages to the Branch Node one by one, oldest first. A message
 * leaves the spool only after the node has stored it; on any failure the forwarder
 * waits (2 s doubling to 1 min) and tries the same message again. The node knows
 * each message id, so a message delivered twice (lost response) is stored once.
 */
export class Forwarder {
  private timer?: NodeJS.Timeout;
  private running = false;
  private failures = 0;
  lastError: string | null = null;
  delivered = 0;

  constructor(
    private readonly spool: Spool,
    private readonly node: NodeConnection,
    private readonly onReply: ReplySink,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  start(intervalMs = 1000) {
    const tick = async () => {
      await this.flush().catch(() => {});
      this.timer = setTimeout(tick, this.failures ? Math.min(2000 * 2 ** (this.failures - 1), 60_000) : intervalMs);
    };
    this.timer = setTimeout(tick, 0);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
  }

  /** Sends everything waiting. Resolves when the spool is empty or a delivery failed. */
  async flush(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const m of this.spool.list()) {
        const answer = await this.deliver(m);
        this.spool.remove(m);
        this.delivered++;
        if (answer.reply?.length) await this.onReply(m.analyzer, answer.reply).catch((e) => (this.lastError = `reply to ${m.analyzer} failed: ${(e as Error).message}`));
      }
      this.failures = 0;
    } catch (e) {
      this.failures++;
      this.lastError = (e as Error).message;
    } finally {
      this.running = false;
    }
  }

  private async deliver(m: SpooledMessage): Promise<NodeAnswer> {
    const res = await this.fetchFn(new URL('/api/v1/instruments/messages', this.node.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Agent ${this.node.token}` },
      body: JSON.stringify({ message_id: m.id, analyzer_code: m.analyzer, protocol: m.protocol, raw: m.raw, received_at: m.received_at }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`branch server answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as NodeAnswer;
  }
}
