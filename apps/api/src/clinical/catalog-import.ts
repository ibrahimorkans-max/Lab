import ExcelJS from 'exceljs';
import { CatalogDoc, CatalogParameter, CatalogTest, ReferenceInterval, ResultType, validateCatalog } from './catalog';

/**
 * CAT-009: the whole test catalog as a spreadsheet. One row per parameter
 * interval; rows of the same test (and of the same parameter) continue it, so a
 * lab can keep its tests in Excel and load them in one step. Departments are the
 * main categories; `subcategory` groups tests within one.
 */
export const TEST_COLUMNS: [key: string, help: string][] = [
  ['category', 'Main category (department), e.g. Clinical Chemistry. Required on the first row of a test.'],
  ['category_code', 'Short code for the category, e.g. CHEM. Made from the name when empty.'],
  ['subcategory', 'Group within the category, e.g. Liver function.'],
  ['test_code', 'Test code, e.g. LFT. Required on every row. Rows with the same code belong to one test.'],
  ['test_name', 'Test name as ordered and printed.'],
  ['sample_type', 'e.g. Serum, Whole blood, Urine.'],
  ['container', 'Tube or container, e.g. SST (gold).'],
  ['method', 'Optional, printed on the report.'],
  ['tat_hours', 'Turnaround time in hours (default 24).'],
  ['stat_tat_hours', 'Turnaround for STAT orders, in hours (optional).'],
  ['release', '"medical" (pathologist authorizes) or "technical" (released by verification). Default medical.'],
  ['status', 'active, inactive or unavailable. Default active.'],
  ['price', 'Price in the catalog currency, e.g. 1500 or 1500.50.'],
  ['tax_percent', 'Sales tax percent, e.g. 0 or 17.'],
  ['instructions', 'Patient preparation, e.g. Fast for 8 to 12 hours.'],
  ['parameter_code', 'Parameter code, unique in the whole catalog, e.g. ALT. Empty: the test code is used (single-result tests).'],
  ['parameter_name', 'e.g. Alanine aminotransferase (ALT).'],
  ['result_type', 'number, text, choice or calculated. Default number.'],
  ['unit', 'e.g. U/L, mg/dL.'],
  ['decimals', 'Decimals to print.'],
  ['choices', 'For choice results: the allowed values separated by |, e.g. Negative|Positive.'],
  ['normal_choices', 'Which of the choices are normal, separated by |.'],
  ['formula', 'For calculated results, e.g. CHOL - HDL - TG / 5.'],
  ['valid_when', 'For calculated results: leave empty unless this holds, e.g. TG <= 400.'],
  ['impossible_below', 'Values below this are refused at entry.'],
  ['impossible_above', 'Values above this are refused at entry.'],
  ['delta_abs', 'Delta check: flag a change from the previous result larger than this (in the unit).'],
  ['delta_percent', 'Delta check: flag a change larger than this percent.'],
  ['delta_days', 'Delta check: compare with results from the last this many days (default 30).'],
  ['sex', 'Reference interval for M, F or empty (both).'],
  ['age_from_years', 'Interval applies from this age (years, decimals allowed).'],
  ['age_to_years', 'Interval applies below this age.'],
  ['pregnant', 'yes for an interval in pregnancy.'],
  ['low', 'Normal low.'],
  ['high', 'Normal high.'],
  ['critical_low', 'Critical (call-back) below this.'],
  ['critical_high', 'Critical (call-back) above this.'],
  ['interval_note', 'Printed under the interval, e.g. Adult.'],
];

export const PANEL_COLUMNS: [string, string][] = [
  ['panel_code', 'Panel (profile) code, e.g. EXEC.'],
  ['panel_name', 'e.g. Executive Health Check.'],
  ['tests', 'Test codes in the panel, separated by commas.'],
  ['price', 'Panel price (optional; otherwise the sum of its tests).'],
];

export type Row = Record<string, string>;

export interface ImportProblem {
  sheet: string;
  row: number;
  message: string;
}

export interface ImportResult {
  doc: CatalogDoc;
  problems: ImportProblem[];
  /** Whole-catalog checks after merging (same as publishing would run). */
  catalog_errors: string[];
  summary: { categories: number; subcategories: number; tests: number; parameters: number; intervals: number; panels: number; prices: number; new_tests: number; replaced_tests: number };
}

// ------------------------------------------------------------------ reading files

const normKey = (k: string) => String(k ?? '').trim().toLowerCase().replace(/[\s\-/]+/g, '_').replace(/[^a-z0-9_]/g, '');

/** RFC 4180 CSV, with a header row. Accepts a UTF-8 BOM, ; or , as separator, and quoted fields with new lines. */
export function parseCsv(text: string): Row[] {
  const src = text.replace(/^﻿/, '');
  const firstLine = src.slice(0, src.indexOf('\n') >= 0 ? src.indexOf('\n') : undefined);
  const sep = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  const records: string[][] = [];
  let field = '';
  let rec: string[] = [];
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) { rec.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      rec.push(field); field = '';
      if (rec.some((x) => x.trim() !== '')) records.push(rec);
      rec = [];
    } else field += c;
  }
  rec.push(field);
  if (rec.some((x) => x.trim() !== '')) records.push(rec);
  const [head, ...body] = records;
  if (!head) return [];
  const keys = head.map(normKey);
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? '').trim()])));
}

function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    if ('richText' in v) return v.richText.map((t) => t.text).join('');
    if ('result' in v) return cellText(v.result as ExcelJS.CellValue);
    if ('text' in v) return String(v.text);
    if (v instanceof Date) return v.toISOString().slice(0, 10);
  }
  return String(v).trim();
}

function sheetRows(ws: ExcelJS.Worksheet | undefined): Row[] {
  if (!ws) return [];
  const out: Row[] = [];
  let keys: string[] = [];
  ws.eachRow({ includeEmpty: false }, (row, n) => {
    const values = (row.values as ExcelJS.CellValue[]).slice(1).map(cellText);
    if (n === 1 || !keys.length) {
      keys = values.map(normKey);
      return;
    }
    if (values.every((v) => v === '')) return;
    out.push(Object.fromEntries(keys.map((k, i) => [k, values[i] ?? ''])));
  });
  return out;
}

/** Reads an .xlsx (sheets "Tests" and optional "Panels") or a .csv (tests; rows with kind=panel are panels). */
export async function readUpload(filename: string, data: Buffer): Promise<{ tests: Row[]; panels: Row[] }> {
  if (/\.xlsx$/i.test(filename) || data.subarray(0, 2).toString('latin1') === 'PK') {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(data as unknown as ArrayBuffer);
    const find = (name: string) => wb.worksheets.find((w) => w.name.trim().toLowerCase() === name);
    return { tests: sheetRows(find('tests') ?? wb.worksheets[0]), panels: sheetRows(find('panels')) };
  }
  const rows = parseCsv(data.toString('utf8'));
  return {
    tests: rows.filter((r) => (r.kind || 'test').toLowerCase() !== 'panel'),
    panels: rows.filter((r) => (r.kind || '').toLowerCase() === 'panel').map((r) => ({ panel_code: r.panel_code || r.test_code, panel_name: r.panel_name || r.test_name, tests: r.tests || r.panel_tests || '', price: r.price })),
  };
}

// ------------------------------------------------------------------ building the catalog

const num = (v: string | undefined) => (v === undefined || v.trim() === '' ? undefined : Number(v.replace(/,/g, '')));
const codeOf = (name: string) => name.toUpperCase().replace(/&/g, 'AND').replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'GEN';
const RESULT: Record<string, ResultType> = { number: 'numeric', numeric: 'numeric', text: 'text', choice: 'coded', coded: 'coded', calculated: 'calculated', formula: 'calculated' };
const split = (v: string | undefined) => (v ?? '').split(/[|,]/).map((x) => x.trim()).filter(Boolean);
const yes = (v: string | undefined) => /^(y|yes|true|1)$/i.test((v ?? '').trim());

/**
 * Builds the catalog the file describes. `merge` keeps everything not in the
 * file (a test in the file replaces the test with that code); `replace` keeps
 * only the file's tests, panels and prices.
 */
export function buildCatalog(base: CatalogDoc, tests: Row[], panels: Row[], mode: 'merge' | 'replace'): ImportResult {
  const problems: ImportProblem[] = [];
  const departments = new Map<string, { code: string; name: string }>((mode === 'merge' ? base.departments : []).map((d) => [d.code, { ...d }]));
  const deptByName = new Map([...departments.values()].map((d) => [d.name.toLowerCase(), d.code]));
  const imported = new Map<string, CatalogTest>();
  const prices = new Map<string, number>(); // `${kind}:${code}` -> minor units
  let intervals = 0;
  let current: CatalogTest | null = null;
  let param: CatalogParameter | null = null;

  tests.forEach((r, i) => {
    const row = i + 2; // the header is row 1
    const bad = (message: string) => problems.push({ sheet: 'Tests', row, message });
    const code = (r.test_code ?? '').trim().toUpperCase();
    if (!code) return bad('test_code is empty');
    let t = imported.get(code);
    if (!t) {
      const catName = (r.category ?? '').trim();
      let catCode = (r.category_code ?? '').trim().toUpperCase() || (catName ? deptByName.get(catName.toLowerCase()) ?? codeOf(catName) : '');
      if (!catCode) return bad(`${code}: category is empty`);
      if (!departments.has(catCode)) {
        if (!catName) return bad(`${code}: unknown category code ${catCode}; give its name in "category"`);
        departments.set(catCode, { code: catCode, name: catName });
        deptByName.set(catName.toLowerCase(), catCode);
      } else if (catName) departments.get(catCode)!.name = catName;
      if (!r.test_name?.trim()) return bad(`${code}: test_name is empty`);
      const release = (r.release ?? '').trim().toLowerCase();
      const tat = num(r.tat_hours) ?? 24;
      t = {
        code, name: r.test_name.trim(), department: catCode, specimen_type: r.sample_type?.trim() || 'Serum', container: r.container?.trim() || 'SST (gold)',
        tat_minutes: Math.max(1, Math.round(tat * 60)), approval: release.startsWith('tech') || release.startsWith('verif') ? 'technical' : 'medical',
        status: (['active', 'inactive', 'unavailable'].includes((r.status ?? '').toLowerCase()) ? r.status.toLowerCase() : 'active') as CatalogTest['status'],
        parameters: [],
        ...(r.subcategory?.trim() ? { subcategory: r.subcategory.trim() } : {}),
        ...(r.method?.trim() ? { method: r.method.trim() } : {}),
        ...(num(r.stat_tat_hours) !== undefined ? { stat_tat_minutes: Math.max(1, Math.round(num(r.stat_tat_hours)! * 60)) } : {}),
        ...(r.instructions?.trim() ? { instructions: r.instructions.trim() } : {}),
        ...(num(r.tax_percent) !== undefined ? { tax_bp: Math.round(num(r.tax_percent)! * 100) } : {}),
      };
      if (Number.isNaN(t.tat_minutes)) bad(`${code}: tat_hours is not a number`);
      imported.set(code, t);
      param = null;
    }
    if (current !== t) {
      current = t;
      param = null;
    }
    if (r.price?.trim()) {
      const p = num(r.price);
      if (p === undefined || Number.isNaN(p) || p < 0) bad(`${code}: price "${r.price}" is not an amount`);
      else prices.set(`test:${code}`, Math.round(p * 100));
    }

    const pcode = ((r.parameter_code ?? '').trim() || code).toUpperCase();
    let p: CatalogParameter | undefined = t.parameters.find((x) => x.code === pcode);
    if (!p) {
      const type = RESULT[(r.result_type ?? '').trim().toLowerCase() || 'number'];
      if (!type) return bad(`${code}: result_type "${r.result_type}" is not number, text, choice or calculated`);
      p = { code: pcode, name: r.parameter_name?.trim() || t.name, type, intervals: [] };
      if (r.unit?.trim()) p.unit = r.unit.trim();
      if (num(r.decimals) !== undefined) p.decimals = num(r.decimals);
      if (type === 'coded') {
        p.coded_values = split(r.choices);
        p.normal_values = split(r.normal_choices);
      }
      if (type === 'calculated' && r.formula?.trim()) p.formula = r.formula.trim();
      if (type === 'calculated' && r.valid_when?.trim()) p.valid_when = r.valid_when.trim();
      if (num(r.impossible_below) !== undefined) p.abs_low = num(r.impossible_below);
      if (num(r.impossible_above) !== undefined) p.abs_high = num(r.impossible_above);
      if (num(r.delta_abs) !== undefined || num(r.delta_percent) !== undefined) {
        p.delta = { window_days: num(r.delta_days) ?? 30, ...(num(r.delta_abs) !== undefined ? { abs: num(r.delta_abs) } : {}), ...(num(r.delta_percent) !== undefined ? { pct: num(r.delta_percent) } : {}) };
      }
      t.parameters.push(p);
    }
    param = p;
    const iv: ReferenceInterval = {};
    const sex = (r.sex ?? '').trim().toUpperCase();
    if (sex === 'M' || sex === 'F') iv.sex = sex;
    else if (sex && !['ANY', 'BOTH', 'ALL'].includes(sex)) bad(`${code}/${pcode}: sex must be M, F or empty`);
    const af = num(r.age_from_years);
    const at = num(r.age_to_years);
    if (af !== undefined) iv.age_min_days = Math.round(af * 365.25);
    if (at !== undefined) iv.age_max_days = Math.round(at * 365.25);
    if (yes(r.pregnant)) iv.pregnant = true;
    for (const [k, col] of [['low', 'low'], ['high', 'high'], ['crit_low', 'critical_low'], ['crit_high', 'critical_high']] as const) {
      const v = num(r[col]);
      if (v !== undefined) {
        if (Number.isNaN(v)) bad(`${code}/${pcode}: ${col} "${r[col]}" is not a number`);
        else iv[k] = v;
      }
    }
    if (r.interval_note?.trim()) iv.note = r.interval_note.trim();
    if (Object.keys(iv).length && param) {
      if (param.type !== 'numeric' && param.type !== 'calculated') {
        // Text and choice results have no ranges: a note alone is ignored, numbers are a mistake.
        if (['low', 'high', 'crit_low', 'crit_high'].some((k) => k in iv)) bad(`${code}/${pcode}: only number results have reference ranges`);
      } else {
        param.intervals.push(iv);
        intervals++;
      }
    }
  });

  // Panels
  const profiles = new Map((mode === 'merge' ? base.profiles : []).map((p) => [p.code, p]));
  panels.forEach((r, i) => {
    const code = (r.panel_code ?? '').trim().toUpperCase();
    if (!code) return problems.push({ sheet: 'Panels', row: i + 2, message: 'panel_code is empty' });
    profiles.set(code, { code, name: r.panel_name?.trim() || code, tests: split(r.tests).map((c) => c.toUpperCase()) });
    if (r.price?.trim()) {
      const p = num(r.price);
      if (p === undefined || Number.isNaN(p)) problems.push({ sheet: 'Panels', row: i + 2, message: `${code}: price is not an amount` });
      else prices.set(`profile:${code}`, Math.round(p * 100));
    }
  });

  const keptTests = mode === 'merge' ? base.tests.filter((t) => !imported.has(t.code)) : [];
  const replaced = mode === 'merge' ? base.tests.filter((t) => imported.has(t.code)).length : 0;
  const keptPrices = mode === 'merge' ? base.prices.filter((p) => !(prices.has(`${p.kind}:${p.code}`) && !p.branch_code)) : [];
  const doc: CatalogDoc = {
    currency: base.currency,
    departments: [...departments.values()],
    tests: [...keptTests, ...imported.values()],
    profiles: [...profiles.values()],
    prices: [...keptPrices, ...[...prices].map(([k, amount]) => {
      const [kind, code] = k.split(':');
      return { kind: kind as 'test' | 'profile', code, amount_minor: amount };
    })],
  };
  const subs = new Set(doc.tests.map((t) => `${t.department}/${t.subcategory ?? ''}`).filter((s) => !s.endsWith('/')));
  return {
    doc, problems, catalog_errors: validateCatalog(doc),
    summary: {
      categories: doc.departments.length, subcategories: subs.size, tests: doc.tests.length, parameters: doc.tests.reduce((s, t) => s + t.parameters.length, 0),
      intervals, panels: doc.profiles.length, prices: doc.prices.length, new_tests: imported.size - replaced, replaced_tests: replaced,
    },
  };
}

// ------------------------------------------------------------------ writing files

/** The catalog as rows, the same shape the import reads. */
export function catalogRows(doc: CatalogDoc): { tests: Row[]; panels: Row[] } {
  const dept = new Map(doc.departments.map((d) => [d.code, d.name]));
  const price = (kind: string, code: string) => doc.prices.find((p) => p.kind === kind && p.code === code && !p.branch_code)?.amount_minor;
  const TYPE: Record<string, string> = { numeric: 'number', text: 'text', coded: 'choice', calculated: 'calculated' };
  const years = (d?: number) => (d === undefined ? '' : String(Math.round((d / 365.25) * 10000) / 10000));
  const s = (v: unknown) => (v === undefined || v === null ? '' : String(v));
  const tests: Row[] = [];
  for (const t of doc.tests) {
    let firstOfTest = true;
    for (const p of t.parameters) {
      const ivs = p.intervals.length ? p.intervals : [{} as ReferenceInterval];
      ivs.forEach((iv, k) => {
        const pr = firstOfTest ? price('test', t.code) : undefined;
        tests.push({
          category: firstOfTest ? dept.get(t.department) ?? t.department : '', category_code: firstOfTest ? t.department : '', subcategory: firstOfTest ? s(t.subcategory) : '',
          test_code: t.code, test_name: firstOfTest ? t.name : '', sample_type: firstOfTest ? t.specimen_type : '', container: firstOfTest ? t.container : '',
          method: firstOfTest ? s(t.method) : '', tat_hours: firstOfTest ? s(Math.round((t.tat_minutes / 60) * 100) / 100) : '',
          stat_tat_hours: firstOfTest && t.stat_tat_minutes ? s(Math.round((t.stat_tat_minutes / 60) * 100) / 100) : '',
          release: firstOfTest ? t.approval : '', status: firstOfTest ? t.status : '', price: pr !== undefined ? s(pr / 100) : '',
          tax_percent: firstOfTest && t.tax_bp !== undefined ? s(t.tax_bp / 100) : '', instructions: firstOfTest ? s(t.instructions) : '',
          parameter_code: p.code, parameter_name: k === 0 ? p.name : '', result_type: k === 0 ? TYPE[p.type] : '', unit: k === 0 ? s(p.unit) : '',
          decimals: k === 0 ? s(p.decimals) : '', choices: k === 0 ? (p.coded_values ?? []).join('|') : '', normal_choices: k === 0 ? (p.normal_values ?? []).join('|') : '',
          formula: k === 0 ? s(p.formula) : '', valid_when: k === 0 ? s(p.valid_when) : '', impossible_below: k === 0 ? s(p.abs_low) : '', impossible_above: k === 0 ? s(p.abs_high) : '',
          delta_abs: k === 0 ? s(p.delta?.abs) : '', delta_percent: k === 0 ? s(p.delta?.pct) : '', delta_days: k === 0 && p.delta ? s(p.delta.window_days) : '',
          sex: s(iv.sex), age_from_years: years(iv.age_min_days), age_to_years: years(iv.age_max_days), pregnant: iv.pregnant ? 'yes' : '',
          low: s(iv.low), high: s(iv.high), critical_low: s(iv.crit_low), critical_high: s(iv.crit_high), interval_note: s(iv.note),
        });
        firstOfTest = false;
      });
    }
  }
  const panels = doc.profiles.map((p) => ({ panel_code: p.code, panel_name: p.name, tests: p.tests.join(', '), price: s(price('profile', p.code) !== undefined ? price('profile', p.code)! / 100 : '') }));
  return { tests, panels };
}

export async function catalogWorkbook(doc: CatalogDoc, title = 'Test catalog'): Promise<Buffer> {
  const { tests, panels } = catalogRows(doc);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'LIMS';
  const add = (name: string, cols: [string, string][], rows: Row[]) => {
    const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = cols.map(([key]) => ({ header: key, key, width: Math.max(10, Math.min(36, key.length + 4)) }));
    ws.getRow(1).font = { bold: true };
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8F0FB' } };
    cols.forEach(([, help], i) => (ws.getRow(1).getCell(i + 1).note = help));
    for (const r of rows) ws.addRow(r);
  };
  add('Tests', TEST_COLUMNS, tests);
  add('Panels', PANEL_COLUMNS, panels);
  const help = wb.addWorksheet('How to fill');
  help.columns = [{ header: 'Column', key: 'c', width: 22 }, { header: title, key: 'h', width: 110 }];
  help.getRow(1).font = { bold: true };
  help.addRow({ c: '', h: 'One row per reference interval. Rows with the same test_code continue that test; rows with the same parameter_code add intervals to it.' });
  help.addRow({ c: '', h: 'Reference intervals are examples to check against your own methods and population before clinical use.' });
  help.addRow({});
  for (const [c, h] of [...TEST_COLUMNS, ...PANEL_COLUMNS.map(([c2, h2]) => [`Panels: ${c2}`, h2] as [string, string])]) help.addRow({ c, h });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export function catalogCsv(doc: CatalogDoc): string {
  const { tests, panels } = catalogRows(doc);
  const keys = ['kind', ...TEST_COLUMNS.map(([k]) => k), 'tests'];
  const q = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const lines = [keys.join(',')];
  for (const r of tests) lines.push(keys.map((k) => q(k === 'kind' ? 'test' : r[k] ?? '')).join(','));
  for (const p of panels) lines.push(keys.map((k) => q(k === 'kind' ? 'panel' : k === 'test_code' ? p.panel_code : k === 'test_name' ? p.panel_name : k === 'price' ? p.price : k === 'tests' ? p.tests : '')).join(','));
  return `﻿${lines.join('\r\n')}\r\n`;
}
