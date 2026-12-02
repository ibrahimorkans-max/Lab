import { ExpressionError, parseExpression, referencedNames } from './expression';

/**
 * The test catalog as one document (spec module 4). The tenant edits a draft;
 * publishing freezes it as an immutable catalog version. Orders and results keep
 * the version they were priced and interpreted with (CAT-007), and nodes receive
 * each published version through the sync feed.
 */
export interface CatalogDoc {
  currency: string;
  departments: { code: string; name: string }[];
  tests: CatalogTest[];
  profiles: { code: string; name: string; tests: string[] }[];
  prices: CatalogPrice[];
}

export interface CatalogTest {
  code: string;
  name: string;
  /** The main category. */
  department: string;
  /** A group within the department, e.g. Liver function under Clinical Chemistry. */
  subcategory?: string;
  specimen_type: string;
  container: string;
  method?: string;
  tat_minutes: number;
  stat_tat_minutes?: number;
  /** technical: verification releases it; medical: a pathologist must authorize (AUT-005). */
  approval: 'technical' | 'medical';
  status: 'active' | 'inactive' | 'unavailable';
  instructions?: string;
  /** Sales tax in basis points (1700 = 17%); most medical tests are exempt (0). */
  tax_bp?: number;
  parameters: CatalogParameter[];
}

export type ResultType = 'numeric' | 'text' | 'coded' | 'calculated';

export interface CatalogParameter {
  code: string;
  name: string;
  type: ResultType;
  unit?: string;
  decimals?: number;
  /** calculated: arithmetic over other parameter codes of the same test. */
  formula?: string;
  /** calculated: the result is left empty unless this holds, e.g. "TG <= 400". */
  valid_when?: string;
  /** coded: the allowed values, and which of them are normal. */
  coded_values?: string[];
  normal_values?: string[];
  /** Values outside these are impossible and are blocked at entry (CAT-004). */
  abs_low?: number;
  abs_high?: number;
  /** Delta check against the patient's previous result (RES-005). */
  delta?: { abs?: number; pct?: number; window_days: number };
  intervals: ReferenceInterval[];
}

/**
 * One reference interval. Unset criteria match everyone; the most specific
 * match wins (CAT-003). Ages are in days: age_min_days <= age < age_max_days.
 * Normal is low <= value <= high; critical is value < crit_low or value > crit_high.
 */
export interface ReferenceInterval {
  sex?: 'M' | 'F';
  age_min_days?: number;
  age_max_days?: number;
  pregnant?: boolean;
  low?: number;
  high?: number;
  crit_low?: number;
  crit_high?: number;
  note?: string;
}

export interface CatalogPrice {
  kind: 'test' | 'profile';
  code: string;
  amount_minor: number;
  /** Branch-specific price; without it the price applies to every branch. */
  branch_code?: string;
  effective_from?: string;
  effective_to?: string;
}

/** A published catalog version as nodes and services use it. */
export interface CatalogSnapshot {
  id: string;
  number: number;
  published_at: string;
  doc: CatalogDoc;
}

const CODE = /^[A-Z0-9][A-Z0-9_-]{0,23}$/;

/** Returns every problem found; an empty list means the catalog can be published. */
export function validateCatalog(doc: CatalogDoc): string[] {
  const errors: string[] = [];
  const err = (m: string) => errors.push(m);
  if (!doc || typeof doc !== 'object') return ['catalog must be an object'];
  if (!/^[A-Z]{3}$/.test(doc.currency ?? '')) err('currency must be an ISO 4217 code');
  for (const k of ['departments', 'tests', 'profiles', 'prices'] as const) {
    if (!Array.isArray(doc[k])) return [...errors, `${k} must be an array`];
  }

  const departments = new Set<string>();
  for (const d of doc.departments) {
    if (!CODE.test(d.code ?? '')) err(`department code "${d.code}" is invalid`);
    if (departments.has(d.code)) err(`department ${d.code} is defined twice`);
    departments.add(d.code);
    if (!d.name) err(`department ${d.code} needs a name`);
  }

  const tests = new Set<string>();
  const parameterCodes = new Set<string>();
  for (const t of doc.tests) {
    const where = `test ${t.code}`;
    if (!CODE.test(t.code ?? '')) err(`test code "${t.code}" is invalid`);
    if (tests.has(t.code)) err(`${where} is defined twice`);
    tests.add(t.code);
    if (!t.name) err(`${where} needs a name`);
    if (!departments.has(t.department)) err(`${where}: unknown department ${t.department}`);
    if (t.subcategory !== undefined && (typeof t.subcategory !== 'string' || !t.subcategory.trim() || t.subcategory.length > 80)) err(`${where}: subcategory must be 1-80 characters`);
    if (!t.specimen_type || !t.container) err(`${where}: specimen_type and container are required`);
    if (!Number.isInteger(t.tat_minutes) || t.tat_minutes <= 0) err(`${where}: tat_minutes must be a positive integer`);
    if (t.stat_tat_minutes !== undefined && (!Number.isInteger(t.stat_tat_minutes) || t.stat_tat_minutes <= 0)) {
      err(`${where}: stat_tat_minutes must be a positive integer`);
    }
    if (t.tax_bp !== undefined && (!Number.isInteger(t.tax_bp) || t.tax_bp < 0 || t.tax_bp > 10_000)) err(`${where}: tax_bp must be 0-10000`);
    if (!['technical', 'medical'].includes(t.approval)) err(`${where}: approval must be technical or medical`);
    if (!['active', 'inactive', 'unavailable'].includes(t.status)) err(`${where}: invalid status`);
    if (!Array.isArray(t.parameters) || !t.parameters.length) {
      err(`${where} needs at least one parameter`);
      continue;
    }
    const local = new Set(t.parameters.map((p) => p.code));
    for (const p of t.parameters) {
      validateParameter(p, `${where} parameter ${p.code}`, local, err);
      if (parameterCodes.has(p.code)) err(`parameter code ${p.code} is used twice in the catalog`);
      parameterCodes.add(p.code);
    }
    checkFormulaCycles(t, err);
  }

  const profiles = new Set<string>();
  for (const p of doc.profiles) {
    if (!CODE.test(p.code ?? '')) err(`profile code "${p.code}" is invalid`);
    if (profiles.has(p.code) || tests.has(p.code)) err(`profile code ${p.code} clashes with another test or profile`);
    profiles.add(p.code);
    if (!Array.isArray(p.tests) || !p.tests.length) err(`profile ${p.code} needs tests`);
    for (const c of p.tests ?? []) if (!tests.has(c)) err(`profile ${p.code}: unknown test ${c}`);
  }

  for (const pr of doc.prices) {
    const known = pr.kind === 'test' ? tests : pr.kind === 'profile' ? profiles : null;
    if (!known?.has(pr.code)) err(`price for unknown ${pr.kind} ${pr.code}`);
    if (!Number.isSafeInteger(pr.amount_minor) || pr.amount_minor < 0) err(`price for ${pr.code}: amount_minor must be a non-negative integer`);
    for (const k of ['effective_from', 'effective_to'] as const) {
      if (pr[k] !== undefined && !Number.isFinite(Date.parse(pr[k]!))) err(`price for ${pr.code}: ${k} is not a date`);
    }
  }
  return errors;
}

function validateParameter(p: CatalogParameter, where: string, local: Set<string>, err: (m: string) => void) {
  if (!CODE.test(p.code ?? '')) err(`${where}: code is invalid`);
  if (!p.name) err(`${where}: name is required`);
  if (!['numeric', 'text', 'coded', 'calculated'].includes(p.type)) err(`${where}: unknown type ${p.type}`);
  if (p.decimals !== undefined && (!Number.isInteger(p.decimals) || p.decimals < 0 || p.decimals > 6)) err(`${where}: decimals must be 0-6`);
  if (p.abs_low !== undefined && p.abs_high !== undefined && p.abs_low > p.abs_high) err(`${where}: abs_low is above abs_high`);

  if (p.type === 'calculated') {
    for (const [field, src] of [['formula', p.formula], ['valid_when', p.valid_when]] as const) {
      if (field === 'formula' && !src) err(`${where}: formula is required`);
      if (!src) continue;
      try {
        for (const name of referencedNames(parseExpression(src))) {
          if (!local.has(name)) err(`${where}: ${field} refers to ${name}, which is not a parameter of this test`);
          if (name === p.code) err(`${where}: ${field} refers to itself`);
        }
      } catch (e) {
        err(`${where}: ${field} ${(e as ExpressionError).message}`);
      }
    }
  } else if (p.formula || p.valid_when) {
    err(`${where}: only calculated parameters have a formula`);
  }

  if (p.type === 'coded') {
    if (!p.coded_values?.length) err(`${where}: coded_values is required`);
    for (const v of p.normal_values ?? []) if (!p.coded_values?.includes(v)) err(`${where}: normal value ${v} is not one of coded_values`);
  }
  if (p.delta) {
    if (!(p.delta.window_days > 0)) err(`${where}: delta.window_days must be positive`);
    if (p.delta.abs === undefined && p.delta.pct === undefined) err(`${where}: delta needs abs or pct`);
  }

  if (!Array.isArray(p.intervals)) {
    err(`${where}: intervals must be an array`);
    return;
  }
  const numericLike = p.type === 'numeric' || p.type === 'calculated';
  if (!numericLike && p.intervals.length) err(`${where}: only numeric parameters have reference intervals`);
  for (const [i, r] of p.intervals.entries()) {
    const at = `${where} interval ${i + 1}`;
    if (r.sex !== undefined && r.sex !== 'M' && r.sex !== 'F') err(`${at}: sex must be M or F`);
    if (r.age_min_days !== undefined && r.age_max_days !== undefined && r.age_min_days >= r.age_max_days) err(`${at}: age_min_days must be below age_max_days`);
    for (const k of ['age_min_days', 'age_max_days'] as const) {
      if (r[k] !== undefined && (!Number.isInteger(r[k]) || r[k]! < 0)) err(`${at}: ${k} must be a non-negative integer`);
    }
    if (r.low !== undefined && r.high !== undefined && r.low > r.high) err(`${at}: low is above high`);
    if (r.crit_low !== undefined && r.low !== undefined && r.crit_low > r.low) err(`${at}: crit_low is above low`);
    if (r.crit_high !== undefined && r.high !== undefined && r.crit_high < r.high) err(`${at}: crit_high is below high`);
    if (r.low === undefined && r.high === undefined) err(`${at}: needs low and/or high`);
  }
  checkAmbiguousIntervals(p.intervals, where, err);
}

/**
 * Two intervals with the same criteria whose age ranges overlap would make the
 * choice depend on list order. That is a catalog error, not a tie to break.
 */
function checkAmbiguousIntervals(intervals: ReferenceInterval[], where: string, err: (m: string) => void) {
  for (let i = 0; i < intervals.length; i++) {
    for (let j = i + 1; j < intervals.length; j++) {
      const a = intervals[i];
      const b = intervals[j];
      if (a.sex !== b.sex || a.pregnant !== b.pregnant) continue;
      const aMin = a.age_min_days ?? 0;
      const bMin = b.age_min_days ?? 0;
      const aMax = a.age_max_days ?? Infinity;
      const bMax = b.age_max_days ?? Infinity;
      const sameShape = (a.age_min_days !== undefined || a.age_max_days !== undefined) === (b.age_min_days !== undefined || b.age_max_days !== undefined);
      if (sameShape && aMin < bMax && bMin < aMax) err(`${where}: intervals ${i + 1} and ${j + 1} overlap for the same patients`);
    }
  }
}

function checkFormulaCycles(t: CatalogTest, err: (m: string) => void) {
  const deps = new Map<string, string[]>();
  for (const p of t.parameters) {
    if (p.type !== 'calculated' || !p.formula) continue;
    try {
      deps.set(p.code, [...referencedNames(parseExpression(p.formula))]);
    } catch {
      /* reported elsewhere */
    }
  }
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (c: string): boolean => {
    if (state.get(c) === 'done') return false;
    if (state.get(c) === 'visiting') return true;
    state.set(c, 'visiting');
    const cyclic = (deps.get(c) ?? []).some(visit);
    state.set(c, 'done');
    return cyclic;
  };
  for (const c of deps.keys()) if (visit(c)) err(`test ${t.code}: calculated parameters depend on each other in a cycle`);
}

/** Calculated parameters in an order where every input comes first. */
export function calculationOrder(t: CatalogTest): CatalogParameter[] {
  const calc = t.parameters.filter((p) => p.type === 'calculated');
  const done = new Set(t.parameters.filter((p) => p.type !== 'calculated').map((p) => p.code));
  const out: CatalogParameter[] = [];
  while (out.length < calc.length) {
    const next = calc.find((p) => !out.includes(p) && [...referencedNames(parseExpression(p.formula!))].every((n) => done.has(n)));
    if (!next) break; // a cycle; validateCatalog rejects these
    out.push(next);
    done.add(next.code);
  }
  return out;
}

/** Price of a test or profile for a branch at a time; a branch-specific price beats the general one. */
export function priceOf(doc: CatalogDoc, kind: 'test' | 'profile', code: string, branchCode: string, at: Date): number | null {
  const t = at.getTime();
  const live = doc.prices.filter(
    (p) =>
      p.kind === kind && p.code === code &&
      (!p.effective_from || Date.parse(p.effective_from) <= t) &&
      (!p.effective_to || t < Date.parse(p.effective_to)) &&
      (!p.branch_code || p.branch_code === branchCode),
  );
  const pick = live.find((p) => p.branch_code === branchCode) ?? live.find((p) => !p.branch_code);
  return pick ? pick.amount_minor : null;
}
