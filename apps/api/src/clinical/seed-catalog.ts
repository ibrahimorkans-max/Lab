import { CatalogDoc } from './catalog';

/**
 * Starter catalog for a new lab (published as catalog version 1 at signup).
 *
 * CLINICAL NOTE: the reference intervals and critical limits below are common
 * textbook values for adults, included so a new lab can try the system. They are
 * NOT validated for any lab. Before clinical use each lab must verify or replace
 * them for its own analyzers, methods and population (ISO 15189 5.5.2), and set
 * its own critical-value policy.
 */
const D = 365; // days per year, for readable age limits
const ADULT = 18 * D;

export const SEED_CATALOG: CatalogDoc = {
  currency: 'PKR',
  departments: [
    { code: 'HEM', name: 'Haematology' },
    { code: 'CHEM', name: 'Clinical Chemistry' },
    { code: 'IMM', name: 'Immunology and Serology' },
  ],
  tests: [
    {
      code: 'CBC',
      name: 'Complete Blood Count',
      department: 'HEM',
      specimen_type: 'Whole blood',
      container: 'EDTA (lavender)',
      method: 'Automated haematology analyzer',
      tat_minutes: 120,
      stat_tat_minutes: 60,
      approval: 'medical',
      status: 'active',
      parameters: [
        {
          code: 'HGB', name: 'Haemoglobin', type: 'numeric', unit: 'g/dL', decimals: 1, abs_low: 0, abs_high: 30,
          delta: { abs: 2, window_days: 7 },
          intervals: [
            { age_min_days: 0, age_max_days: 30, low: 13.5, high: 22.0, crit_low: 9.5, crit_high: 23.0, note: 'Neonate' },
            { age_min_days: 180, age_max_days: 12 * D, low: 11.0, high: 14.5, crit_low: 7.0, crit_high: 20.0, note: 'Child 6 months to 12 years' },
            { sex: 'M', age_min_days: ADULT, low: 13.0, high: 17.0, crit_low: 7.0, crit_high: 20.0 },
            { sex: 'F', age_min_days: ADULT, low: 12.0, high: 15.0, crit_low: 7.0, crit_high: 20.0 },
            { sex: 'F', pregnant: true, low: 11.0, high: 14.0, crit_low: 7.0, crit_high: 20.0, note: 'Pregnancy' },
          ],
        },
        {
          code: 'RBC', name: 'Red cell count', type: 'numeric', unit: '10^12/L', decimals: 2, abs_low: 0, abs_high: 15,
          intervals: [
            { sex: 'M', age_min_days: ADULT, low: 4.5, high: 5.5 },
            { sex: 'F', age_min_days: ADULT, low: 3.8, high: 4.8 },
          ],
        },
        {
          code: 'HCT', name: 'Haematocrit', type: 'numeric', unit: '%', decimals: 1, abs_low: 0, abs_high: 90,
          intervals: [
            { sex: 'M', age_min_days: ADULT, low: 40.0, high: 50.0 },
            { sex: 'F', age_min_days: ADULT, low: 36.0, high: 46.0 },
          ],
        },
        {
          code: 'MCV', name: 'Mean cell volume', type: 'calculated', unit: 'fL', decimals: 1, formula: 'HCT / RBC * 10',
          intervals: [{ age_min_days: ADULT, low: 83.0, high: 101.0 }],
        },
        {
          code: 'MCH', name: 'Mean cell haemoglobin', type: 'calculated', unit: 'pg', decimals: 1, formula: 'HGB / RBC * 10',
          intervals: [{ age_min_days: ADULT, low: 27.0, high: 32.0 }],
        },
        {
          code: 'MCHC', name: 'Mean cell haemoglobin concentration', type: 'calculated', unit: 'g/dL', decimals: 1, formula: 'HGB / HCT * 100',
          intervals: [{ age_min_days: ADULT, low: 31.5, high: 34.5 }],
        },
        {
          code: 'WBC', name: 'White cell count', type: 'numeric', unit: '10^9/L', decimals: 1, abs_low: 0, abs_high: 500,
          intervals: [{ age_min_days: ADULT, low: 4.0, high: 10.0, crit_low: 2.0, crit_high: 30.0 }],
        },
        {
          code: 'PLT', name: 'Platelet count', type: 'numeric', unit: '10^9/L', decimals: 0, abs_low: 0, abs_high: 3000,
          intervals: [{ low: 150, high: 410, crit_low: 20, crit_high: 1000 }],
        },
      ],
    },
    {
      code: 'GLUF',
      name: 'Glucose, fasting',
      department: 'CHEM',
      specimen_type: 'Plasma',
      container: 'Fluoride oxalate (grey)',
      tat_minutes: 120,
      stat_tat_minutes: 30,
      approval: 'technical',
      status: 'active',
      instructions: 'Fast for 8 to 12 hours. Water is allowed.',
      parameters: [
        {
          code: 'GLU', name: 'Glucose (fasting)', type: 'numeric', unit: 'mg/dL', decimals: 0, abs_low: 0, abs_high: 2000,
          intervals: [{ low: 70, high: 99, crit_low: 45, crit_high: 500 }],
        },
      ],
    },
    {
      code: 'LIPID',
      name: 'Lipid Profile',
      department: 'CHEM',
      specimen_type: 'Serum',
      container: 'SST (gold)',
      tat_minutes: 240,
      approval: 'medical',
      status: 'active',
      instructions: 'Fast for 9 to 12 hours.',
      parameters: [
        { code: 'CHOL', name: 'Total cholesterol', type: 'numeric', unit: 'mg/dL', decimals: 0, abs_low: 0, abs_high: 2000, intervals: [{ high: 199, note: 'Desirable' }] },
        { code: 'TG', name: 'Triglycerides', type: 'numeric', unit: 'mg/dL', decimals: 0, abs_low: 0, abs_high: 10000, intervals: [{ high: 149, note: 'Normal' }] },
        {
          code: 'HDL', name: 'HDL cholesterol', type: 'numeric', unit: 'mg/dL', decimals: 0, abs_low: 0, abs_high: 300,
          intervals: [{ sex: 'M', low: 40 }, { sex: 'F', low: 50 }],
        },
        {
          code: 'LDL', name: 'LDL cholesterol (Friedewald)', type: 'calculated', unit: 'mg/dL', decimals: 0,
          formula: 'CHOL - HDL - TG / 5', valid_when: 'TG <= 400', intervals: [{ high: 99, note: 'Optimal' }],
        },
      ],
    },
    {
      code: 'RFT',
      name: 'Renal Function Tests',
      department: 'CHEM',
      specimen_type: 'Serum',
      container: 'SST (gold)',
      tat_minutes: 180,
      approval: 'technical',
      status: 'active',
      parameters: [
        { code: 'UREA', name: 'Urea', type: 'numeric', unit: 'mg/dL', decimals: 0, abs_low: 0, abs_high: 1000, intervals: [{ age_min_days: ADULT, low: 15, high: 45 }] },
        {
          code: 'CREA', name: 'Creatinine', type: 'numeric', unit: 'mg/dL', decimals: 2, abs_low: 0, abs_high: 40,
          delta: { pct: 50, window_days: 7 },
          intervals: [
            { sex: 'M', age_min_days: ADULT, low: 0.7, high: 1.3, crit_high: 10.0 },
            { sex: 'F', age_min_days: ADULT, low: 0.6, high: 1.1, crit_high: 10.0 },
          ],
        },
      ],
    },
    {
      code: 'ELEC',
      name: 'Serum Electrolytes',
      department: 'CHEM',
      specimen_type: 'Serum',
      container: 'SST (gold)',
      tat_minutes: 120,
      stat_tat_minutes: 30,
      approval: 'technical',
      status: 'active',
      parameters: [
        { code: 'NA', name: 'Sodium', type: 'numeric', unit: 'mmol/L', decimals: 0, abs_low: 80, abs_high: 200, intervals: [{ low: 135, high: 145, crit_low: 120, crit_high: 160 }] },
        {
          code: 'K', name: 'Potassium', type: 'numeric', unit: 'mmol/L', decimals: 1, abs_low: 0.5, abs_high: 15,
          delta: { abs: 1.0, window_days: 3 },
          intervals: [{ low: 3.5, high: 5.1, crit_low: 2.8, crit_high: 6.2 }],
        },
        { code: 'CL', name: 'Chloride', type: 'numeric', unit: 'mmol/L', decimals: 0, abs_low: 50, abs_high: 150, intervals: [{ low: 98, high: 107 }] },
      ],
    },
    {
      code: 'LFT',
      name: 'Liver Function Tests',
      department: 'CHEM',
      specimen_type: 'Serum',
      container: 'SST (gold)',
      tat_minutes: 240,
      approval: 'medical',
      status: 'active',
      parameters: [
        { code: 'TBIL', name: 'Bilirubin, total', type: 'numeric', unit: 'mg/dL', decimals: 1, abs_low: 0, abs_high: 50, intervals: [{ age_min_days: ADULT, low: 0.1, high: 1.2 }] },
        {
          code: 'ALT', name: 'Alanine aminotransferase', type: 'numeric', unit: 'U/L', decimals: 0, abs_low: 0, abs_high: 20000,
          intervals: [{ sex: 'M', age_min_days: ADULT, high: 41 }, { sex: 'F', age_min_days: ADULT, high: 33 }],
        },
        { code: 'AST', name: 'Aspartate aminotransferase', type: 'numeric', unit: 'U/L', decimals: 0, abs_low: 0, abs_high: 20000, intervals: [{ age_min_days: ADULT, high: 40 }] },
        { code: 'ALP', name: 'Alkaline phosphatase', type: 'numeric', unit: 'U/L', decimals: 0, abs_low: 0, abs_high: 10000, intervals: [{ age_min_days: ADULT, low: 40, high: 129 }] },
        { code: 'ALB', name: 'Albumin', type: 'numeric', unit: 'g/dL', decimals: 1, abs_low: 0, abs_high: 10, intervals: [{ age_min_days: ADULT, low: 3.5, high: 5.2 }] },
      ],
    },
    {
      code: 'TSH',
      name: 'Thyroid Stimulating Hormone',
      department: 'IMM',
      specimen_type: 'Serum',
      container: 'SST (gold)',
      method: 'Immunoassay',
      tat_minutes: 360,
      approval: 'medical',
      status: 'active',
      parameters: [
        {
          code: 'TSHV', name: 'TSH', type: 'numeric', unit: 'µIU/mL', decimals: 2, abs_low: 0, abs_high: 500,
          intervals: [
            { age_min_days: ADULT, low: 0.27, high: 4.2 },
            { sex: 'F', pregnant: true, low: 0.1, high: 2.5, note: 'Pregnancy, first trimester' },
          ],
        },
      ],
    },
    {
      code: 'HBA1C',
      name: 'Glycated Haemoglobin (HbA1c)',
      department: 'CHEM',
      specimen_type: 'Whole blood',
      container: 'EDTA (lavender)',
      tat_minutes: 360,
      approval: 'technical',
      status: 'active',
      parameters: [
        { code: 'A1C', name: 'HbA1c', type: 'numeric', unit: '%', decimals: 1, abs_low: 2, abs_high: 20, intervals: [{ high: 5.6, note: 'Non-diabetic' }] },
      ],
    },
    {
      code: 'UPT',
      name: 'Urine Pregnancy Test',
      department: 'IMM',
      specimen_type: 'Urine',
      container: 'Sterile urine container',
      tat_minutes: 60,
      approval: 'technical',
      status: 'active',
      parameters: [
        { code: 'HCGU', name: 'hCG (urine)', type: 'coded', coded_values: ['Negative', 'Positive', 'Invalid'], normal_values: ['Negative'], intervals: [] },
      ],
    },
  ],
  profiles: [
    { code: 'EXEC', name: 'Executive Health Check', tests: ['CBC', 'GLUF', 'LIPID', 'RFT', 'LFT'] },
    { code: 'DIAB', name: 'Diabetes Panel', tests: ['GLUF', 'HBA1C', 'LIPID'] },
  ],
  prices: [
    { kind: 'test', code: 'CBC', amount_minor: 80000 },
    { kind: 'test', code: 'GLUF', amount_minor: 30000 },
    { kind: 'test', code: 'LIPID', amount_minor: 150000 },
    { kind: 'test', code: 'RFT', amount_minor: 90000 },
    { kind: 'test', code: 'ELEC', amount_minor: 120000 },
    { kind: 'test', code: 'LFT', amount_minor: 140000 },
    { kind: 'test', code: 'TSH', amount_minor: 160000 },
    { kind: 'test', code: 'HBA1C', amount_minor: 180000 },
    { kind: 'test', code: 'UPT', amount_minor: 40000 },
    { kind: 'profile', code: 'EXEC', amount_minor: 400000 },
    { kind: 'profile', code: 'DIAB', amount_minor: 300000 },
  ],
};
