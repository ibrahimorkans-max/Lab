/**
 * SPC-002 specimen label in ZPL II for 203 dpi label printers, 50 x 25 mm
 * (400 x 200 dots): patient, MRN, sex/age, Code 128 accession barcode, container
 * and tests. Text fields are sanitised so patient data can never inject ZPL commands.
 */
export interface LabelData {
  accession_no: string;
  container: string;
  collected_at: string | null;
  patient_snapshot: { given_name: string; family_name: string | null; mrn: string; sex: string };
  patient_age_days: number | null;
  tests: string[] | null;
}

const clean = (s: string, max: number) => s.replace(/[\^~\\]/g, ' ').replace(/[\r\n]+/g, ' ').trim().slice(0, max);

const age = (days: number | null) => (days === null ? '' : days < 31 ? `${days}d` : days < 730 ? `${Math.floor(days / 30.44)}m` : `${Math.floor(days / 365.25)}y`);

export function labelZpl(s: LabelData): string {
  const p = s.patient_snapshot;
  const name = clean([p.given_name, p.family_name].filter(Boolean).join(' '), 28);
  const line2 = clean(`${p.mrn}  ${p.sex}${s.patient_age_days !== null ? ` ${age(s.patient_age_days)}` : ''}`, 32);
  const tests = clean((s.tests ?? []).join(' '), 34);
  const container = clean(s.container.split(' ')[0], 14);
  const accession = s.accession_no.replace(/[^A-Z0-9]/gi, '');
  return [
    '^XA',
    '^CI28', // UTF-8
    '^PW400^LL200^LH0,0',
    `^FO12,8^A0N,24,24^FD${name}^FS`,
    `^FO12,34^A0N,20,20^FD${line2}^FS`,
    `^FO12,58^BY2,2.5,64^BCN,64,N,N,N^FD${accession}^FS`,
    `^FO12,128^A0N,22,22^FD${accession}^FS`,
    `^FO250,128^A0N,20,20^FD${container}^FS`,
    `^FO12,156^A0N,20,20^FD${tests}^FS`,
    '^XZ',
    '',
  ].join('\n');
}
