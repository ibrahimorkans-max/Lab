import { calculationOrder, CatalogParameter, CatalogTest, ReferenceInterval } from './catalog';
import { evaluate, parseExpression } from './expression';

/** Patient facts that select a reference interval. */
export interface PatientFacts {
  sex: 'M' | 'F' | 'U';
  /** Age in whole days at specimen collection (or ordering, if not collected yet). */
  ageDays: number | null;
  pregnant?: boolean;
}

/** N normal, L/H outside the interval, LL/HH critical, A abnormal coded value (RES-002). */
export type Flag = 'N' | 'L' | 'H' | 'LL' | 'HH' | 'A';

export interface DeltaOutcome {
  previous: number;
  previous_at: string;
  change: number;
  change_pct: number | null;
  exceeded: boolean;
}

export interface ParameterResult {
  code: string;
  name: string;
  type: CatalogParameter['type'];
  unit: string | null;
  value_numeric: number | null;
  value_text: string | null;
  flag: Flag | null;
  critical: boolean;
  interval: ReferenceInterval | null;
  delta: DeltaOutcome | null;
  /** Why a calculated value is empty, e.g. "not valid when TG > 400". */
  note: string | null;
}

export class ResultValueError extends Error {
  constructor(
    readonly parameter: string,
    message: string,
  ) {
    super(message);
  }
}

export const ageInDays = (birthDate: string, at: Date): number =>
  Math.floor((Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()) - Date.parse(`${birthDate.slice(0, 10)}T00:00:00Z`)) / 86_400_000);

/**
 * Most specific matching interval (CAT-003). Weights make every combination of
 * criteria rank differently: pregnancy 4, age 2, sex 1. Two intervals of the same
 * kind that both match would be an overlap, which validateCatalog rejects.
 */
export function selectInterval(intervals: ReferenceInterval[], p: PatientFacts): ReferenceInterval | null {
  let best: ReferenceInterval | null = null;
  let bestScore = -1;
  for (const r of intervals) {
    if (r.sex !== undefined && r.sex !== p.sex) continue;
    if (r.pregnant !== undefined && r.pregnant !== (p.pregnant ?? false)) continue;
    const hasAge = r.age_min_days !== undefined || r.age_max_days !== undefined;
    if (hasAge) {
      if (p.ageDays === null) continue;
      if (r.age_min_days !== undefined && p.ageDays < r.age_min_days) continue;
      if (r.age_max_days !== undefined && p.ageDays >= r.age_max_days) continue;
    }
    const score = (r.pregnant !== undefined ? 4 : 0) + (hasAge ? 2 : 0) + (r.sex !== undefined ? 1 : 0);
    if (score > bestScore) {
      best = r;
      bestScore = score;
    }
  }
  return best;
}

/** Rounds half away from zero, avoiding binary artefacts such as 1.005 -> 1.00. */
export function roundTo(value: number, decimals: number): number {
  const f = 10 ** decimals;
  const scaled = Math.abs(value) * f;
  const r = Math.round(Number(scaled.toPrecision(15))) / f;
  return value < 0 ? -r : r;
}

export function flagNumeric(value: number, r: ReferenceInterval | null): { flag: Flag | null; critical: boolean } {
  if (r?.crit_low !== undefined && value < r.crit_low) return { flag: 'LL', critical: true };
  if (r?.crit_high !== undefined && value > r.crit_high) return { flag: 'HH', critical: true };
  if (!r) return { flag: null, critical: false };
  if (r.low !== undefined && value < r.low) return { flag: 'L', critical: false };
  if (r.high !== undefined && value > r.high) return { flag: 'H', critical: false };
  return { flag: 'N', critical: false };
}

export interface PreviousValue {
  value: number;
  at: string;
}

/**
 * Interprets raw entries for one test: validates them, computes calculated
 * parameters, rounds, selects intervals, flags and runs delta checks. Pure: the
 * same inputs and catalog version always give the same answer.
 */
export function interpretTest(
  test: CatalogTest,
  raw: Record<string, string | number | null | undefined>,
  patient: PatientFacts,
  previous: Record<string, PreviousValue | undefined> = {},
  now = new Date(),
): ParameterResult[] {
  const numeric: Record<string, number> = {};
  const out = new Map<string, ParameterResult>();

  for (const p of test.parameters) {
    if (p.type === 'calculated') continue;
    const v = raw[p.code];
    if (v === undefined || v === null || v === '') continue;
    if (p.type === 'numeric') {
      const n = typeof v === 'number' ? v : Number(String(v).trim());
      if (!Number.isFinite(n)) throw new ResultValueError(p.code, `${p.name}: "${v}" is not a number`);
      if ((p.abs_low !== undefined && n < p.abs_low) || (p.abs_high !== undefined && n > p.abs_high)) {
        throw new ResultValueError(p.code, `${p.name}: ${n} is outside the possible range ${p.abs_low ?? '-∞'} to ${p.abs_high ?? '∞'}`);
      }
      const rounded = p.decimals === undefined ? n : roundTo(n, p.decimals);
      numeric[p.code] = rounded;
      out.set(p.code, numericResult(p, rounded, patient, previous[p.code], now));
    } else if (p.type === 'coded') {
      const s = String(v).trim();
      const match = p.coded_values!.find((c) => c.toLowerCase() === s.toLowerCase());
      if (!match) throw new ResultValueError(p.code, `${p.name}: "${s}" is not one of ${p.coded_values!.join(', ')}`);
      const abnormal = p.normal_values?.length ? !p.normal_values.includes(match) : false;
      out.set(p.code, base(p, { value_text: match, flag: p.normal_values?.length ? (abnormal ? 'A' : 'N') : null }));
    } else {
      const s = String(v).trim();
      if (s.length > 4000) throw new ResultValueError(p.code, `${p.name}: text is too long`);
      out.set(p.code, base(p, { value_text: s }));
    }
  }

  for (const p of calculationOrder(test)) {
    if (p.valid_when) {
      const ok = evaluate(parseExpression(p.valid_when), numeric);
      if (ok === null) continue; // inputs missing
      if (ok === 0) {
        out.set(p.code, base(p, { note: `Not calculated: requires ${p.valid_when}` }));
        continue;
      }
    }
    const v = evaluate(parseExpression(p.formula!), numeric);
    if (v === null) continue;
    const rounded = p.decimals === undefined ? v : roundTo(v, p.decimals);
    numeric[p.code] = rounded;
    out.set(p.code, numericResult(p, rounded, patient, previous[p.code], now));
  }

  return test.parameters.filter((p) => out.has(p.code)).map((p) => out.get(p.code)!);
}

function numericResult(p: CatalogParameter, value: number, patient: PatientFacts, prev: PreviousValue | undefined, now: Date): ParameterResult {
  const interval = selectInterval(p.intervals, patient);
  const { flag, critical } = flagNumeric(value, interval);
  return base(p, { value_numeric: value, flag, critical, interval, delta: deltaCheck(p, value, prev, now) });
}

export function deltaCheck(p: CatalogParameter, value: number, prev: PreviousValue | undefined, now: Date): DeltaOutcome | null {
  if (!p.delta || !prev) return null;
  if (now.getTime() - Date.parse(prev.at) > p.delta.window_days * 86_400_000) return null;
  const change = value - prev.value;
  const pct = prev.value !== 0 ? (change / Math.abs(prev.value)) * 100 : null;
  const exceeded =
    (p.delta.abs !== undefined && Math.abs(change) > p.delta.abs) ||
    (p.delta.pct !== undefined && pct !== null && Math.abs(pct) > p.delta.pct);
  return { previous: prev.value, previous_at: prev.at, change: roundTo(change, 6), change_pct: pct === null ? null : roundTo(pct, 1), exceeded };
}

function base(p: CatalogParameter, over: Partial<ParameterResult>): ParameterResult {
  return {
    code: p.code,
    name: p.name,
    type: p.type,
    unit: p.unit ?? null,
    value_numeric: null,
    value_text: null,
    flag: null,
    critical: false,
    interval: null,
    delta: null,
    note: null,
    ...over,
  };
}
