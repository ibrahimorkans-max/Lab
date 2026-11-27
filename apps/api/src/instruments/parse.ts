import { AnalyzerProfile, AstmProfile, Hl7Profile } from './profiles';

/** One analyzer message, in a form independent of the wire protocol. */
export interface ParsedMessage {
  results: InstrumentResult[];
  /** INS-008: barcodes the analyzer asks the host about. */
  queries: string[];
}

export interface InstrumentResult {
  accession: string;
  code: string;
  value: string;
  unit: string | null;
  flags: string | null;
  /** F final, C correction, P preliminary, X cannot be done… as the analyzer sent it. */
  status: string | null;
  completed_at: string | null;
}

export class ParseError extends Error {}

export function parseMessage(raw: string, profile: AnalyzerProfile): ParsedMessage {
  return profile.protocol === 'astm' ? parseAstm(raw, profile) : parseHl7(raw, profile);
}

// --------------------------------------------------------------------------- ASTM E1394

interface Delims {
  field: string;
  repeat: string;
  component: string;
  escape: string;
}

/**
 * ASTM E1394 records (H, P, O, R, C, Q, L…), one per line. The H record declares
 * the delimiters in its first characters, e.g. H|\^& = field |, repeat \,
 * component ^, escape &. Records may also carry a leading frame number from a
 * file dump ("1H|…"), which is ignored.
 */
export function parseAstm(raw: string, profile: AstmProfile): ParsedMessage {
  const lines = raw.split(/\r\n|\r|\n/).map((l) => l.replace(/^\d(?=[A-Z][^A-Za-z0-9])/, '')).filter((l) => l.length > 0);
  const header = lines.find((l) => l.startsWith('H'));
  if (!header || header.length < 5) throw new ParseError('No ASTM header (H) record');
  const d: Delims = { field: header[1], repeat: header[2], component: header[3], escape: header[4] };

  const results: InstrumentResult[] = [];
  const queries: string[] = [];
  let accession: string | null = null;
  for (const line of lines) {
    const type = line[0];
    // Field n of a record (1 = record type) is f[n - 1].
    const f = line.split(d.field);
    const fieldN = (n: number) => f[n - 1] ?? '';
    if (type === 'O') {
      accession = component(fieldN(profile.accession.field), profile.accession.component, d);
      // Fall back to the other specimen id field (O-3 specimen ID / O-4 instrument specimen ID).
      if (!accession) accession = component(fieldN(profile.accession.field === 3 ? 4 : 3), 1, d);
    } else if (type === 'R') {
      if (!accession) throw new ParseError('Result record before any order (O) record');
      const code = component(fieldN(3), profile.test_code_component, d);
      if (!code) throw new ParseError(`Result record without a test code: ${line.slice(0, 80)}`);
      results.push({
        accession,
        code,
        value: unescape(fieldN(4), d).split(d.component)[0].trim(), // R-4 measurement
        unit: unescape(fieldN(5), d) || null, // R-5 units
        flags: unescape(fieldN(7), d) || null, // R-7 abnormal flags
        status: fieldN(9).trim() || null, // R-9 result status
        completed_at: astmTime(fieldN(13)), // R-13 date/time completed
      });
    } else if (type === 'Q') {
      for (const rep of fieldN(profile.query_accession.field).split(d.repeat)) {
        const id = component(rep, profile.query_accession.component, d);
        if (id && id.toUpperCase() !== 'ALL') queries.push(id);
      }
    }
  }
  return { results, queries };
}

function component(field: string, n: number, d: Delims): string {
  return unescape(field.split(d.repeat)[0].split(d.component)[n - 1] ?? '', d).trim();
}

/** E1394 escape sequences: &F& field, &S& component, &R& repeat, &E& escape. */
function unescape(s: string, d: Delims): string {
  const e = d.escape;
  return s
    .split(`${e}F${e}`).join(d.field)
    .split(`${e}S${e}`).join(d.component)
    .split(`${e}R${e}`).join(d.repeat)
    .split(`${e}E${e}`).join(e);
}

function astmTime(s: string): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?/.exec(s.trim());
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4] ?? '00'}:${m[5] ?? '00'}:${m[6] ?? '00'}`;
}

/** ASTM records for a host query answer (INS-008): the tests ordered for each barcode. */
export function astmOrderReply(orders: { accession: string; codes: string[] }[], d: Delims = { field: '|', repeat: '\\', component: '^', escape: '&' }): string[] {
  const out = [`H${d.field}${d.repeat}${d.component}${d.escape}${d.field}${d.field}${d.field}LIMS`];
  orders.forEach((o, i) => {
    out.push(`P${d.field}${i + 1}`);
    const tests = o.codes.map((c) => `${d.component}${d.component}${d.component}${c}`).join(d.repeat);
    // O-1 type, O-2 seq, O-3 specimen ID, O-4 (empty), O-5 tests, O-6 priority, O-7..O-11 empty, O-12 action code (N = new order).
    const empty = (k: number) => d.field.repeat(k);
    out.push(`O${d.field}1${d.field}${o.accession}${empty(2)}${tests}${d.field}R${empty(6)}N`);
  });
  out.push(`L${d.field}1${d.field}${orders.length ? 'N' : 'I'}`);
  return out;
}

// --------------------------------------------------------------------------- HL7 v2

/**
 * HL7 v2 ORU^R01: MSH declares the separators; each OBR starts a specimen, each
 * OBX under it is one result (OBX-3 code, OBX-5 value, OBX-6 units, OBX-8 flags,
 * OBX-11 status).
 */
export function parseHl7(raw: string, profile: Hl7Profile): ParsedMessage {
  const segments = raw.split(/\r\n|\r|\n/).filter((s) => s.length > 0);
  const msh = segments.find((s) => s.startsWith('MSH'));
  if (!msh || msh.length < 8) throw new ParseError('No HL7 MSH segment');
  const field = msh[3];
  const comp = msh[4];
  const repeat = msh[5];
  const results: InstrumentResult[] = [];
  let accession: string | null = null;

  for (const seg of segments) {
    const f = seg.split(field);
    const name = f[0];
    if (name === profile.accession.segment) {
      const id = (f[profile.accession.field] ?? '').split(repeat)[0].split(comp)[profile.accession.component - 1]?.trim();
      if (id) accession = id;
    } else if (name === 'OBX') {
      if (!accession) throw new ParseError('Result (OBX) before the specimen was identified');
      const code = (f[3] ?? '').split(comp)[profile.test_code_component - 1]?.trim();
      if (!code) throw new ParseError('OBX without a test code');
      results.push({
        accession,
        code,
        value: (f[5] ?? '').split(comp)[0].trim(),
        unit: (f[6] ?? '').split(comp)[0].trim() || null,
        flags: (f[8] ?? '').trim() || null,
        status: (f[11] ?? '').trim() || null,
        completed_at: hl7Time(f[14] ?? ''),
      });
    }
  }
  return { results, queries: [] };
}

function hl7Time(s: string): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?/.exec(s.trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4] ?? '00'}:${m[5] ?? '00'}:${m[6] ?? '00'}` : null;
}
