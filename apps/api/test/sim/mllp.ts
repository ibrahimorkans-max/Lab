// Analyzer simulators for the tests: HL7 MLLP framing. (The Device Agent itself is the Go program in apps/agent.)
import { EventEmitter } from 'node:events';

/**
 * HL7 v2 Minimal Lower Layer Protocol: each message is wrapped as
 * VT message FS CR. Segments inside are separated by CR.
 */
export const VT = 0x0b;
export const FS = 0x1c;
export const CR = 0x0d;

export const wrap = (message: string) => Buffer.concat([Buffer.from([VT]), Buffer.from(message, 'utf8'), Buffer.from([FS, CR])]);

/** Emits 'message' with each complete HL7 message. */
export class MllpReceiver extends EventEmitter {
  private buf = Buffer.alloc(0);

  feed(chunk: Buffer) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const start = this.buf.indexOf(VT);
      if (start < 0) {
        this.buf = Buffer.alloc(0);
        return;
      }
      const end = this.buf.indexOf(Buffer.from([FS, CR]), start);
      if (end < 0) {
        this.buf = this.buf.subarray(start);
        return;
      }
      this.emit('message', this.buf.subarray(start + 1, end).toString('utf8'));
      this.buf = this.buf.subarray(end + 2);
    }
  }
}

/**
 * The commit acknowledgement for a received message (MSA|AA, or AE on error),
 * echoing the sender's control id so the analyzer can match it.
 */
export function ackFor(message: string, code: 'AA' | 'AE' = 'AA', text = ''): string {
  const msh = message.split(/\r\n?|\n/).find((s) => s.startsWith('MSH')) ?? 'MSH|^~\\&';
  const sep = msh[3] ?? '|';
  const f = msh.split(sep);
  // MSH fields: f[2]=sending app, f[3]=sending facility, f[4]=receiving app, f[5]=receiving facility, f[9]=control id, f[11]=version
  const now = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const header = ['MSH', f[1] ?? '^~\\&', f[4] ?? 'LIMS', f[5] ?? '', f[2] ?? '', f[3] ?? '', now, '', 'ACK', `ACK${now}`, f[10] ?? 'P', f[11] ?? '2.5.1'].join(sep);
  return `${header}\rMSA${sep}${code}${sep}${f[9] ?? ''}${text ? `${sep}${text}` : ''}\r`;
}
