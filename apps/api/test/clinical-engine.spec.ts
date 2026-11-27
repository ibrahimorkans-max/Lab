import { CatalogDoc, CatalogParameter, ReferenceInterval, validateCatalog } from '../src/clinical/catalog';
import { evaluate, parseExpression } from '../src/clinical/expression';
import { ageInDays, flagNumeric, interpretTest, PatientFacts, ResultValueError, roundTo, selectInterval } from '../src/clinical/interpret';
import { fixed, intervalText } from '../src/clinical/report-template';
import { SEED_CATALOG } from '../src/clinical/seed-catalog';

const test = (code: string) => SEED_CATALOG.tests.find((t) => t.code === code)!;
const Y = 365;
const adult = (sex: 'M' | 'F', extra: Partial<PatientFacts> = {}): PatientFacts => ({ sex, ageDays: 40 * Y, ...extra });

describe('Starter catalog', () => {
  it('passes validation', () => {
    expect(validateCatalog(SEED_CATALOG)).toEqual([]);
  });
});

/**
 * M2 gate: every reference interval in the starter catalog, generated from the
 * catalog itself so new intervals are covered automatically.
 */
describe('Reference intervals of the starter catalog', () => {
  const cases: [string, CatalogParameter, ReferenceInterval, number][] = [];
  for (const t of SEED_CATALOG.tests) {
    for (const p of t.parameters) p.intervals.forEach((r, i) => cases.push([`${t.code}.${p.code} #${i + 1} ${describeInterval(r)}`, p, r, i]));
  }

  it.each(cases)('%s: is selected for the patients it describes', (_, p, r) => {
    for (const patient of patientsFor(r)) expect(selectInterval(p.intervals, patient)).toBe(r);
  });

  it.each(cases)('%s: age limits are inclusive below and exclusive above', (_, p, r) => {
    const sex = r.sex ?? 'M';
    const pregnant = r.pregnant;
    if (r.age_min_days !== undefined) {
      expect(selectInterval(p.intervals, { sex, ageDays: r.age_min_days, pregnant })).toBe(r);
      if (r.age_min_days > 0) expect(selectInterval(p.intervals, { sex, ageDays: r.age_min_days - 1, pregnant })).not.toBe(r);
    }
    if (r.age_max_days !== undefined) {
      expect(selectInterval(p.intervals, { sex, ageDays: r.age_max_days - 1, pregnant })).toBe(r);
      expect(selectInterval(p.intervals, { sex, ageDays: r.age_max_days, pregnant })).not.toBe(r);
    }
  });

  it.each(cases)('%s: flags each side of every limit', (_, p, r) => {
    const step = 10 ** -(p.decimals ?? 2);
    const v = (x: number) => roundTo(x, p.decimals ?? 2);
    if (r.low !== undefined) {
      expect(flagNumeric(r.low, r).flag).toBe('N');
      if (r.crit_low === undefined || v(r.low - step) >= r.crit_low) expect(flagNumeric(v(r.low - step), r).flag).toBe('L');
    }
    if (r.high !== undefined) {
      expect(flagNumeric(r.high, r).flag).toBe('N');
      if (r.crit_high === undefined || v(r.high + step) <= r.crit_high) expect(flagNumeric(v(r.high + step), r).flag).toBe('H');
    }
    if (r.crit_low !== undefined) {
      expect(flagNumeric(r.crit_low, r)).toEqual({ flag: r.crit_low < (r.low ?? -Infinity) ? 'L' : 'N', critical: false });
      expect(flagNumeric(v(r.crit_low - step), r)).toEqual({ flag: 'LL', critical: true });
    }
    if (r.crit_high !== undefined) {
      expect(flagNumeric(r.crit_high, r)).toEqual({ flag: r.crit_high > (r.high ?? Infinity) ? 'H' : 'N', critical: false });
      expect(flagNumeric(v(r.crit_high + step), r)).toEqual({ flag: 'HH', critical: true });
    }
  });
});

describe('Clinical spot checks', () => {
  it('haemoglobin 12.5 g/dL is normal for an adult woman and low for an adult man', () => {
    expect(interpretTest(test('CBC'), { HGB: 12.5 }, adult('F'))[0].flag).toBe('N');
    expect(interpretTest(test('CBC'), { HGB: 12.5 }, adult('M'))[0].flag).toBe('L');
  });

  it('pregnancy selects the pregnancy interval (HGB and TSH)', () => {
    expect(interpretTest(test('CBC'), { HGB: 11.5 }, adult('F', { pregnant: true }))[0].flag).toBe('N');
    expect(interpretTest(test('CBC'), { HGB: 11.5 }, adult('F'))[0].flag).toBe('L');
    expect(interpretTest(test('TSH'), { TSHV: 3.0 }, adult('F', { pregnant: true }))[0].flag).toBe('H');
    expect(interpretTest(test('TSH'), { TSHV: 3.0 }, adult('F'))[0].flag).toBe('N');
  });

  it('children use the paediatric interval', () => {
    const child = { sex: 'M' as const, ageDays: 5 * Y };
    expect(interpretTest(test('CBC'), { HGB: 12.0 }, child)[0].interval?.note).toBe('Child 6 months to 12 years');
    expect(interpretTest(test('CBC'), { HGB: 12.0 }, child)[0].flag).toBe('N');
  });

  it('critical values are flagged and marked critical', () => {
    const [k] = interpretTest(test('ELEC'), { K: 6.5 }, adult('M'));
    expect(k).toMatchObject({ flag: 'HH', critical: true });
    const [hgb] = interpretTest(test('CBC'), { HGB: 6.5 }, adult('F'));
    expect(hgb).toMatchObject({ flag: 'LL', critical: true });
  });

  it('computes the red cell indices from the measured values', () => {
    const r = interpretTest(test('CBC'), { HGB: 14.0, RBC: 4.8, HCT: 42.0 }, adult('M'));
    const by = Object.fromEntries(r.map((x) => [x.code, x.value_numeric]));
    expect(by).toMatchObject({ MCV: 87.5, MCH: 29.2, MCHC: 33.3 });
  });

  it('computes LDL by Friedewald, but not when triglycerides are above 400', () => {
    const ok = interpretTest(test('LIPID'), { CHOL: 220, HDL: 45, TG: 150 }, adult('M'));
    expect(ok.find((x) => x.code === 'LDL')).toMatchObject({ value_numeric: 145, flag: 'H' });
    const high = interpretTest(test('LIPID'), { CHOL: 220, HDL: 45, TG: 450 }, adult('M'));
    expect(high.find((x) => x.code === 'LDL')).toMatchObject({ value_numeric: null, note: 'Not calculated: requires TG <= 400' });
  });

  it('leaves a calculated value empty while an input is missing', () => {
    const r = interpretTest(test('CBC'), { HGB: 14.0, RBC: 4.8 }, adult('M'));
    expect(r.map((x) => x.code)).toEqual(['HGB', 'RBC', 'MCH']);
  });

  it('flags an abnormal coded value', () => {
    expect(interpretTest(test('UPT'), { HCGU: 'positive' }, adult('F'))[0]).toMatchObject({ value_text: 'Positive', flag: 'A' });
    expect(interpretTest(test('UPT'), { HCGU: 'Negative' }, adult('F'))[0].flag).toBe('N');
    expect(() => interpretTest(test('UPT'), { HCGU: 'maybe' }, adult('F'))).toThrow(ResultValueError);
  });

  it('blocks values outside the possible range (CAT-004) and non-numbers', () => {
    expect(() => interpretTest(test('CBC'), { HGB: 31 }, adult('M'))).toThrow(/outside the possible range/);
    expect(() => interpretTest(test('CBC'), { HGB: 'abc' }, adult('M'))).toThrow(/not a number/);
  });

  it('rounds to the configured decimals before flagging', () => {
    // 5.15 rounds to 5.2 (above 5.1): high, not normal.
    expect(interpretTest(test('ELEC'), { K: 5.15 }, adult('M'))[0]).toMatchObject({ value_numeric: 5.2, flag: 'H' });
    expect(roundTo(1.005, 2)).toBe(1.01);
    expect(roundTo(-2.5, 0)).toBe(-3);
  });

  it('runs delta checks inside the window only', () => {
    const now = new Date('2026-11-10T10:00:00Z');
    const recent = { HGB: { value: 13.0, at: '2026-11-08T10:00:00Z' } };
    expect(interpretTest(test('CBC'), { HGB: 10.5 }, adult('F'), recent, now)[0].delta).toMatchObject({ change: -2.5, exceeded: true });
    expect(interpretTest(test('CBC'), { HGB: 12.0 }, adult('F'), recent, now)[0].delta).toMatchObject({ exceeded: false });
    const old = { HGB: { value: 13.0, at: '2026-10-01T10:00:00Z' } };
    expect(interpretTest(test('CBC'), { HGB: 10.5 }, adult('F'), old, now)[0].delta).toBeNull();
    const crea = { CREA: { value: 1.0, at: '2026-11-09T10:00:00Z' } };
    expect(interpretTest(test('RFT'), { CREA: 1.6 }, adult('M'), crea, now)[0].delta).toMatchObject({ change_pct: 60, exceeded: true });
  });

  it('computes age in whole days', () => {
    expect(ageInDays('2000-03-01', new Date('2000-03-31T23:00:00Z'))).toBe(30);
    expect(ageInDays('2026-11-27', new Date('2026-11-27T05:00:00Z'))).toBe(0);
  });
});

describe('Report formatting', () => {
  it('prints values and interval limits with the catalog precision', () => {
    expect(fixed(38, 1)).toBe('38.0');
    expect(fixed(4.3, 2)).toBe('4.30');
    expect(fixed(250, 0)).toBe('250');
    expect(fixed(1.5, undefined)).toBe('1.5');
    expect(intervalText({ low: 12, high: 15 }, 1)).toBe('12.0 – 15.0');
    expect(intervalText({ high: 199 }, 0)).toBe('≤ 199');
    expect(intervalText({ low: 50 }, 0)).toBe('≥ 50');
  });
});

describe('Expressions', () => {
  const ev = (src: string, vals: Record<string, number> = {}) => evaluate(parseExpression(src), vals);
  it('follows arithmetic precedence and associativity', () => {
    expect(ev('2 + 3 * 4')).toBe(14);
    expect(ev('(2 + 3) * 4')).toBe(20);
    expect(ev('2 ^ 3 ^ 2')).toBe(512);
    expect(ev('10 - 4 - 3')).toBe(3);
    expect(ev('-2 ^ 2')).toBe(4);
    expect(ev('A / B', { A: 1, B: 0 })).toBeNull();
    expect(ev('TG <= 400 and HDL > 0', { TG: 400, HDL: 1 })).toBe(1);
  });
  it('rejects anything that is not arithmetic', () => {
    for (const bad of ['process.exit()', 'A;B', '2 +', '(1', 'eval("x")', 'A[0]']) expect(() => parseExpression(bad)).toThrow();
  });
});

describe('Catalog validation catches unsafe definitions', () => {
  const withParam = (p: Partial<CatalogParameter>): CatalogDoc => ({
    ...SEED_CATALOG,
    tests: [{ ...test('GLUF'), parameters: [{ code: 'GLU', name: 'Glucose', type: 'numeric', intervals: [], ...p } as CatalogParameter] }],
    profiles: [],
    prices: [],
  });
  it('overlapping intervals for the same patients', () => {
    const errs = validateCatalog(withParam({ intervals: [{ age_min_days: 0, age_max_days: 100, low: 1 }, { age_min_days: 50, low: 2 }] }));
    expect(errs.join()).toMatch(/overlap/);
  });
  it('critical limit inside the normal range', () => {
    expect(validateCatalog(withParam({ intervals: [{ low: 70, high: 99, crit_low: 80 }] })).join()).toMatch(/crit_low is above low/);
  });
  it('formulas that refer to unknown or circular parameters', () => {
    const doc: CatalogDoc = {
      ...SEED_CATALOG,
      profiles: [],
      prices: [],
      tests: [{
        ...test('LIPID'),
        parameters: [
          { code: 'XA', name: 'a', type: 'calculated', formula: 'XB + 1', intervals: [] },
          { code: 'XB', name: 'b', type: 'calculated', formula: 'XA + NOPE', intervals: [] },
        ],
      }],
    };
    const errs = validateCatalog(doc).join('\n');
    expect(errs).toMatch(/refers to NOPE/);
    expect(errs).toMatch(/cycle/);
  });
});

function patientsFor(r: ReferenceInterval): PatientFacts[] {
  const sexes: ('M' | 'F')[] = r.sex ? [r.sex] : ['M', 'F'];
  const min = r.age_min_days ?? (r.pregnant ? 18 * Y : 0);
  const max = r.age_max_days ?? min + 60 * Y;
  const ages = r.age_min_days === undefined && r.age_max_days === undefined && !r.pregnant ? [40 * Y] : [min, Math.floor((min + max) / 2), max - 1];
  return sexes.flatMap((sex) => ages.map((ageDays) => ({ sex, ageDays, pregnant: r.pregnant })));
}

function describeInterval(r: ReferenceInterval) {
  return [r.sex, r.pregnant ? 'pregnant' : '', r.age_min_days !== undefined || r.age_max_days !== undefined ? `${r.age_min_days ?? 0}-${r.age_max_days ?? '∞'}d` : '']
    .filter(Boolean).join(' ') || 'everyone';
}
