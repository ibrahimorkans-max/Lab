import { CatalogDoc, CatalogParameter, CatalogTest, ReferenceInterval } from './catalog';
import { SEED_CATALOG } from './seed-catalog';

/**
 * A broad starter catalog a lab can download as a spreadsheet, edit and import
 * (CAT-009): the seed catalog plus common tests of every department, grouped in
 * subcategories. Reference intervals are typical adult values from common
 * references; every lab must check them against its own methods and population
 * before clinical use. Prices are placeholders.
 */
const A = 18 * 365.25; // adult from 18 years
const iv = (low?: number, high?: number, o: Partial<ReferenceInterval> = {}): ReferenceInterval => ({ ...(low !== undefined ? { low } : {}), ...(high !== undefined ? { high } : {}), ...o });
const men = (low?: number, high?: number, o: Partial<ReferenceInterval> = {}) => iv(low, high, { sex: 'M', age_min_days: Math.round(A), ...o });
const women = (low?: number, high?: number, o: Partial<ReferenceInterval> = {}) => iv(low, high, { sex: 'F', age_min_days: Math.round(A), ...o });
const n = (code: string, name: string, unit: string, decimals: number, intervals: ReferenceInterval[] = [], o: Partial<CatalogParameter> = {}): CatalogParameter =>
  ({ code, name, type: 'numeric', ...(unit ? { unit } : {}), decimals, intervals, ...o });
const txt = (code: string, name: string): CatalogParameter => ({ code, name, type: 'text', intervals: [] });
const ch = (code: string, name: string, values: string[], normal: string[]): CatalogParameter => ({ code, name, type: 'coded', coded_values: values, normal_values: normal, intervals: [] });
const posneg = (code: string, name: string) => ch(code, name, ['Negative', 'Positive'], ['Negative']);
const reactive = (code: string, name: string) => ch(code, name, ['Non-reactive', 'Reactive'], ['Non-reactive']);

interface T { t: Omit<CatalogTest, 'status' | 'approval' | 'tat_minutes'> & Partial<Pick<CatalogTest, 'approval' | 'tat_minutes'>>; price: number }
const test = (dept: string, sub: string, code: string, name: string, specimen: string, container: string, parameters: CatalogParameter[], price: number, o: Partial<CatalogTest> = {}): T =>
  ({ t: { code, name, department: dept, subcategory: sub, specimen_type: specimen, container, parameters, ...o }, price });

const SERUM = ['Serum', 'SST (gold)'] as const;
const EDTA = ['Whole blood', 'EDTA (lavender)'] as const;
const CITRATE = ['Plasma', 'Sodium citrate (light blue)'] as const;
const URINE = ['Urine', 'Sterile urine container'] as const;
const H = (h: number) => h * 60;

const EXTRA: T[] = [
  // ---------------------------------------------------------------- Haematology
  test('HEM', 'Blood counts', 'ESR', 'Erythrocyte Sedimentation Rate', ...EDTA, [n('ESRV', 'ESR (Westergren)', 'mm/hr', 0, [men(0, 15), women(0, 20)])], 30000, { approval: 'technical', tat_minutes: H(4) }),
  test('HEM', 'Blood counts', 'RETIC', 'Reticulocyte Count', ...EDTA, [n('RETV', 'Reticulocytes', '%', 1, [iv(0.5, 2.5)])], 50000, { tat_minutes: H(6) }),
  test('HEM', 'Blood counts', 'DLC', 'Differential Leucocyte Count', ...EDTA, [
    n('NEUT', 'Neutrophils', '%', 0, [iv(40, 75)]), n('LYMPH', 'Lymphocytes', '%', 0, [iv(20, 45)]), n('MONO', 'Monocytes', '%', 0, [iv(2, 10)]),
    n('EOS', 'Eosinophils', '%', 0, [iv(1, 6)]), n('BASO', 'Basophils', '%', 0, [iv(0, 1)]),
  ], 30000, { tat_minutes: H(4) }),
  test('HEM', 'Blood counts', 'PBF', 'Peripheral Blood Film', ...EDTA, [txt('PBFR', 'Film report')], 60000, { tat_minutes: H(24) }),
  test('HEM', 'Coagulation', 'PT', 'Prothrombin Time / INR', ...CITRATE, [
    n('PTS', 'Prothrombin time', 's', 1, [iv(11, 13.5)]), n('INRV', 'INR', '', 2, [iv(0.8, 1.2, { crit_high: 5 })]),
  ], 70000, { tat_minutes: H(3), stat_tat_minutes: 60 }),
  test('HEM', 'Coagulation', 'APTT', 'Activated Partial Thromboplastin Time', ...CITRATE, [n('APTTS', 'APTT', 's', 1, [iv(25, 35, { crit_high: 100 })])], 70000, { tat_minutes: H(3) }),
  test('HEM', 'Coagulation', 'DDIM', 'D-Dimer', ...CITRATE, [n('DDIMV', 'D-dimer', 'mg/L FEU', 2, [iv(undefined, 0.5)])], 250000, { tat_minutes: H(4) }),
  test('HEM', 'Coagulation', 'FIBR', 'Fibrinogen', ...CITRATE, [n('FIBV', 'Fibrinogen', 'g/L', 2, [iv(2, 4, { crit_low: 1 })])], 150000, { tat_minutes: H(6) }),
  test('HEM', 'Blood bank', 'ABORH', 'Blood Group and Rh', ...EDTA, [ch('ABORHV', 'Blood group', ['A Positive', 'A Negative', 'B Positive', 'B Negative', 'AB Positive', 'AB Negative', 'O Positive', 'O Negative'], ['A Positive', 'A Negative', 'B Positive', 'B Negative', 'AB Positive', 'AB Negative', 'O Positive', 'O Negative'])], 30000, { approval: 'technical', tat_minutes: H(2) }),
  test('HEM', 'Blood bank', 'DCT', 'Direct Coombs Test', ...EDTA, [posneg('DCTV', 'Direct antiglobulin test')], 80000, { tat_minutes: H(6) }),

  // ---------------------------------------------------------------- Clinical chemistry
  test('CHEM', 'Diabetes', 'GLUR', 'Glucose, random', 'Plasma', 'Fluoride oxalate (grey)', [n('GLURV', 'Glucose, random', 'mg/dL', 0, [iv(70, 140, { crit_low: 40, crit_high: 500 })])], 20000, { approval: 'technical', tat_minutes: H(2) }),
  test('CHEM', 'Diabetes', 'GLUPP', 'Glucose, 2 hours after meal', 'Plasma', 'Fluoride oxalate (grey)', [n('GLUPPV', 'Glucose, post-prandial', 'mg/dL', 0, [iv(70, 140, { crit_low: 40, crit_high: 500 })])], 20000, { approval: 'technical', tat_minutes: H(2), instructions: 'Give the sample 2 hours after starting a meal.' }),
  test('CHEM', 'Kidney function', 'UA', 'Uric Acid', ...SERUM, [n('UAV', 'Uric acid', 'mg/dL', 1, [men(3.4, 7.0), women(2.4, 6.0)])], 40000, { approval: 'technical', tat_minutes: H(4) }),
  test('CHEM', 'Kidney function', 'UMALB', 'Urine Microalbumin', ...URINE, [n('UMALBV', 'Microalbumin', 'mg/L', 1, [iv(undefined, 30)])], 120000, { tat_minutes: H(6) }),
  test('CHEM', 'Liver function', 'GGT', 'Gamma-Glutamyl Transferase', ...SERUM, [n('GGTV', 'GGT', 'U/L', 0, [men(8, 61), women(5, 36)])], 50000, { approval: 'technical', tat_minutes: H(4) }),
  test('CHEM', 'Liver function', 'DBIL', 'Bilirubin, direct', ...SERUM, [n('DBILV', 'Direct bilirubin', 'mg/dL', 2, [iv(0, 0.3)])], 30000, { approval: 'technical', tat_minutes: H(4) }),
  test('CHEM', 'Liver function', 'TPROT', 'Total Protein', ...SERUM, [n('TPV', 'Total protein', 'g/dL', 1, [iv(6.4, 8.3)])], 30000, { approval: 'technical', tat_minutes: H(4) }),
  test('CHEM', 'Lipids', 'LDLD', 'LDL Cholesterol, direct', ...SERUM, [n('LDLDV', 'LDL cholesterol (direct)', 'mg/dL', 0, [iv(undefined, 99, { note: 'Optimal' })])], 60000, { approval: 'technical', tat_minutes: H(6) }),
  test('CHEM', 'Electrolytes and minerals', 'CA', 'Calcium', ...SERUM, [n('CAV', 'Calcium', 'mg/dL', 1, [iv(8.6, 10.3, { crit_low: 6, crit_high: 13 })])], 35000, { approval: 'technical', tat_minutes: H(4) }),
  test('CHEM', 'Electrolytes and minerals', 'MG', 'Magnesium', ...SERUM, [n('MGV', 'Magnesium', 'mg/dL', 1, [iv(1.7, 2.2, { crit_low: 1, crit_high: 4.9 })])], 50000, { approval: 'technical', tat_minutes: H(4) }),
  test('CHEM', 'Electrolytes and minerals', 'PHOS', 'Phosphorus', ...SERUM, [n('PHOSV', 'Phosphorus', 'mg/dL', 1, [iv(2.5, 4.5, { crit_low: 1 })])], 40000, { approval: 'technical', tat_minutes: H(4) }),
  test('CHEM', 'Electrolytes and minerals', 'BICARB', 'Bicarbonate', ...SERUM, [n('HCO3', 'Bicarbonate', 'mmol/L', 0, [iv(22, 29, { crit_low: 10, crit_high: 40 })])], 40000, { approval: 'technical', tat_minutes: H(4) }),
  test('CHEM', 'Cardiac', 'TROP', 'Troponin I (high sensitivity)', ...SERUM, [n('TROPV', 'Troponin I', 'ng/mL', 3, [iv(undefined, 0.04, { crit_high: 0.5 })])], 250000, { tat_minutes: H(2), stat_tat_minutes: 60 }),
  test('CHEM', 'Cardiac', 'CKMB', 'CK-MB', ...SERUM, [n('CKMBV', 'CK-MB', 'U/L', 0, [iv(0, 25)])], 120000, { tat_minutes: H(4) }),
  test('CHEM', 'Cardiac', 'CK', 'Creatine Kinase', ...SERUM, [n('CKV', 'CK (total)', 'U/L', 0, [men(39, 308), women(26, 192)])], 80000, { approval: 'technical', tat_minutes: H(4) }),
  test('CHEM', 'Cardiac', 'LDH', 'Lactate Dehydrogenase', ...SERUM, [n('LDHV', 'LDH', 'U/L', 0, [iv(140, 280)])], 60000, { approval: 'technical', tat_minutes: H(4) }),
  test('CHEM', 'Pancreas', 'AMY', 'Amylase', ...SERUM, [n('AMYV', 'Amylase', 'U/L', 0, [iv(28, 100)])], 60000, { approval: 'technical', tat_minutes: H(4) }),
  test('CHEM', 'Pancreas', 'LIPA', 'Lipase', ...SERUM, [n('LIPAV', 'Lipase', 'U/L', 0, [iv(13, 60)])], 80000, { approval: 'technical', tat_minutes: H(4) }),
  test('CHEM', 'Iron and vitamins', 'IRON', 'Iron Studies', ...SERUM, [
    n('FEV', 'Serum iron', 'µg/dL', 0, [iv(60, 170)]), n('TIBCV', 'Total iron-binding capacity', 'µg/dL', 0, [iv(250, 450)]),
  ], 120000, { tat_minutes: H(8), instructions: 'Morning sample preferred.' }),
  test('CHEM', 'Iron and vitamins', 'FERR', 'Ferritin', ...SERUM, [n('FERRV', 'Ferritin', 'ng/mL', 0, [men(30, 400), women(13, 150)])], 150000, { tat_minutes: H(8) }),
  test('CHEM', 'Iron and vitamins', 'VITD', 'Vitamin D (25-OH)', ...SERUM, [n('VITDV', '25-hydroxy vitamin D', 'ng/mL', 1, [iv(30, 100, { note: 'Below 20: deficient; 20-29: insufficient' })])], 350000, { tat_minutes: H(24) }),
  test('CHEM', 'Iron and vitamins', 'B12', 'Vitamin B12', ...SERUM, [n('B12V', 'Vitamin B12', 'pg/mL', 0, [iv(200, 900)])], 250000, { tat_minutes: H(24) }),
  test('CHEM', 'Iron and vitamins', 'FOL', 'Folate', ...SERUM, [n('FOLV', 'Folate', 'ng/mL', 1, [iv(3.9, 20)])], 250000, { tat_minutes: H(24) }),
  test('CHEM', 'Inflammation', 'CRP', 'C-Reactive Protein', ...SERUM, [n('CRPV', 'CRP', 'mg/L', 1, [iv(0, 5)])], 60000, { approval: 'technical', tat_minutes: H(4) }),
  test('CHEM', 'Inflammation', 'PCT', 'Procalcitonin', ...SERUM, [n('PCTV', 'Procalcitonin', 'ng/mL', 2, [iv(undefined, 0.5)])], 400000, { tat_minutes: H(4) }),

  // ---------------------------------------------------------------- Immunology, hormones, serology
  test('IMM', 'Thyroid', 'FT4', 'Free T4', ...SERUM, [n('FT4V', 'Free thyroxine', 'ng/dL', 2, [iv(0.8, 1.8)])], 100000, { tat_minutes: H(8) }),
  test('IMM', 'Thyroid', 'FT3', 'Free T3', ...SERUM, [n('FT3V', 'Free triiodothyronine', 'pg/mL', 2, [iv(2.3, 4.2)])], 100000, { tat_minutes: H(8) }),
  test('IMM', 'Thyroid', 'ATPO', 'Anti-TPO Antibodies', ...SERUM, [n('ATPOV', 'Anti-thyroid peroxidase', 'IU/mL', 1, [iv(undefined, 35)])], 220000, { tat_minutes: H(24) }),
  test('IMM', 'Fertility and hormones', 'FSH', 'Follicle Stimulating Hormone', ...SERUM, [n('FSHV', 'FSH', 'mIU/mL', 1, [men(1.5, 12.4)], { decimals: 1 })], 120000, { tat_minutes: H(8), instructions: 'Women: note the day of the cycle (day 2-5 preferred).' }),
  test('IMM', 'Fertility and hormones', 'LH', 'Luteinizing Hormone', ...SERUM, [n('LHV', 'LH', 'mIU/mL', 1, [men(1.7, 8.6)])], 120000, { tat_minutes: H(8) }),
  test('IMM', 'Fertility and hormones', 'PRL', 'Prolactin', ...SERUM, [n('PRLV', 'Prolactin', 'ng/mL', 1, [men(4, 15.2), women(4.8, 23.3)])], 120000, { tat_minutes: H(8), instructions: 'Rest 30 minutes before the sample; morning sample preferred.' }),
  test('IMM', 'Fertility and hormones', 'TESTO', 'Testosterone (total)', ...SERUM, [n('TESTV', 'Testosterone', 'ng/mL', 2, [men(2.6, 15.9), women(0.1, 0.75)])], 150000, { tat_minutes: H(8), instructions: 'Morning sample (7 to 10 am).' }),
  test('IMM', 'Fertility and hormones', 'BHCG', 'Beta hCG (quantitative)', ...SERUM, [n('BHCGV', 'Beta hCG', 'mIU/mL', 1, [iv(undefined, 5, { note: 'Non-pregnant' })])], 150000, { tat_minutes: H(4) }),
  test('IMM', 'Fertility and hormones', 'CORT', 'Cortisol (morning)', ...SERUM, [n('CORTV', 'Cortisol', 'µg/dL', 1, [iv(6.2, 19.4, { note: '7 to 10 am' })])], 150000, { tat_minutes: H(8), instructions: 'Sample between 7 and 10 am.' }),
  test('IMM', 'Tumour markers', 'PSA', 'Prostate Specific Antigen', ...SERUM, [n('PSAV', 'PSA (total)', 'ng/mL', 2, [men(undefined, 4)])], 180000, { tat_minutes: H(24) }),
  test('IMM', 'Tumour markers', 'CEA', 'Carcinoembryonic Antigen', ...SERUM, [n('CEAV', 'CEA', 'ng/mL', 2, [iv(undefined, 5)])], 200000, { tat_minutes: H(24) }),
  test('IMM', 'Tumour markers', 'AFP', 'Alpha-Fetoprotein', ...SERUM, [n('AFPV', 'AFP', 'ng/mL', 1, [iv(undefined, 10)])], 200000, { tat_minutes: H(24) }),
  test('IMM', 'Tumour markers', 'CA125', 'CA-125', ...SERUM, [n('CA125V', 'CA-125', 'U/mL', 1, [iv(undefined, 35)])], 250000, { tat_minutes: H(24) }),
  test('IMM', 'Hepatitis', 'HBSAG', 'Hepatitis B Surface Antigen', ...SERUM, [reactive('HBSAGV', 'HBsAg')], 60000, { tat_minutes: H(6) }),
  test('IMM', 'Hepatitis', 'AHCV', 'Anti-HCV Antibodies', ...SERUM, [reactive('AHCVV', 'Anti-HCV')], 60000, { tat_minutes: H(6) }),
  test('IMM', 'Hepatitis', 'HAVM', 'Hepatitis A IgM', ...SERUM, [reactive('HAVMV', 'Anti-HAV IgM')], 120000, { tat_minutes: H(24) }),
  test('IMM', 'Hepatitis', 'HEVM', 'Hepatitis E IgM', ...SERUM, [reactive('HEVMV', 'Anti-HEV IgM')], 150000, { tat_minutes: H(24) }),
  test('IMM', 'Infectious diseases', 'HIV', 'HIV 1 and 2 Antibodies', ...SERUM, [reactive('HIVV', 'HIV 1/2 antibodies')], 80000, { tat_minutes: H(6) }),
  test('IMM', 'Infectious diseases', 'TYPH', 'Typhoid IgM / IgG (Typhidot)', ...SERUM, [posneg('TYPHM', 'Salmonella typhi IgM'), posneg('TYPHG', 'Salmonella typhi IgG')], 80000, { tat_minutes: H(6) }),
  test('IMM', 'Infectious diseases', 'DNS1', 'Dengue NS1 Antigen', ...SERUM, [posneg('DNS1V', 'Dengue NS1 antigen')], 150000, { tat_minutes: H(4) }),
  test('IMM', 'Infectious diseases', 'DENG', 'Dengue IgM / IgG', ...SERUM, [posneg('DENGM', 'Dengue IgM'), posneg('DENGG', 'Dengue IgG')], 150000, { tat_minutes: H(6) }),
  test('IMM', 'Infectious diseases', 'MAL', 'Malaria Antigen (rapid)', ...EDTA, [ch('MALV', 'Malaria antigen', ['Negative', 'P. falciparum', 'P. vivax', 'Mixed infection'], ['Negative'])], 50000, { tat_minutes: H(2) }),
  test('IMM', 'Infectious diseases', 'MP', 'Malaria Parasite (smear)', ...EDTA, [txt('MPV', 'Malaria parasite')], 30000, { tat_minutes: H(4) }),
  test('IMM', 'Infectious diseases', 'WIDAL', 'Widal Test', ...SERUM, [txt('WIDALV', 'Widal titres')], 40000, { tat_minutes: H(6) }),
  test('IMM', 'Infectious diseases', 'VDRL', 'VDRL', ...SERUM, [reactive('VDRLV', 'VDRL')], 50000, { tat_minutes: H(6) }),
  test('IMM', 'Infectious diseases', 'HPY', 'H. pylori Antigen (stool)', 'Stool', 'Stool container', [posneg('HPYV', 'H. pylori stool antigen')], 120000, { tat_minutes: H(6) }),
  test('IMM', 'Autoimmune', 'RAF', 'Rheumatoid Factor', ...SERUM, [n('RAFV', 'Rheumatoid factor', 'IU/mL', 1, [iv(undefined, 14)])], 60000, { tat_minutes: H(6) }),
  test('IMM', 'Autoimmune', 'ASO', 'Anti-Streptolysin O', ...SERUM, [n('ASOV', 'ASO titre', 'IU/mL', 0, [iv(undefined, 200)])], 60000, { tat_minutes: H(6) }),
  test('IMM', 'Autoimmune', 'ANA', 'Antinuclear Antibodies', ...SERUM, [posneg('ANAV', 'ANA')], 200000, { tat_minutes: H(48) }),

  // ---------------------------------------------------------------- Clinical pathology
  test('CPATH', 'Urine', 'URE', 'Urine Routine Examination', ...URINE, [
    txt('U_COL', 'Colour'), txt('U_APP', 'Appearance'), n('U_SG', 'Specific gravity', '', 3, [iv(1.005, 1.03)]), n('U_PH', 'pH', '', 1, [iv(4.5, 8)]),
    ch('U_PRO', 'Protein', ['Nil', 'Trace', '1+', '2+', '3+'], ['Nil']), ch('U_GLU', 'Glucose', ['Nil', 'Trace', '1+', '2+', '3+'], ['Nil']),
    ch('U_KET', 'Ketones', ['Negative', 'Positive'], ['Negative']), ch('U_BLD', 'Blood', ['Negative', 'Trace', '1+', '2+', '3+'], ['Negative']),
    n('U_PUS', 'Pus cells', '/HPF', 0, [iv(0, 5)]), n('U_RBC', 'Red cells', '/HPF', 0, [iv(0, 2)]), txt('U_EPI', 'Epithelial cells'), txt('U_CAST', 'Casts'), txt('U_CRY', 'Crystals'),
  ], 25000, { approval: 'technical', tat_minutes: H(3), instructions: 'Early morning, mid-stream sample in the sterile container.' }),
  test('CPATH', 'Stool', 'SRE', 'Stool Routine Examination', 'Stool', 'Stool container', [
    txt('S_COL', 'Colour'), txt('S_CON', 'Consistency'), ch('S_OVA', 'Ova', ['Not seen', 'Seen'], ['Not seen']), ch('S_CYST', 'Cysts', ['Not seen', 'Seen'], ['Not seen']),
    posneg('S_OCB', 'Occult blood'),
  ], 30000, { approval: 'technical', tat_minutes: H(4) }),
  test('CPATH', 'Semen', 'SEMEN', 'Semen Analysis', 'Semen', 'Sterile container', [
    n('SM_VOL', 'Volume', 'mL', 1, [iv(1.5, undefined)]), n('SM_CNT', 'Sperm count', 'million/mL', 0, [iv(15, undefined)]),
    n('SM_MOT', 'Total motility', '%', 0, [iv(40, undefined)]), n('SM_MORPH', 'Normal forms', '%', 0, [iv(4, undefined)]),
  ], 150000, { tat_minutes: H(6), instructions: '2 to 7 days of abstinence; deliver within 1 hour, kept at body temperature.' }),

  // ---------------------------------------------------------------- Microbiology
  test('MICRO', 'Cultures', 'UCS', 'Urine Culture and Sensitivity', ...URINE, [txt('UCS_ORG', 'Organism'), txt('UCS_CC', 'Colony count'), txt('UCS_SEN', 'Sensitivity')], 150000, { tat_minutes: H(72), instructions: 'Mid-stream sample before starting antibiotics.' }),
  test('MICRO', 'Cultures', 'BCS', 'Blood Culture and Sensitivity', 'Blood', 'Blood culture bottle', [txt('BCS_ORG', 'Organism'), txt('BCS_SEN', 'Sensitivity')], 350000, { tat_minutes: H(120) }),
  test('MICRO', 'Cultures', 'PCS', 'Pus / Wound Culture and Sensitivity', 'Pus or wound swab', 'Sterile swab', [txt('PCS_ORG', 'Organism'), txt('PCS_SEN', 'Sensitivity')], 200000, { tat_minutes: H(72) }),
  test('MICRO', 'Cultures', 'SCS', 'Sputum Culture and Sensitivity', 'Sputum', 'Sterile container', [txt('SCS_ORG', 'Organism'), txt('SCS_SEN', 'Sensitivity')], 200000, { tat_minutes: H(72), instructions: 'Early morning deep cough sample, not saliva.' }),
  test('MICRO', 'Smears and stains', 'GRAM', 'Gram Stain', 'Specimen as received', 'Sterile container', [txt('GRAMV', 'Gram stain')], 50000, { tat_minutes: H(4) }),
  test('MICRO', 'Smears and stains', 'AFB', 'AFB Smear (ZN stain)', 'Sputum', 'Sterile container', [ch('AFBV', 'Acid-fast bacilli', ['No AFB seen', 'AFB seen'], ['No AFB seen'])], 50000, { tat_minutes: H(24) }),
  test('MICRO', 'Smears and stains', 'KOH', 'KOH Mount (fungus)', 'Skin, nail or hair', 'Sterile container', [ch('KOHV', 'Fungal elements', ['Not seen', 'Seen'], ['Not seen'])], 50000, { tat_minutes: H(24) }),

  // ---------------------------------------------------------------- Histopathology
  test('HISTO', 'Biopsy', 'BXS', 'Histopathology, small biopsy', 'Tissue', 'Formalin container', [txt('BXS_REP', 'Histopathology report')], 500000, { tat_minutes: H(120) }),
  test('HISTO', 'Biopsy', 'BXL', 'Histopathology, large specimen', 'Tissue', 'Formalin container', [txt('BXL_REP', 'Histopathology report')], 1200000, { tat_minutes: H(168) }),
  test('HISTO', 'Cytology', 'FNAC', 'Fine Needle Aspiration Cytology', 'Aspirate smears', 'Slides', [txt('FNAC_REP', 'Cytology report')], 400000, { tat_minutes: H(72) }),
  test('HISTO', 'Cytology', 'PAP', 'Pap Smear', 'Cervical smear', 'Slides', [txt('PAP_REP', 'Cytology report')], 250000, { tat_minutes: H(96) }),
];

const SEED_SUBCATEGORY: Record<string, string> = {
  CBC: 'Blood counts', GLUF: 'Diabetes', HBA1C: 'Diabetes', LIPID: 'Lipids', RFT: 'Kidney function', ELEC: 'Electrolytes and minerals',
  LFT: 'Liver function', TSH: 'Thyroid', UPT: 'Pregnancy',
};

/** The seed catalog a new lab starts with, its tests grouped in subcategories. */
export function seedCatalog(): CatalogDoc {
  return { ...SEED_CATALOG, tests: SEED_CATALOG.tests.map((t) => ({ ...t, subcategory: SEED_SUBCATEGORY[t.code] })) };
}

export function starterCatalog(currency: string): CatalogDoc {
  const extraDepts = [
    { code: 'CPATH', name: 'Clinical Pathology' }, { code: 'MICRO', name: 'Microbiology' }, { code: 'HISTO', name: 'Histopathology and Cytology' },
  ];
  return {
    currency,
    departments: [...SEED_CATALOG.departments, ...extraDepts],
    tests: [
      ...SEED_CATALOG.tests.map((t) => ({ ...t, subcategory: SEED_SUBCATEGORY[t.code] })),
      ...EXTRA.map(({ t }) => ({ status: 'active' as const, approval: 'medical' as const, tat_minutes: H(24), ...t })),
    ],
    profiles: [
      ...SEED_CATALOG.profiles,
      { code: 'THYP', name: 'Thyroid Profile', tests: ['TSH', 'FT4', 'FT3'] },
      { code: 'CARD', name: 'Cardiac Profile', tests: ['TROP', 'CKMB', 'CK', 'LDH'] },
      { code: 'ANAEM', name: 'Anaemia Profile', tests: ['CBC', 'RETIC', 'IRON', 'FERR', 'B12', 'FOL'] },
      { code: 'FEVER', name: 'Fever Panel', tests: ['CBC', 'MAL', 'TYPH', 'DNS1', 'URE'] },
      { code: 'HEPP', name: 'Hepatitis Screen', tests: ['HBSAG', 'AHCV'] },
      { code: 'ANC', name: 'Antenatal Profile', tests: ['CBC', 'ABORH', 'GLUR', 'HBSAG', 'AHCV', 'HIV', 'VDRL', 'URE'] },
    ],
    prices: [...SEED_CATALOG.prices, ...EXTRA.map(({ t, price }) => ({ kind: 'test' as const, code: t.code, amount_minor: price }))],
  };
}
