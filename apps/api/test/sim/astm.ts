// Analyzer simulators for the tests: the analyzer side of ASTM E1381. (The Device Agent itself is the Go program in apps/agent.)
import { EventEmitter } from 'node:events';

/**
 * ASTM E1381 (CLSI LIS01-A2) low-level protocol: the handshake and framing that
 * carries ASTM E1394 records between an analyzer and a host.
 *
 *   establish:  ENQ  ->  ACK            (NAK = busy, try later)
 *   transfer:   STX FN text ETB|ETX C1 C2 CR LF  ->  ACK | NAK
 *   terminate:  EOT
 *
 * FN is the frame number 1..7 then 0, wrapping. C1C2 is the checksum: the sum of
 * every byte from FN through ETB/ETX, modulo 256, as two uppercase hex digits.
 * A record longer than 240 characters is split into intermediate (ETB) frames.
 */
export const ENQ = 0x05;
export const ACK = 0x06;
export const NAK = 0x15;
export const EOT = 0x04;
export const STX = 0x02;
export const ETX = 0x03;
export const ETB = 0x17;
export const CR = 0x0d;
export const LF = 0x0a;

export const MAX_FRAME_TEXT = 240;
export const MAX_RETRIES = 6;

export function checksum(body: Buffer): string {
  let sum = 0;
  for (const b of body) sum = (sum + b) % 256;
  return sum.toString(16).toUpperCase().padStart(2, '0');
}

/** Builds one frame. `text` must not contain the control characters STX/ETX/ETB. */
export function frame(fn: number, text: string, last: boolean): Buffer {
  const body = Buffer.concat([Buffer.from(String(fn % 8), 'latin1'), Buffer.from(text, 'latin1'), Buffer.from([last ? ETX : ETB])]);
  return Buffer.concat([Buffer.from([STX]), body, Buffer.from(checksum(body), 'latin1'), Buffer.from([CR, LF])]);
}

/**
 * Splits records into frames. Each record ends with CR; records longer than 240
 * characters continue in ETB frames, the last piece in an ETX frame.
 */
export function framesFor(records: string[]): Buffer[] {
  const out: Buffer[] = [];
  let fn = 1;
  for (const rec of records) {
    const text = rec.endsWith('\r') ? rec : `${rec}\r`;
    for (let i = 0; i < text.length; i += MAX_FRAME_TEXT) {
      const piece = text.slice(i, i + MAX_FRAME_TEXT);
      out.push(frame(fn, piece, i + MAX_FRAME_TEXT >= text.length));
      fn = (fn + 1) % 8;
    }
  }
  return out;
}

export interface Writable {
  write(data: Buffer): unknown;
}

/**
 * Host side of a link: accepts sessions from the analyzer and emits each complete
 * message (all records up to EOT) as one string of CR-separated records.
 *
 * Events: 'start' (new session), 'message' (text), 'problem' (description, non-fatal: the frame was NAKed).
 * (Not 'error': an unhandled 'error' event would crash the process over one bad frame.)
 *
 * `persist` is called with everything received in the session so far, before each
 * frame is acknowledged: once the analyzer has an ACK, the data is on disk (INS-009).
 */
export class AstmReceiver extends EventEmitter {
  private state: 'idle' | 'receiving' = 'idle';
  private buf = Buffer.alloc(0);
  private records = '';
  private partial = '';
  private expectedFn = 1;
  private busy = false;

  constructor(
    private readonly out: Writable,
    private readonly persist?: (soFar: string) => void,
  ) {
    super();
  }

  /** While the host is sending (e.g. a query reply), incoming ENQs are refused with NAK. */
  setBusy(busy: boolean) {
    this.busy = busy;
  }

  feed(chunk: Buffer) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (!this.buf.length) return;
      const b = this.buf[0];
      if (this.state === 'idle') {
        this.buf = this.buf.subarray(1);
        if (b === ENQ) {
          if (this.busy) {
            this.out.write(Buffer.from([NAK]));
          } else {
            this.state = 'receiving';
            this.records = '';
            this.partial = '';
            this.expectedFn = 1;
            this.emit('start');
            this.out.write(Buffer.from([ACK]));
          }
        }
        continue; // anything else outside a session is noise
      }
      if (b === EOT) {
        this.buf = this.buf.subarray(1);
        this.state = 'idle';
        if (this.records) this.emit('message', this.records);
        this.records = '';
        continue;
      }
      if (b === ENQ) {
        // A new session without EOT: treat the previous one as finished.
        this.buf = this.buf.subarray(1);
        if (this.records) this.emit('message', this.records);
        this.records = '';
        this.partial = '';
        this.expectedFn = 1;
        this.emit('start');
        this.out.write(Buffer.from([ACK]));
        continue;
      }
      if (b !== STX) {
        this.buf = this.buf.subarray(1);
        continue;
      }
      const lf = this.buf.indexOf(LF);
      if (lf < 0) return; // wait for the rest of the frame
      const raw = this.buf.subarray(0, lf + 1);
      this.buf = this.buf.subarray(lf + 1);
      this.onFrame(raw);
    }
  }

  private onFrame(raw: Buffer) {
    // STX FN ... (ETX|ETB) C1 C2 CR LF
    const term = raw.length - 5;
    const end = raw[term];
    if (raw.length < 7 || (end !== ETX && end !== ETB) || raw[raw.length - 2] !== CR) {
      this.emit('problem', 'malformed frame');
      this.out.write(Buffer.from([NAK]));
      return;
    }
    const body = raw.subarray(1, term + 1);
    const sent = raw.subarray(term + 1, term + 3).toString('latin1').toUpperCase();
    if (checksum(body) !== sent) {
      this.emit('problem', `checksum mismatch (got ${sent}, expected ${checksum(body)})`);
      this.out.write(Buffer.from([NAK]));
      return;
    }
    const fn = Number(String.fromCharCode(body[0]));
    if (fn === (this.expectedFn + 7) % 8) {
      // A retransmission of the frame we already accepted (our ACK was lost): acknowledge, do not append again.
      this.out.write(Buffer.from([ACK]));
      return;
    }
    if (fn !== this.expectedFn) {
      this.emit('problem', `frame number ${fn}, expected ${this.expectedFn}`);
      this.out.write(Buffer.from([NAK]));
      return;
    }
    const text = body.subarray(1, body.length - 1).toString('latin1');
    this.partial += text;
    if (end === ETX) {
      this.records += this.partial;
      this.partial = '';
    }
    this.expectedFn = (this.expectedFn + 1) % 8;
    this.persist?.(this.records + this.partial);
    this.out.write(Buffer.from([ACK]));
  }
}

/**
 * Sends records to the analyzer (host query replies, worklists) with the full
 * handshake, retransmitting a NAKed frame up to six times (E1381 6.5.1.2).
 */
export class AstmSender {
  private waiters: ((b: number | null) => void)[] = [];

  constructor(
    private readonly out: Writable,
    private readonly timeoutMs = 15_000,
  ) {}

  /** Give every byte the analyzer sends while we are sending. */
  feed(chunk: Buffer) {
    for (const b of chunk) {
      if (b === ACK || b === NAK || b === EOT || b === ENQ) this.waiters.shift()?.(b);
    }
  }

  async send(records: string[]): Promise<void> {
    let established = false;
    for (let attempt = 0; attempt < MAX_RETRIES && !established; attempt++) {
      this.out.write(Buffer.from([ENQ]));
      const reply = await this.next();
      if (reply === ACK) established = true;
      else if (reply === ENQ) throw new Error('contention: the analyzer wants to send first');
    }
    if (!established) throw new Error('the analyzer did not accept the session');
    try {
      for (const f of framesFor(records)) {
        let ok = false;
        for (let attempt = 0; attempt < MAX_RETRIES && !ok; attempt++) {
          this.out.write(f);
          const reply = await this.next();
          if (reply === ACK) ok = true;
          else if (reply === EOT) throw new Error('the analyzer interrupted the transfer');
        }
        if (!ok) throw new Error('frame refused six times');
      }
    } finally {
      this.out.write(Buffer.from([EOT]));
    }
  }

  private next(): Promise<number | null> {
    return new Promise((resolve) => {
      const done = (b: number | null) => {
        clearTimeout(timer);
        resolve(b);
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== done);
        resolve(null);
      }, this.timeoutMs);
      this.waiters.push(done);
    });
  }
}
