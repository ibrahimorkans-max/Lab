import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACK, AstmReceiver, AstmSender, checksum, ENQ, EOT, ETB, ETX, frame, framesFor, NAK, STX } from '../src/astm';
import { ackFor, MllpReceiver, wrap } from '../src/mllp';
import { Spool } from '../src/spool';

const bytes = (...xs: (number | string)[]) => Buffer.concat(xs.map((x) => (typeof x === 'number' ? Buffer.from([x]) : Buffer.from(x, 'latin1'))));

describe('ASTM E1381 framing', () => {
  it('computes the checksum as the byte sum from FN through ETX, mod 256, in uppercase hex', () => {
    // "1" + "H|\\^&" + CR + ETX: 49 + 72 + 124 + 92 + 94 + 38 + 13 + 3 = 485 = 0x1E5 -> "E5"
    const body = bytes('1H|\\^&\r', ETX);
    expect(0x31 + 0x48 + 0x7c + 0x5c + 0x5e + 0x26 + 0x0d + 0x03).toBe(0x1e5);
    expect(checksum(body)).toBe('E5');
    expect(frame(1, 'H|\\^&\r', true)).toEqual(bytes(STX, '1H|\\^&\r', ETX, 'E5', '\r\n'));
  });

  it('splits records longer than 240 characters into ETB frames and wraps frame numbers 7 -> 0', () => {
    const long = `R|1|^^^GLU|${'9'.repeat(600)}`;
    const frames = framesFor(['H|\\^&', 'P|1', 'O|1', long, 'L|1|N']);
    const kinds = frames.map((f) => (f[f.length - 5] === ETB ? 'ETB' : 'ETX'));
    expect(kinds).toEqual(['ETX', 'ETX', 'ETX', 'ETB', 'ETB', 'ETX', 'ETX']);
    expect(frames.map((f) => String.fromCharCode(f[1]))).toEqual(['1', '2', '3', '4', '5', '6', '7']);
    expect(String.fromCharCode(framesFor(Array.from({ length: 9 }, () => 'X'))[7][1])).toBe('0');
    for (const f of frames) expect(f.length).toBeLessThanOrEqual(247);
  });
});

describe('ASTM receiver (host side)', () => {
  const setup = () => {
    const sent: number[] = [];
    const events: string[] = [];
    const messages: string[] = [];
    const r = new AstmReceiver({ write: (d: Buffer) => { sent.push(...d); events.push(`out:${d[0] === ACK ? 'ACK' : d[0] === NAK ? 'NAK' : d[0]}`); } }, (soFar) => events.push(`persist:${soFar.length}`));
    r.on('message', (m: string) => messages.push(m));
    return { r, sent, events, messages };
  };

  it('acknowledges a session, assembles its records and emits the message at EOT', () => {
    const { r, messages, events } = setup();
    r.feed(bytes(ENQ));
    r.feed(Buffer.concat(framesFor(['H|\\^&', 'R|1|^^^NA|139|mmol/L', 'L|1|N'])));
    expect(messages).toEqual([]);
    r.feed(bytes(EOT));
    expect(messages).toEqual(['H|\\^&\rR|1|^^^NA|139|mmol/L\rL|1|N\r']);
    // Data is persisted before every acknowledgement (INS-009).
    const firstFrameAck = events.indexOf('out:ACK', 1);
    expect(events[firstFrameAck - 1]).toMatch(/^persist:/);
  });

  it('NAKs a corrupted frame and accepts the retransmission; a repeated frame is not appended twice', () => {
    const { r, sent, messages } = setup();
    r.feed(bytes(ENQ));
    const good = frame(1, 'H|\\^&\r', true);
    const bad = Buffer.from(good);
    bad[3] = 0x41; // flip a byte: checksum no longer matches
    r.feed(bad);
    expect(sent.at(-1)).toBe(NAK);
    r.feed(good);
    expect(sent.at(-1)).toBe(ACK);
    r.feed(good); // our ACK was lost; the analyzer sends frame 1 again
    expect(sent.at(-1)).toBe(ACK);
    r.feed(frame(2, 'L|1|N\r', true));
    r.feed(bytes(EOT));
    expect(messages).toEqual(['H|\\^&\rL|1|N\r']);
  });

  it('NAKs a frame out of sequence', () => {
    const { r, sent } = setup();
    r.feed(bytes(ENQ));
    r.feed(frame(3, 'H|\\^&\r', true));
    expect(sent.at(-1)).toBe(NAK);
  });

  it('handles frames split across reads and reassembles an ETB-continued record', () => {
    const { r, messages } = setup();
    const long = `R|1|^^^X|${'5'.repeat(500)}`;
    const all = Buffer.concat([bytes(ENQ), ...framesFor(['H|\\^&', long, 'L|1|N']), bytes(EOT)]);
    for (let i = 0; i < all.length; i += 7) r.feed(all.subarray(i, i + 7));
    expect(messages).toEqual([`H|\\^&\r${long}\rL|1|N\r`]);
  });

  it('refuses a session while the host is sending', () => {
    const { r, sent } = setup();
    r.setBusy(true);
    r.feed(bytes(ENQ));
    expect(sent).toEqual([NAK]);
  });
});

describe('ASTM sender and receiver over a lossy line', () => {
  it('delivers every record even when frames are corrupted on the way', async () => {
    const messages: string[] = [];
    let corruptNext = 2;
    let sender!: AstmSender;
    const receiver = new AstmReceiver({ write: (d: Buffer) => setImmediate(() => sender.feed(d)) });
    receiver.on('message', (m: string) => messages.push(m));
    sender = new AstmSender({
      write: (d: Buffer) => {
        const copy = Buffer.from(d);
        if (copy[0] === STX && corruptNext-- > 0) copy[2] ^= 0xff; // the first two frames arrive damaged
        setImmediate(() => receiver.feed(copy));
      },
    }, 2000);
    await sender.send(['H|\\^&', 'O|1|KHI260000001||^^^GLU', 'L|1|N']);
    await new Promise((r) => setImmediate(r));
    expect(messages).toEqual(['H|\\^&\rO|1|KHI260000001||^^^GLU\rL|1|N\r']);
  });

  it('gives up after six refusals instead of hanging', async () => {
    const sender = new AstmSender({ write: () => setImmediate(() => sender.feed(Buffer.from([NAK]))) }, 500);
    await expect(sender.send(['H|\\^&'])).rejects.toThrow(/did not accept/);
  });
});

describe('HL7 MLLP', () => {
  const oru = 'MSH|^~\\&|BC-5000|Mindray|LIS|LAB|20261127101500||ORU^R01|MSG00042|P|2.3.1\rPID|1||KHI-000001\rOBR|1|KHI260000001\rOBX|1|NM|WBC||7.2|10^9/L|4.0-10.0|N|||F\r';

  it('extracts messages from arbitrary chunks, including two in one read', () => {
    const r = new MllpReceiver();
    const got: string[] = [];
    r.on('message', (m: string) => got.push(m));
    const stream = Buffer.concat([wrap(oru), wrap(oru.replace('MSG00042', 'MSG00043'))]);
    r.feed(stream.subarray(0, 10));
    r.feed(stream.subarray(10, 120));
    r.feed(stream.subarray(120));
    expect(got).toHaveLength(2);
    expect(got[1]).toContain('MSG00043');
  });

  it('acknowledges with the sender’s control id', () => {
    const ack = ackFor(oru);
    const [msh, msa] = ack.split('\r');
    expect(msh.split('|')[8]).toBe('ACK');
    expect(msh.split('|')[2]).toBe('LIS');
    expect(msa).toBe('MSA|AA|MSG00042');
  });
});

describe('Spool (INS-009)', () => {
  it('keeps messages in arrival order across a restart and recovers cut-off sessions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spool-'));
    const a = new Spool(dir);
    a.add('XN1', 'astm', 'one');
    a.add('XN1', 'astm', 'two');
    a.writePartial('sess-1', 'XN1', 'H|\\^&\rR|1|^^^NA|140\r');
    const b = new Spool(dir); // the agent restarted
    expect(b.list().map((m) => m.raw)).toEqual(['one', 'two']);
    b.recoverPartials();
    expect(b.list().map((m) => m.raw)).toEqual(['one', 'two', 'H|\\^&\rR|1|^^^NA|140\r']);
    b.remove(b.list()[0]);
    expect(new Spool(dir).list().map((m) => m.raw)).toEqual(['two', 'H|\\^&\rR|1|^^^NA|140\r']);
  });
});


