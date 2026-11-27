/**
 * Where an analyzer puts each piece of information. ASTM E1394 and HL7 v2 fix the
 * record and segment layout, but vendors differ in which field and component hold
 * the barcode and the test code. A profile captures that per model.
 *
 * ON-SITE VALIDATION REQUIRED: the presets below are starting points based on the
 * standards' default positions. Each must be confirmed against the vendor's host
 * interface manual and real messages from the analyzer during installation (spec
 * M4 exit gate: one on-site test per driver). Field numbers are 1-based as in the
 * standards; components are 1-based within the field.
 */
export interface AstmProfile {
  protocol: 'astm';
  /** O record field and component holding the specimen barcode (O-3 specimen ID by default). */
  accession: { field: number; component: number };
  /** R record Universal Test ID component holding the test code (^^^CODE: component 4). */
  test_code_component: number;
  /** Q record field and component holding the queried barcode (host query, INS-008). */
  query_accession: { field: number; component: number };
}

export interface Hl7Profile {
  protocol: 'hl7';
  /** Segment, field and component holding the specimen barcode. */
  accession: { segment: 'OBR' | 'SPM' | 'ORC'; field: number; component: number };
  /** OBX-3 component holding the test code. */
  test_code_component: number;
}

export type AnalyzerProfile = AstmProfile | Hl7Profile;

const astm = (over: Partial<AstmProfile> = {}): AstmProfile => ({
  protocol: 'astm',
  accession: { field: 3, component: 1 },
  test_code_component: 4,
  query_accession: { field: 3, component: 2 },
  ...over,
});

const hl7 = (over: Partial<Hl7Profile> = {}): Hl7Profile => ({
  protocol: 'hl7',
  accession: { segment: 'OBR', field: 3, component: 1 },
  test_code_component: 1,
  ...over,
});

export interface ModelPreset {
  model: string;
  label: string;
  profile: AnalyzerProfile;
  bidirectional: boolean;
  note: string;
}

export const MODEL_PRESETS: ModelPreset[] = [
  { model: 'generic-astm', label: 'Generic ASTM (LIS2-A2)', profile: astm(), bidirectional: false, note: 'Standard default positions.' },
  { model: 'generic-hl7', label: 'Generic HL7 v2 (ORU^R01)', profile: hl7(), bidirectional: false, note: 'Barcode in OBR-3 (filler order number).' },
  {
    model: 'sysmex-xn', label: 'Sysmex XN series (haematology)', profile: astm({ accession: { field: 3, component: 3 } }), bidirectional: true,
    note: 'Sample number in O-3; confirm component and test codes with the Sysmex host interface manual.',
  },
  {
    model: 'mindray-bc5000', label: 'Mindray BC-5000 (haematology)', profile: hl7({ accession: { segment: 'OBR', field: 3, component: 1 } }), bidirectional: false,
    note: 'HL7 v2.3.1 over MLLP; confirm the barcode field with the Mindray LIS manual.',
  },
  {
    model: 'roche-cobas-c111', label: 'Roche cobas c 111 (chemistry)', profile: astm(), bidirectional: true,
    note: 'ASTM over serial; confirm test numbers (channel codes) on site.',
  },
  {
    model: 'beckman-au480', label: 'Beckman Coulter AU480 (chemistry)', profile: astm({ accession: { field: 3, component: 1 } }), bidirectional: true,
    note: 'Use the analyzer in ASTM mode; confirm online test numbers on site.',
  },
  {
    model: 'snibe-maglumi', label: 'Snibe MAGLUMI (immunoassay)', profile: astm(), bidirectional: true,
    note: 'ASTM over TCP or serial; confirm item codes on site.',
  },
];

export function presetFor(model: string): ModelPreset | undefined {
  return MODEL_PRESETS.find((p) => p.model === model);
}
