import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import { createConnection, createServer, Server, Socket } from 'node:net';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { AstmReceiver, AstmSender } from './astm';
import { ackFor, MllpReceiver, wrap } from './mllp';
import { Spool } from './spool';

export type Transport =
  | { type: 'tcp-server'; port: number; host?: string }
  | { type: 'tcp-client'; host: string; port: number }
  | { type: 'serial'; path: string; baudRate: number; dataBits?: 7 | 8; parity?: 'none' | 'even' | 'odd'; stopBits?: 1 | 2 }
  | { type: 'folder'; path: string };

export interface AnalyzerConfig {
  /** The analyzer's code on the Branch Node (Instruments screen). */
  code: string;
  protocol: 'astm' | 'hl7';
  transport: Transport;
}

export interface LinkStatus {
  code: string;
  connected: boolean;
  last_message_at: string | null;
  messages: number;
  errors: number;
  last_error: string | null;
}

/**
 * One analyzer: its transport, its protocol, and the spool. Incoming messages are
 * spooled before they are acknowledged; replies from the Branch Node (ASTM host
 * query answers) go back over the same connection.
 */
export class AnalyzerLink {
  private stream: Duplex | null = null;
  private server: Server | null = null;
  private poll?: NodeJS.Timeout;
  private reconnect?: NodeJS.Timeout;
  private stopped = false;
  private sender: AstmSender | null = null;
  private receiver: AstmReceiver | null = null;
  readonly status: LinkStatus;

  constructor(
    readonly config: AnalyzerConfig,
    private readonly spool: Spool,
    private readonly onMessage: () => void,
  ) {
    this.status = { code: config.code, connected: false, last_message_at: null, messages: 0, errors: 0, last_error: null };
  }

  async start(): Promise<void> {
    const t = this.config.transport;
    if (t.type === 'tcp-server') {
      this.server = createServer((socket) => {
        this.stream?.destroy(); // one analyzer per port: the newest connection wins
        this.attach(socket);
      });
      await new Promise<void>((resolve, reject) => this.server!.once('error', reject).listen(t.port, t.host ?? '0.0.0.0', () => resolve()));
    } else if (t.type === 'tcp-client') {
      this.connectClient(t.host, t.port);
    } else if (t.type === 'serial') {
      const { SerialPort } = await import('serialport');
      const port = new SerialPort({ path: t.path, baudRate: t.baudRate, dataBits: t.dataBits ?? 8, parity: t.parity ?? 'none', stopBits: t.stopBits ?? 1 });
      this.attach(port as unknown as Duplex);
    } else {
      mkdirSync(join(t.path, 'processed'), { recursive: true });
      this.status.connected = true;
      this.poll = setInterval(() => this.scanFolder(t.path), 2000);
      this.scanFolder(t.path);
    }
  }

  async stop() {
    this.stopped = true;
    if (this.poll) clearInterval(this.poll);
    if (this.reconnect) clearTimeout(this.reconnect);
    this.stream?.destroy();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  /** ASTM host-query answers and worklists go back to the analyzer (INS-008). */
  async sendRecords(records: string[]) {
    if (this.config.protocol !== 'astm' || !this.stream || !this.sender) throw new Error(`${this.config.code} is not connected`);
    this.receiver!.setBusy(true);
    try {
      await this.sender.send(records);
    } finally {
      this.receiver!.setBusy(false);
    }
  }

  private connectClient(host: string, port: number) {
    const socket = createConnection({ host, port });
    socket.once('connect', () => this.attach(socket));
    socket.once('error', (e) => this.fail(e.message));
    socket.once('close', () => {
      this.status.connected = false;
      if (!this.stopped) this.reconnect = setTimeout(() => this.connectClient(host, port), 5000);
    });
  }

  private attach(stream: Duplex) {
    this.stream = stream;
    this.status.connected = true;
    stream.on('close', () => {
      if (this.stream === stream) this.status.connected = false;
    });
    stream.on('error', (e) => this.fail(e.message));

    if (this.config.protocol === 'astm') {
      let session = randomUUID();
      const receiver = new AstmReceiver(stream as unknown as { write(d: Buffer): unknown }, (soFar) => this.spool.writePartial(session, this.config.code, soFar));
      const sender = new AstmSender(stream as unknown as { write(d: Buffer): unknown });
      receiver.on('start', () => (session = randomUUID()));
      receiver.on('message', (text: string) => {
        this.spool.add(this.config.code, 'astm', text);
        this.spool.dropPartial(session);
        this.received();
      });
      receiver.on('problem', (why: string) => this.fail(why));
      stream.on('data', (chunk: Buffer) => {
        sender.feed(chunk);
        receiver.feed(chunk);
      });
      this.receiver = receiver;
      this.sender = sender;
    } else {
      const receiver = new MllpReceiver();
      receiver.on('message', (msg: string) => {
        try {
          this.spool.add(this.config.code, 'hl7', msg);
          stream.write(wrap(ackFor(msg, 'AA')));
          this.received();
        } catch (e) {
          // Could not store it: tell the analyzer so it keeps the result and sends again.
          stream.write(wrap(ackFor(msg, 'AE', 'Host could not store the message')));
          this.fail((e as Error).message);
        }
      });
      stream.on('data', (chunk: Buffer) => receiver.feed(chunk));
    }
  }

  /** Result files dropped by an analyzer (or its middleware) into a folder. */
  private scanFolder(dir: string) {
    if (!existsSync(dir)) return;
    for (const f of readdirSync(dir)) {
      const full = join(dir, f);
      if (f === 'processed' || f.endsWith('.tmp') || f.startsWith('.')) continue;
      try {
        const raw = readFileSync(full, 'latin1');
        this.spool.add(this.config.code, this.config.protocol, raw);
        renameSync(full, join(dir, 'processed', `${Date.now()}-${f}`));
        this.received();
      } catch (e) {
        this.fail(`${f}: ${(e as Error).message}`);
      }
    }
  }

  private received() {
    this.status.messages++;
    this.status.last_message_at = new Date().toISOString();
    this.onMessage();
  }

  private fail(why: string) {
    this.status.errors++;
    this.status.last_error = why;
  }
}

export type { Socket };
