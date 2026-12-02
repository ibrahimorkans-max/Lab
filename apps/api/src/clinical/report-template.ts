import { ReferenceInterval } from './catalog';

/** Bump when the layout changes; every report version records the template it used (RPT-001). */
export const TEMPLATE_VERSION = 'standard-2';

export interface ReportModel {
  status: 'preliminary' | 'final' | 'corrected';
  version_n: number;
  issued_at: string;
  change_note: string | null;
  lab: { name: string; branch: string; address: string | null; phone: string | null };
  patient: { name: string; mrn: string; sex: string; age: string; birth_date: string | null };
  order: { order_no: string; referring_doctor: string | null; collected_at: string | null; received_at: string | null; priority: string };
  tests: ReportTest[];
  signers: { name: string; qualification: string | null; signed_at: string }[];
  verify_url: string;
  qr_svg: string;
}

export interface ReportTest {
  name: string;
  department: string;
  pending: boolean;
  rows: {
    name: string;
    value: string;
    unit: string | null;
    flag: string | null;
    critical: boolean;
    amended: boolean;
    interval: ReferenceInterval | null;
    note: string | null;
    comment: string | null;
    /** Catalog precision; values and interval limits print with exactly this many decimals. */
    decimals?: number;
  }[];
}

/** Formats a number with the parameter's configured precision (38 -> "38.0" when decimals is 1). */
export const fixed = (v: number, decimals: number | undefined) => (decimals === undefined ? String(v) : v.toFixed(decimals));

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const FLAG_TEXT: Record<string, string> = { L: 'Low', H: 'High', LL: 'Critical low', HH: 'Critical high', A: 'Abnormal' };

export function intervalText(r: ReferenceInterval | null, decimals?: number): string {
  if (!r) return '';
  const f = (v: number) => fixed(v, decimals);
  if (r.low !== undefined && r.high !== undefined) return `${f(r.low)} – ${f(r.high)}`;
  if (r.low !== undefined) return `≥ ${f(r.low)}`;
  if (r.high !== undefined) return `≤ ${f(r.high)}`;
  return '';
}

const fmtTime = (iso: string | null) => (iso ? new Date(iso).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '—');

/**
 * The standard report layout. Flags are spelled out, not only coloured (WCAG
 * 1.4.1), and values that were not authorized never appear.
 */
/** Page layout when a letterhead is used (RPT-008): room for its header and footer, and its watermark. */
export interface ReportLayout {
  top: number;
  bottom: number;
  side: number;
  hideLabBlock: boolean;
  watermark?: { src: string; opacity: number; width: number } | null;
}

export function renderReportHtml(m: ReportModel, layout?: ReportLayout): string {
  const watermark = m.status === 'final' ? '' : `<div class="watermark">${m.status === 'preliminary' ? 'PRELIMINARY' : 'CORRECTED'}</div>`;
  const tests = m.tests
    .map((t) => {
      if (t.pending) {
        return `<section class="test"><h3>${esc(t.name)}</h3><p class="pending">Pending: results will follow in a later report.</p></section>`;
      }
      const rows = t.rows
        .map((r) => {
          const flag = r.flag && r.flag !== 'N' ? FLAG_TEXT[r.flag] ?? r.flag : '';
          return `<tr class="${r.critical ? 'critical' : flag ? 'abnormal' : ''}">
            <td>${esc(r.name)}${r.amended ? ' <span class="amended">amended</span>' : ''}${r.note ? `<div class="note">${esc(r.note)}</div>` : ''}${r.comment ? `<div class="note">${esc(r.comment)}</div>` : ''}</td>
            <td class="value">${esc(r.value)}</td>
            <td class="flag">${esc(flag)}</td>
            <td>${esc(r.unit)}</td>
            <td>${esc(intervalText(r.interval, r.decimals))}${r.interval?.note ? `<div class="note">${esc(r.interval.note)}</div>` : ''}</td>
          </tr>`;
        })
        .join('');
      return `<section class="test"><h3>${esc(t.name)}</h3>
        <table><thead><tr><th>Test</th><th>Result</th><th>Flag</th><th>Unit</th><th>Reference interval</th></tr></thead><tbody>${rows}</tbody></table></section>`;
    })
    .join('');
  const signers = m.signers.length
    ? m.signers.map((s) => `<div class="signer"><strong>${esc(s.name)}</strong>${s.qualification ? `, ${esc(s.qualification)}` : ''}<br><span class="muted">Electronically signed ${esc(fmtTime(s.signed_at))}</span></div>`).join('')
    : '<div class="muted">Not yet authorized.</div>';

  return `<!doctype html><html><head><meta charset="utf-8"><title>Report ${esc(m.order.order_no)}</title><style>
    @page { size: A4; margin: ${layout ? `${layout.top}mm ${layout.side}mm ${layout.bottom}mm` : '18mm 14mm 22mm'}; }
    .lh-mark { position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%); z-index: -1; }
    body { font-family: "Segoe UI", Arial, sans-serif; font-size: 10.5pt; color: #111; }
    header { display: flex; justify-content: space-between; border-bottom: 2px solid #1f3a5f; padding-bottom: 6px; }
    header h1 { margin: 0; font-size: 16pt; color: #1f3a5f; } header .muted { font-size: 9pt; }
    h2 { font-size: 12pt; margin: 10px 0 4px; } h3 { font-size: 11pt; margin: 12px 0 4px; color: #1f3a5f; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 2px 18px; border: 1px solid #ccc; padding: 6px 8px; font-size: 9.5pt; }
    .grid b { display: inline-block; min-width: 92px; color: #444; font-weight: 600; }
    table { width: 100%; border-collapse: collapse; font-size: 10pt; } th { text-align: left; border-bottom: 1px solid #999; padding: 3px 4px; font-size: 9pt; color: #444; }
    td { padding: 3px 4px; border-bottom: 1px solid #eee; vertical-align: top; } td.value { font-weight: 600; } td.flag { font-weight: 600; }
    tr.abnormal td.value, tr.abnormal td.flag { color: #8a4b00; } tr.critical td.value, tr.critical td.flag { color: #a00000; }
    .note { font-size: 8.5pt; color: #555; } .amended { font-size: 8pt; border: 1px solid #555; padding: 0 3px; border-radius: 3px; }
    .pending { color: #555; font-style: italic; } .muted { color: #666; }
    .watermark { position: fixed; top: 40%; left: 0; right: 0; text-align: center; font-size: 72pt; color: rgba(160,0,0,0.12); transform: rotate(-30deg); }
    .status { font-weight: 700; } .change { border: 1px solid #a00000; padding: 4px 6px; margin-top: 6px; font-size: 9.5pt; }
    footer { margin-top: 18px; display: flex; justify-content: space-between; align-items: flex-end; border-top: 1px solid #ccc; padding-top: 8px; }
    .qr svg { width: 84px; height: 84px; } .signer { margin-bottom: 6px; }
  </style></head><body>${watermark}${layout?.watermark ? `<img class="lh-mark" src="${layout.watermark.src}" style="width:${layout.watermark.width}mm;opacity:${layout.watermark.opacity}" alt="">` : ''}
  <header><div>${layout?.hideLabBlock ? '' : `<h1>${esc(m.lab.name)}</h1><div class="muted">${esc(m.lab.branch)}${m.lab.address ? ` · ${esc(m.lab.address)}` : ''}${m.lab.phone ? ` · ${esc(m.lab.phone)}` : ''}</div>`}</div>
    <div style="text-align:right"><div class="status">${esc(m.status.toUpperCase())} REPORT</div><div class="muted">Version ${m.version_n} · ${esc(fmtTime(m.issued_at))}</div></div></header>
  ${m.change_note ? `<div class="change"><b>Correction:</b> ${esc(m.change_note)}</div>` : ''}
  <h2>Patient</h2>
  <div class="grid">
    <div><b>Name</b>${esc(m.patient.name)}</div><div><b>Order</b>${esc(m.order.order_no)}${m.order.priority !== 'routine' ? ` (${esc(m.order.priority.toUpperCase())})` : ''}</div>
    <div><b>MRN</b>${esc(m.patient.mrn)}</div><div><b>Referred by</b>${esc(m.order.referring_doctor ?? '—')}</div>
    <div><b>Sex / Age</b>${esc(m.patient.sex)} / ${esc(m.patient.age)}</div><div><b>Collected</b>${esc(fmtTime(m.order.collected_at))}</div>
    <div><b>Date of birth</b>${esc(m.patient.birth_date ?? '—')}</div><div><b>Received</b>${esc(fmtTime(m.order.received_at))}</div>
  </div>
  ${tests}
  <footer><div><h2>Authorized by</h2>${signers}<div class="muted" style="margin-top:6px;font-size:8.5pt">Results relate only to the specimens tested. Interpret with the clinical picture.</div></div>
    <div class="qr" style="text-align:center">${m.qr_svg}<div class="muted" style="font-size:7.5pt">Scan to verify</div></div></footer>
  </body></html>`;
}
