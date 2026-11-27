import { astmOrderReply, parseAstm, parseHl7, ParseError } from '../src/instruments/parse';
import { presetFor } from '../src/instruments/profiles';

const astm = presetFor('generic-astm')!.profile as Parameters<typeof parseAstm>[1];
const hl7 = presetFor('generic-hl7')!.profile as Parameters<typeof parseHl7>[1];

describe('ASTM E1394 parsing', () => {
  it('reads fields by their standard numbers and the delimiters declared in H', () => {
    const msg = ['H|\\^&|||AU480', 'P|1', 'O|1|KHI260000001||^^^ENA', 'R|1|^^^ENA|141|mmol/L|135 to 145|N||F||||20261127093015', 'L|1|N'].join('\r');
    expect(parseAstm(msg, astm).results).toEqual([
      { accession: 'KHI260000001', code: 'ENA', value: '141', unit: 'mmol/L', flags: 'N', status: 'F', completed_at: '2026-11-27T09:30:15' },
    ]);
  });

  it('honours other delimiters and escape sequences', () => {
    const msg = ['H!@#$!!!X', 'O!1!ABC#1!!', 'R!1!###GLU!5.0$F$7!mg/dL!!N!!F', 'L!1'].join('\n');
    const [r] = parseAstm(msg, { ...astm, accession: { field: 3, component: 1 } }).results;
    // !: field, @: repeat, #: component, $: escape; $F$ is an escaped field delimiter.
    expect(r).toMatchObject({ accession: 'ABC', code: 'GLU', value: '5.0!7' });
  });

  it('falls back to the instrument specimen id (O-4) when O-3 is empty', () => {
    const msg = ['H|\\^&', 'O|1||S12345|^^^K', 'R|1|^^^K|4.0|mmol/L||N||F', 'L|1'].join('\r');
    expect(parseAstm(msg, astm).results[0].accession).toBe('S12345');
  });

  it('reads host queries and ignores the ALL wildcard', () => {
    const msg = ['H|\\^&', 'Q|1|^KHI260000007\\^ALL||ALL||||||||O', 'L|1|N'].join('\r');
    expect(parseAstm(msg, astm).queries).toEqual(['KHI260000007']);
  });

  it('refuses a message without a header, or a result without an order', () => {
    expect(() => parseAstm('R|1|^^^K|4|x', astm)).toThrow(ParseError);
    expect(() => parseAstm(['H|\\^&', 'R|1|^^^K|4|x'].join('\r'), astm)).toThrow(/before any order/);
  });

  it('answers a query with an order per barcode, or "no information" when there is nothing', () => {
    expect(astmOrderReply([{ accession: 'A1', codes: ['401', '402'] }])).toEqual(['H|\\^&|||LIMS', 'P|1', 'O|1|A1||^^^401\\^^^402|R||||||N', 'L|1|N']);
    expect(astmOrderReply([]).at(-1)).toBe('L|1|I');
  });
});

describe('HL7 v2 parsing', () => {
  it('reads OBR-3 and the OBX fields, with the separators MSH declares', () => {
    const msg = ['MSH#*~\\&#ANALYZER', 'OBR#1##KHI260000009', 'OBX#1#NM#WBC*White cells##6.1#10^9/L##N###F###20261127101500'].join('\r');
    expect(parseHl7(msg, hl7).results).toEqual([
      { accession: 'KHI260000009', code: 'WBC', value: '6.1', unit: '10^9/L', flags: 'N', status: 'F', completed_at: '2026-11-27T10:15:00' },
    ]);
  });
});
