import { writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { NodeConnection } from './forwarder';

export type PrinterConfig =
  | { id: string; name: string; kind: 'label' | 'receipt'; type: 'tcp'; host: string; port?: number }
  | { id: string; name: string; kind: 'label' | 'receipt'; type: 'device'; path: string };

interface Job {
  id: string;
  printer_id: string;
  data: string;
  encoding: 'utf8' | 'base64';
}

/**
 * SPC-003: label and receipt printers attached to this agent. The agent pulls
 * jobs from the Branch Node (no inbound connection to the agent is ever needed),
 * sends the bytes (ZPL for labels) and reports each job done or failed.
 */
export class PrintWorker {
  private timer?: NodeJS.Timeout;
  printed = 0;
  lastError: string | null = null;

  constructor(
    private readonly node: NodeConnection,
    private readonly printers: PrinterConfig[],
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  start(intervalMs = 2000) {
    const tick = async () => {
      await this.pollOnce().catch((e) => (this.lastError = (e as Error).message));
      this.timer = setTimeout(tick, intervalMs);
    };
    this.timer = setTimeout(tick, 0);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
  }

  async pollOnce(): Promise<number> {
    const res = await this.fetchFn(new URL('/api/v1/instruments/print-jobs/claim', this.node.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Agent ${this.node.token}` },
      body: JSON.stringify({ printers: this.printers.map(({ id, name, kind }) => ({ id, name, kind })) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`branch server answered ${res.status}`);
    const { jobs } = (await res.json()) as { jobs: Job[] };
    for (const job of jobs) {
      let error: string | null = null;
      try {
        const printer = this.printers.find((p) => p.id === job.printer_id);
        if (!printer) throw new Error(`printer ${job.printer_id} is not attached to this agent`);
        await send(printer, Buffer.from(job.data, job.encoding));
        this.printed++;
      } catch (e) {
        error = (e as Error).message;
        this.lastError = error;
      }
      await this.fetchFn(new URL(`/api/v1/instruments/print-jobs/${job.id}/done`, this.node.url), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Agent ${this.node.token}` },
        body: JSON.stringify({ error }),
      }).catch(() => {});
    }
    return jobs.length;
  }
}

function send(p: PrinterConfig, data: Buffer): Promise<void> {
  if (p.type === 'device') {
    // A USB or shared printer exposed as a device or share path (e.g. \\.\USB001, /dev/usb/lp0).
    writeFileSync(p.path, data);
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const s = createConnection({ host: p.host, port: p.port ?? 9100 }, () => s.end(data));
    s.setTimeout(10_000, () => s.destroy(new Error('printer did not respond')));
    s.once('error', reject);
    s.once('close', (hadError) => (hadError ? undefined : resolve()));
  });
}
