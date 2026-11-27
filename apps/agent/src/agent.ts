import { Forwarder, NodeConnection } from './forwarder';
import { AnalyzerConfig, AnalyzerLink } from './link';
import { PrinterConfig, PrintWorker } from './printing';
import { Spool } from './spool';

export interface AgentConfig {
  node: NodeConnection;
  spool_dir: string;
  analyzers: AnalyzerConfig[];
  printers?: PrinterConfig[];
}

/** Runs every analyzer link, the forwarder and the print worker. */
export class Agent {
  readonly spool: Spool;
  readonly forwarder: Forwarder;
  readonly links: AnalyzerLink[];
  readonly printer: PrintWorker | null;

  constructor(
    readonly config: AgentConfig,
    fetchFn: typeof fetch = fetch,
  ) {
    this.spool = new Spool(config.spool_dir);
    this.forwarder = new Forwarder(this.spool, config.node, (code, records) => this.link(code).sendRecords(records), fetchFn);
    this.links = config.analyzers.map((a) => new AnalyzerLink(a, this.spool, () => void this.forwarder.flush()));
    this.printer = config.printers?.length ? new PrintWorker(config.node, config.printers, fetchFn) : null;
  }

  async start(opts: { forwardIntervalMs?: number; printIntervalMs?: number } = {}) {
    // Sessions cut off by a crash were acknowledged record by record: recover them first.
    this.spool.recoverPartials();
    for (const l of this.links) await l.start();
    this.forwarder.start(opts.forwardIntervalMs ?? 1000);
    this.printer?.start(opts.printIntervalMs ?? 2000);
  }

  async stop() {
    this.forwarder.stop();
    this.printer?.stop();
    for (const l of this.links) await l.stop();
  }

  status() {
    return {
      analyzers: this.links.map((l) => l.status),
      queued: this.spool.list().length,
      delivered: this.forwarder.delivered,
      last_error: this.forwarder.lastError,
      printed: this.printer?.printed ?? 0,
    };
  }

  private link(code: string): AnalyzerLink {
    const l = this.links.find((x) => x.config.code === code);
    if (!l) throw new Error(`no analyzer ${code} on this agent`);
    return l;
  }
}
