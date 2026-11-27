import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export interface SpooledMessage {
  id: string;
  analyzer: string;
  protocol: 'astm' | 'hl7';
  raw: string;
  received_at: string;
  seq: number;
}

/**
 * INS-009: every message is on disk before the analyzer is told it arrived, and
 * stays there until the Branch Node has accepted it. Files are written to a temp
 * name, fsync'd and renamed, so a power cut leaves either the old or the new file,
 * never half of one. Names sort by arrival, so delivery keeps the analyzer's order.
 */
export class Spool {
  private seq: number;

  constructor(private readonly dir: string) {
    mkdirSync(join(dir, 'ready'), { recursive: true });
    mkdirSync(join(dir, 'partial'), { recursive: true });
    this.seq = Math.max(0, ...this.list().map((m) => m.seq));
  }

  /** Durably records the records of an ASTM session received so far (before ACKing the frame). */
  writePartial(sessionId: string, analyzer: string, text: string) {
    atomicWrite(join(this.dir, 'partial', `${sessionId}.json`), JSON.stringify({ analyzer, text, at: new Date().toISOString() }));
  }

  dropPartial(sessionId: string) {
    const f = join(this.dir, 'partial', `${sessionId}.json`);
    if (existsSync(f)) unlinkSync(f);
  }

  /** Adds a complete message to the queue. Returns it with its id and sequence. */
  add(analyzer: string, protocol: 'astm' | 'hl7', raw: string): SpooledMessage {
    const m: SpooledMessage = { id: randomUUID(), analyzer, protocol, raw, received_at: new Date().toISOString(), seq: ++this.seq };
    atomicWrite(join(this.dir, 'ready', `${String(m.seq).padStart(12, '0')}-${m.id}.json`), JSON.stringify(m));
    return m;
  }

  /**
   * After a crash, ASTM sessions cut off mid-way are recovered as messages: every
   * record in them was acknowledged to the analyzer, so they must not be lost.
   */
  recoverPartials(): SpooledMessage[] {
    const out: SpooledMessage[] = [];
    for (const f of readdirSync(join(this.dir, 'partial'))) {
      const p = JSON.parse(readFileSync(join(this.dir, 'partial', f), 'utf8'));
      if (p.text) out.push(this.add(p.analyzer, 'astm', p.text));
      unlinkSync(join(this.dir, 'partial', f));
    }
    return out;
  }

  list(): SpooledMessage[] {
    return readdirSync(join(this.dir, 'ready'))
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => JSON.parse(readFileSync(join(this.dir, 'ready', f), 'utf8')) as SpooledMessage);
  }

  remove(m: SpooledMessage) {
    const f = join(this.dir, 'ready', `${String(m.seq).padStart(12, '0')}-${m.id}.json`);
    if (existsSync(f)) unlinkSync(f);
  }
}

function atomicWrite(path: string, data: string) {
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}
