/**
 * RPT-008: a lab's own letterhead. A design is a header band and a footer band
 * on an A4 page, each holding positioned elements (text, images, lines, boxes),
 * plus an optional watermark. Positions are in millimetres from the page's left
 * edge and the band's top. The designer in the web app edits this document; the
 * report renderer draws it on every page.
 */
export interface LetterheadElement {
  id: string;
  type: 'text' | 'image' | 'line' | 'box';
  x: number;
  y: number;
  w: number;
  h: number;
  /** text: may use {{lab_name}}, {{branch_name}}, {{address}}, {{phone}}, {{email}}; in the footer also {{page}} and {{pages}}. */
  text?: string;
  size?: number;
  bold?: boolean;
  italic?: boolean;
  color?: string;
  align?: 'left' | 'center' | 'right';
  font?: 'sans' | 'serif';
  /** image: a data: URL (PNG, JPEG or WebP). */
  src?: string;
  fill?: string;
  stroke?: string;
  stroke_w?: number;
  radius?: number;
}

export interface LetterheadBand {
  height: number;
  elements: LetterheadElement[];
}

export interface LetterheadDesign {
  header: LetterheadBand;
  footer: LetterheadBand;
  /** Left and right page margin of the report body, mm. */
  margin: number;
  /** A faint image behind the results on every page (e.g. the logo). */
  watermark?: { src: string; opacity: number; width: number } | null;
  /** The report's own lab-name line is left out when the letterhead already shows it. */
  hide_lab_block?: boolean;
}

export const PAGE_W = 210;
export const PAGE_H = 297;
const MAX_IMAGE_BYTES = 1_500_000;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const IMAGE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

export const BLANK_DESIGN: LetterheadDesign = { header: { height: 35, elements: [] }, footer: { height: 15, elements: [] }, margin: 14, watermark: null, hide_lab_block: true };

/** Every problem in a design; an empty list means it can be saved. */
export function validateDesign(d: LetterheadDesign): string[] {
  const errs: string[] = [];
  if (!d || typeof d !== 'object') return ['The design is missing'];
  let imageBytes = 0;
  const num = (v: unknown, lo: number, hi: number) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  if (!num(d.margin, 5, 30)) errs.push('Side margin must be 5-30 mm');
  for (const [name, band, maxH] of [['header', d.header, 80], ['footer', d.footer, 60]] as const) {
    if (!band || !Array.isArray(band.elements)) {
      errs.push(`The ${name} is missing`);
      continue;
    }
    if (!num(band.height, 0, maxH)) errs.push(`The ${name} height must be 0-${maxH} mm`);
    if (band.elements.length > 40) errs.push(`The ${name} has more than 40 elements`);
    for (const [i, e] of band.elements.entries()) {
      const at = `${name} element ${i + 1}`;
      if (!['text', 'image', 'line', 'box'].includes(e.type)) errs.push(`${at}: unknown type`);
      if (!num(e.x, -5, PAGE_W) || !num(e.y, -5, maxH) || !num(e.w, 0, PAGE_W + 10) || !num(e.h, 0, maxH + 10)) errs.push(`${at}: position or size is outside the page`);
      if (e.text !== undefined && (typeof e.text !== 'string' || e.text.length > 500)) errs.push(`${at}: text is too long`);
      if (e.size !== undefined && !num(e.size, 4, 72)) errs.push(`${at}: font size must be 4-72 pt`);
      for (const c of [e.color, e.fill, e.stroke]) if (c !== undefined && c !== '' && !COLOR.test(c)) errs.push(`${at}: colours are #rrggbb`);
      if (e.stroke_w !== undefined && !num(e.stroke_w, 0, 5)) errs.push(`${at}: line width must be 0-5 mm`);
      if (e.type === 'image') {
        if (!e.src || !IMAGE.test(e.src)) errs.push(`${at}: the image must be a PNG, JPEG or WebP`);
        else imageBytes += e.src.length * 0.75;
      }
    }
  }
  if (d.watermark) {
    if (!IMAGE.test(d.watermark.src ?? '')) errs.push('The watermark must be a PNG, JPEG or WebP');
    else imageBytes += d.watermark.src.length * 0.75;
    if (!num(d.watermark.opacity, 0.02, 0.5)) errs.push('Watermark opacity must be 0.02-0.5');
    if (!num(d.watermark.width, 20, 190)) errs.push('Watermark width must be 20-190 mm');
  }
  if (imageBytes > MAX_IMAGE_BYTES) errs.push('Images in the letterhead are larger than 1.5 MB in total; use smaller images');
  return errs;
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export interface LetterheadVars {
  lab_name: string;
  branch_name: string;
  address: string;
  phone: string;
  email: string;
}

function fill(text: string, vars: LetterheadVars, pages: boolean): string {
  return esc(text)
    .replace(/\{\{\s*(lab_name|branch_name|address|phone|email)\s*\}\}/g, (_, k: keyof LetterheadVars) => esc(vars[k] ?? ''))
    .replace(/\{\{\s*page\s*\}\}/g, pages ? '<span class="pageNumber"></span>' : '1')
    .replace(/\{\{\s*pages\s*\}\}/g, pages ? '<span class="totalPages"></span>' : '1')
    .replace(/\n/g, '<br>');
}

/**
 * One band as HTML for Chromium's PDF header or footer template. Those templates
 * render in their own small document: every size is explicit, and colours need
 * print-color-adjust to show.
 */
export function bandHtml(band: LetterheadBand, vars: LetterheadVars, opts: { pageNumbers: boolean; extraBottom?: string } = { pageNumbers: false }): string {
  const els = band.elements.map((e) => {
    const box = `position:absolute;left:${e.x}mm;top:${e.y}mm;width:${e.w}mm;height:${e.h}mm;`;
    if (e.type === 'text') {
      const font = e.font === 'serif' ? 'Georgia, "Times New Roman", serif' : '"Segoe UI", Arial, sans-serif';
      const just = e.align === 'center' ? 'center' : e.align === 'right' ? 'flex-end' : 'flex-start';
      return `<div style="${box}display:flex;align-items:center;justify-content:${just};text-align:${e.align ?? 'left'};font-family:${font};font-size:${e.size ?? 10}pt;`
        + `line-height:1.2;color:${e.color || '#111111'};font-weight:${e.bold ? 700 : 400};font-style:${e.italic ? 'italic' : 'normal'};overflow:hidden">`
        + `<div>${fill(e.text ?? '', vars, opts.pageNumbers)}</div></div>`;
    }
    if (e.type === 'image') return `<img src="${e.src}" style="${box}object-fit:contain" alt="">`;
    if (e.type === 'line') return `<div style="position:absolute;left:${e.x}mm;top:${e.y}mm;width:${e.w}mm;height:0;border-top:${e.stroke_w ?? 0.4}mm solid ${e.stroke || e.color || '#1f3a5f'}"></div>`;
    return `<div style="${box}box-sizing:border-box;background:${e.fill || 'transparent'};border:${e.stroke ? `${e.stroke_w ?? 0.3}mm solid ${e.stroke}` : '0'};border-radius:${e.radius ?? 0}mm"></div>`;
  }).join('');
  return `<div style="position:relative;width:${PAGE_W}mm;height:${band.height}mm;margin:0;padding:0;-webkit-print-color-adjust:exact;print-color-adjust:exact;font-size:10pt">${els}${opts.extraBottom ?? ''}</div>`;
}

/**
 * Everything the renderer needs for one report with this letterhead. `plain` is
 * the variant for pre-printed paper: the same page layout with nothing drawn
 * where the paper already has the letterhead.
 */
export function letterheadPages(d: LetterheadDesign, vars: LetterheadVars, footerLabel: string, plain = false) {
  const label = `<div style="position:absolute;left:${d.margin}mm;right:${d.margin}mm;bottom:2mm;font-family:Arial,sans-serif;font-size:7.5pt;color:#666;display:flex;justify-content:space-between">`
    + `<span>${esc(footerLabel)}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;
  const header = plain ? '<span></span>' : bandHtml(d.header, vars, { pageNumbers: true });
  const footer = bandHtml({ height: d.footer.height + 8, elements: plain ? [] : d.footer.elements }, vars, { pageNumbers: true, extraBottom: label });
  return {
    header,
    footer,
    layout: { top: d.header.height + 4, bottom: d.footer.height + 10, side: d.margin, hideLabBlock: d.hide_lab_block ?? true, watermark: plain ? null : d.watermark ?? null },
  };
}
