'use client';

import { ChangeEvent, PointerEvent as RPointerEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Empty, Loading, useAction, useLoad } from '@/components/ui';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';

/** RPT-008: design the lab's report letterhead. Positions are millimetres on an A4 page. */

type Kind = 'text' | 'image' | 'line' | 'box';
interface El {
  id: string; type: Kind; x: number; y: number; w: number; h: number;
  text?: string; size?: number; bold?: boolean; italic?: boolean; color?: string; align?: 'left' | 'center' | 'right'; font?: 'sans' | 'serif';
  src?: string; fill?: string; stroke?: string; stroke_w?: number; radius?: number;
}
interface Band { height: number; elements: El[] }
interface Design { header: Band; footer: Band; margin: number; watermark?: { src: string; opacity: number; width: number } | null; hide_lab_block?: boolean }
interface Letterhead { id: string; branch_id: string | null; name: string; design: Design; preprinted_paper: boolean; active: boolean; version: number }
type Where = 'header' | 'footer';

const PAGE_W = 210;
const PAGE_H = 297;
const uid = () => Math.random().toString(36).slice(2, 10);
const FIELDS: [string, string][] = [['{{lab_name}}', 'Lab name'], ['{{branch_name}}', 'Branch name'], ['{{address}}', 'Address'], ['{{phone}}', 'Phone'], ['{{email}}', 'Email'], ['{{page}}', 'Page number'], ['{{pages}}', 'Page count']];

/** Starting points, like a design tool's templates. */
const TEMPLATES: { name: string; design: () => Design }[] = [
  { name: 'Blank', design: () => ({ header: { height: 35, elements: [] }, footer: { height: 15, elements: [] }, margin: 14, watermark: null, hide_lab_block: true }) },
  {
    name: 'Classic',
    design: () => ({
      margin: 14, watermark: null, hide_lab_block: true,
      header: { height: 36, elements: [
        { id: uid(), type: 'text', x: 14, y: 6, w: 182, h: 12, text: '{{lab_name}}', size: 22, bold: true, color: '#1f3a5f', align: 'center', font: 'serif' },
        { id: uid(), type: 'text', x: 14, y: 18, w: 182, h: 6, text: '{{address}} · {{phone}}', size: 9, color: '#444444', align: 'center' },
        { id: uid(), type: 'line', x: 14, y: 30, w: 182, h: 0, stroke: '#1f3a5f', stroke_w: 0.6 },
        { id: uid(), type: 'line', x: 14, y: 31.5, w: 182, h: 0, stroke: '#1f3a5f', stroke_w: 0.2 },
      ] },
      footer: { height: 14, elements: [{ id: uid(), type: 'text', x: 14, y: 3, w: 182, h: 6, text: '{{lab_name}} · {{branch_name}} · {{phone}}', size: 8, color: '#666666', align: 'center' }] },
    }),
  },
  {
    name: 'Modern banner',
    design: () => ({
      margin: 14, watermark: null, hide_lab_block: true,
      header: { height: 40, elements: [
        { id: uid(), type: 'box', x: 0, y: 0, w: 210, h: 28, fill: '#1f4e8c' },
        { id: uid(), type: 'box', x: 0, y: 28, w: 210, h: 2.5, fill: '#e8475c' },
        { id: uid(), type: 'text', x: 14, y: 6, w: 130, h: 11, text: '{{lab_name}}', size: 20, bold: true, color: '#ffffff' },
        { id: uid(), type: 'text', x: 14, y: 17, w: 130, h: 6, text: '{{branch_name}} · {{address}}', size: 9, color: '#dbe6f5' },
        { id: uid(), type: 'text', x: 130, y: 8, w: 66, h: 12, text: '{{phone}}\n{{email}}', size: 9, color: '#ffffff', align: 'right' },
      ] },
      footer: { height: 14, elements: [
        { id: uid(), type: 'box', x: 0, y: 0, w: 210, h: 1.5, fill: '#1f4e8c' },
        { id: uid(), type: 'text', x: 14, y: 3, w: 182, h: 6, text: 'Reports are also available online. Thank you for choosing {{lab_name}}.', size: 8, color: '#1f4e8c', align: 'center' },
      ] },
    }),
  },
  {
    name: 'Logo left',
    design: () => ({
      margin: 14, watermark: null, hide_lab_block: true,
      header: { height: 38, elements: [
        { id: uid(), type: 'box', x: 14, y: 6, w: 24, h: 24, fill: '#e8f0fb', stroke: '#1f4e8c', stroke_w: 0.4, radius: 4 },
        { id: uid(), type: 'text', x: 14, y: 6, w: 24, h: 24, text: 'LOGO', size: 9, color: '#1f4e8c', align: 'center', bold: true },
        { id: uid(), type: 'text', x: 42, y: 7, w: 154, h: 10, text: '{{lab_name}}', size: 18, bold: true, color: '#15202b' },
        { id: uid(), type: 'text', x: 42, y: 17, w: 154, h: 12, text: '{{address}}\nPhone {{phone}} · {{email}}', size: 9, color: '#4a5868' },
        { id: uid(), type: 'line', x: 14, y: 34, w: 182, h: 0, stroke: '#c3ccd7', stroke_w: 0.4 },
      ] },
      footer: { height: 14, elements: [{ id: uid(), type: 'text', x: 14, y: 3, w: 182, h: 6, text: 'This report is valid without a signature when verified by its QR code.', size: 7.5, italic: true, color: '#6b7886', align: 'center' }] },
    }),
  },
];

/** Shrinks an uploaded picture so a letterhead stays small enough to sync. */
function loadImage(file: File, maxPx = 1400): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const k = Math.min(1, maxPx / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k);
      c.height = Math.round(img.height * k);
      c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      // PNG keeps transparency (logos); photos become JPEG.
      const png = c.toDataURL('image/png');
      const jpg = c.toDataURL('image/jpeg', 0.85);
      resolve(file.type === 'image/png' && png.length < 900_000 ? png : jpg);
    };
    img.onerror = () => reject(new Error('That file is not an image'));
    img.src = url;
  });
}

export default function LetterheadPage() {
  const { me, can } = useSession();
  const list = useLoad(() => api<{ items: Letterhead[] }>('/letterheads'), []);
  const branches = useLoad(() => api<{ items: { id: string; code: string; name: string }[] }>('/branches'), []);
  const [editing, setEditing] = useState<Letterhead | null>(null);
  const action = useAction();
  const manage = me.mode === 'cloud' && can('tenant:manage');

  const start = (template: (typeof TEMPLATES)[number]) => setEditing({ id: '', branch_id: null, name: `${template.name} letterhead`, design: template.design(), preprinted_paper: false, active: false, version: 0 });
  const toggle = async (l: Letterhead) => {
    if (await action.run(() => api(`/letterheads/${l.id}/${l.active ? 'deactivate' : 'activate'}`, { method: 'POST' }))) list.reload();
  };

  if (editing) return <Designer initial={editing} branches={branches.data?.items ?? []} readOnly={!manage} onClose={() => { setEditing(null); list.reload(); }} />;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Report letterhead</h1>
          <p>Design how reports look: your logo, name, address and colours on every page. One letterhead for the whole lab, and optionally one per branch.</p>
        </div>
      </div>
      <Alert>{action.error ?? list.error}</Alert>
      {!manage && <Alert kind="info">Letterheads are designed in the cloud by the lab owner or administrator; branch servers receive them with the next sync.</Alert>}
      <div className="card flush">
        <div className="card-head"><h2>Letterheads</h2></div>
        {!list.data ? <Loading /> : !list.data.items.length ? <Empty>No letterhead yet: reports use the standard layout.</Empty> : (
          <table className="data">
            <thead><tr><th>Name</th><th>For</th><th>Paper</th><th>Status</th><th /></tr></thead>
            <tbody>
              {list.data.items.map((l) => (
                <tr key={l.id}>
                  <td><b>{l.name}</b></td>
                  <td>{l.branch_id ? branches.data?.items.find((b) => b.id === l.branch_id)?.name ?? 'Branch' : 'Whole lab'}</td>
                  <td className="small">{l.preprinted_paper ? 'Also printed on pre-printed paper' : 'Plain paper'}</td>
                  <td>{l.active ? <span className="badge ok">In use</span> : <span className="badge">Not in use</span>}</td>
                  <td className="right nowrap">
                    <button className="small" onClick={() => setEditing(l)}>{manage ? 'Edit' : 'View'}</button>
                    {manage && <button className="small ghost" onClick={() => toggle(l)}>{l.active ? 'Stop using' : 'Use for reports'}</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {manage && (
        <>
          <h2 style={{ marginTop: 20 }}>Start a new letterhead</h2>
          <div className="lh-templates">
            {TEMPLATES.map((t) => (
              <button key={t.name} className="lh-template" onClick={() => start(t)}>
                <MiniPage design={t.design()} />
                <span>{t.name}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </>
  );
}

/** A small, non-interactive rendering of a design (template picker). */
function MiniPage({ design }: { design: Design }) {
  const k = 0.7;
  return (
    <div className="lh-mini" style={{ width: PAGE_W * k, height: PAGE_H * k * 0.5 }}>
      <BandView band={design.header} scale={k} vars={SAMPLE_VARS} />
      <div className="lh-mini-lines">{Array.from({ length: 6 }, (_, i) => <i key={i} />)}</div>
    </div>
  );
}

const SAMPLE_VARS: Record<string, string> = { lab_name: 'Your Lab Name', branch_name: 'Main Branch', address: '12 Street, City', phone: '0300 1234567', email: 'info@lab.test', page: '1', pages: '2' };
const fillVars = (t: string, vars: Record<string, string>) => t.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_, k) => vars[k] ?? '');

function BandView({ band, scale, vars, selected, onPointerDown }: {
  band: Band; scale: number; vars: Record<string, string>; selected?: string | null;
  onPointerDown?: (e: RPointerEvent, el: El, mode: 'move' | 'resize') => void;
}) {
  return (
    <div style={{ position: 'relative', width: PAGE_W * scale, height: band.height * scale, overflow: 'hidden' }}>
      {band.elements.map((e) => {
        const style: React.CSSProperties = { position: 'absolute', left: e.x * scale, top: e.y * scale, width: Math.max(e.w * scale, 2), height: Math.max(e.h * scale, 2) };
        let inner: React.ReactNode = null;
        if (e.type === 'text') {
          inner = (
            <div style={{
              width: '100%', height: '100%', display: 'flex', alignItems: 'center', overflow: 'hidden',
              justifyContent: e.align === 'center' ? 'center' : e.align === 'right' ? 'flex-end' : 'flex-start', textAlign: e.align ?? 'left',
              fontSize: (e.size ?? 10) * 0.3528 * scale, lineHeight: 1.2, color: e.color || '#111', fontWeight: e.bold ? 700 : 400, fontStyle: e.italic ? 'italic' : 'normal',
              fontFamily: e.font === 'serif' ? 'Georgia, serif' : '"Segoe UI", Arial, sans-serif', whiteSpace: 'pre-wrap',
            }}><div>{fillVars(e.text ?? '', vars)}</div></div>
          );
        } else if (e.type === 'image') {
          // eslint-disable-next-line @next/next/no-img-element
          inner = <img src={e.src} alt="" style={{ width: '100%', height: '100%', objectFit: 'contain', pointerEvents: 'none' }} />;
        } else if (e.type === 'line') {
          style.height = Math.max((e.stroke_w ?? 0.4) * scale, 1);
          style.minHeight = 6;
          inner = <div style={{ borderTop: `${Math.max((e.stroke_w ?? 0.4) * scale, 1)}px solid ${e.stroke || '#1f3a5f'}`, marginTop: 0 }} />;
        } else {
          inner = <div style={{ width: '100%', height: '100%', boxSizing: 'border-box', background: e.fill || 'transparent', border: e.stroke ? `${Math.max((e.stroke_w ?? 0.3) * scale, 1)}px solid ${e.stroke}` : 'none', borderRadius: (e.radius ?? 0) * scale }} />;
        }
        return (
          <div key={e.id} style={style} className={`lh-el${selected === e.id ? ' selected' : ''}`}
            onPointerDown={onPointerDown ? (ev) => onPointerDown(ev, e, 'move') : undefined}>
            {inner}
            {selected === e.id && onPointerDown && <span className="lh-handle" onPointerDown={(ev) => { ev.stopPropagation(); onPointerDown(ev, e, 'resize'); }} />}
          </div>
        );
      })}
    </div>
  );
}

function Designer({ initial, branches, readOnly, onClose }: { initial: Letterhead; branches: { id: string; code: string; name: string }[]; readOnly: boolean; onClose: () => void }) {
  const [lh, setLh] = useState<Letterhead>(initial);
  const [sel, setSel] = useState<{ where: Where; id: string } | null>(null);
  const [history, setHistory] = useState<Design[]>([]);
  const [dirty, setDirty] = useState(false);
  const [scale, setScale] = useState(3);
  const [notice, setNotice] = useState<string | null>(null);
  const tenant = useLoad(() => api<{ name: string }>('/tenant'), []);
  const action = useAction();
  const pageRef = useRef<HTMLDivElement>(null);
  const d = lh.design;
  const branch = branches.find((b) => b.id === lh.branch_id) ?? branches[0];
  const vars = useMemo(() => ({ ...SAMPLE_VARS, lab_name: tenant.data?.name ?? SAMPLE_VARS.lab_name, branch_name: branch?.name ?? SAMPLE_VARS.branch_name }), [tenant.data, branch]);

  // Fit the page to the available width.
  useEffect(() => {
    const fit = () => setScale(Math.max(1.6, Math.min(3.4, ((pageRef.current?.parentElement?.clientWidth ?? 700) - 24) / PAGE_W)));
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, []);

  const update = useCallback((fn: (d: Design) => Design, record = true) => {
    setLh((cur) => {
      if (record) setHistory((h) => [...h.slice(-40), cur.design]);
      return { ...cur, design: fn(structuredClone(cur.design)) };
    });
    setDirty(true);
    setNotice(null);
  }, []);
  const undo = () => {
    const prev = history.at(-1);
    if (!prev) return;
    setHistory(history.slice(0, -1));
    setLh({ ...lh, design: prev });
    setDirty(true);
  };
  const selected = sel ? d[sel.where].elements.find((e) => e.id === sel.id) ?? null : null;
  const setEl = (patch: Partial<El>, record = true) => sel && update((x) => ({ ...x, [sel.where]: { ...x[sel.where], elements: x[sel.where].elements.map((e) => (e.id === sel.id ? { ...e, ...patch } : e)) } }), record);
  const add = (where: Where, el: Omit<El, 'id'>) => {
    const id = uid();
    update((x) => ({ ...x, [where]: { ...x[where], elements: [...x[where].elements, { ...el, id }] } }));
    setSel({ where, id });
  };
  const remove = () => sel && update((x) => ({ ...x, [sel.where]: { ...x[sel.where], elements: x[sel.where].elements.filter((e) => e.id !== sel.id) } }));
  const layer = (dir: 1 | -1) => sel && update((x) => {
    const els = [...x[sel.where].elements];
    const i = els.findIndex((e) => e.id === sel.id);
    const j = Math.max(0, Math.min(els.length - 1, i + dir));
    [els[i], els[j]] = [els[j], els[i]];
    return { ...x, [sel.where]: { ...x[sel.where], elements: els } };
  });
  const duplicate = () => selected && sel && add(sel.where, { ...selected, x: selected.x + 4, y: Math.min(selected.y + 4, d[sel.where].height - 2) });

  // Drag to move, corner handle to resize; 0.5 mm steps.
  const drag = useRef<{ where: Where; id: string; mode: 'move' | 'resize'; sx: number; sy: number; ox: number; oy: number; ow: number; oh: number } | null>(null);
  const onPointerDown = (where: Where) => (ev: RPointerEvent, el: El, mode: 'move' | 'resize') => {
    if (readOnly) return;
    ev.preventDefault();
    setSel({ where, id: el.id });
    setHistory((h) => [...h.slice(-40), lh.design]);
    drag.current = { where, id: el.id, mode, sx: ev.clientX, sy: ev.clientY, ox: el.x, oy: el.y, ow: el.w, oh: el.h };
    (ev.target as HTMLElement).setPointerCapture?.(ev.pointerId);
  };
  useEffect(() => {
    const move = (ev: PointerEvent) => {
      const g = drag.current;
      if (!g) return;
      const dx = Math.round(((ev.clientX - g.sx) / scale) * 2) / 2;
      const dy = Math.round(((ev.clientY - g.sy) / scale) * 2) / 2;
      setLh((cur) => ({
        ...cur,
        design: {
          ...cur.design,
          [g.where]: {
            ...cur.design[g.where],
            elements: cur.design[g.where].elements.map((e) => (e.id !== g.id ? e : g.mode === 'move'
              ? { ...e, x: Math.max(-5, Math.min(PAGE_W - 1, g.ox + dx)), y: Math.max(-5, Math.min(cur.design[g.where].height - 1, g.oy + dy)) }
              : { ...e, w: Math.max(1, g.ow + dx), h: e.type === 'line' ? 0 : Math.max(1, g.oh + dy) })),
          },
        },
      }));
      setDirty(true);
    };
    const up = () => (drag.current = null);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
  }, [scale]);

  // Keyboard: arrows nudge, Delete removes, Ctrl+Z undoes.
  useEffect(() => {
    const key = (ev: KeyboardEvent) => {
      const t = ev.target as HTMLElement;
      if (readOnly || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName)) return;
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'z') { ev.preventDefault(); undo(); return; }
      if (!selected) return;
      const step = ev.shiftKey ? 5 : 0.5;
      const moves: Record<string, Partial<El>> = { ArrowLeft: { x: selected.x - step }, ArrowRight: { x: selected.x + step }, ArrowUp: { y: selected.y - step }, ArrowDown: { y: selected.y + step } };
      if (moves[ev.key]) { ev.preventDefault(); setEl(moves[ev.key]); }
      if (ev.key === 'Delete' || ev.key === 'Backspace') { ev.preventDefault(); remove(); setSel(null); }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });

  const upload = async (e: ChangeEvent<HTMLInputElement>, use: (src: string) => void) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    try {
      use(await loadImage(f));
    } catch (err) {
      setNotice((err as Error).message);
    }
  };

  const save = async () => {
    const body = { name: lh.name, branch_id: lh.branch_id, design: lh.design, preprinted_paper: lh.preprinted_paper };
    const r = await action.run(() => (lh.id
      ? api<Letterhead>(`/letterheads/${lh.id}`, { method: 'PUT', body, headers: { 'If-Match': `"${lh.version}"` } })
      : api<Letterhead>('/letterheads', { body })));
    if (r) {
      setLh(r);
      setDirty(false);
      setNotice(r.active ? 'Saved. New reports use it.' : 'Saved. Choose "Use for reports" when it is ready.');
    }
  };
  const use = async () => {
    if (dirty) await save();
    const r = await action.run(() => api<Letterhead>(`/letterheads/${lh.id}/activate`, { method: 'POST' }));
    if (r) { setLh(r); setNotice('In use: every new report prints on this letterhead.'); }
  };
  const preview = async (plain: boolean) => {
    const win = window.open('', '_blank');
    const res = await action.run(() => api<Response>('/letterheads/preview', { body: { design: lh.design, branch_id: lh.branch_id, plain }, raw: true }));
    if (!res) return win?.close();
    const url = URL.createObjectURL(await res.blob());
    if (win) win.location.href = url;
  };

  const s = scale;
  const bodyTop = d.header.height + 4;
  const bodyBottom = d.footer.height + 10;

  return (
    <div className="lh-designer">
      <div className="lh-toolbar">
        <button className="ghost" onClick={() => { if (!dirty || window.confirm('Leave without saving?')) onClose(); }}>← Letterheads</button>
        <input className="lh-name" value={lh.name} disabled={readOnly} onChange={(e) => { setLh({ ...lh, name: e.target.value }); setDirty(true); }} aria-label="Letterhead name" />
        {!readOnly && (
          <>
            <button onClick={() => add('header', { type: 'text', x: d.margin, y: 4, w: 100, h: 9, text: 'New text', size: 14, color: '#15202b' })}>+ Text</button>
            <label className="btn">+ Image<input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => upload(e, (src) => add('header', { type: 'image', x: d.margin, y: 3, w: 30, h: 24, src }))} /></label>
            <button onClick={() => add('header', { type: 'line', x: d.margin, y: Math.max(d.header.height - 3, 1), w: PAGE_W - 2 * d.margin, h: 0, stroke: '#1f3a5f', stroke_w: 0.4 })}>+ Line</button>
            <button onClick={() => add('header', { type: 'box', x: 0, y: 0, w: PAGE_W, h: 10, fill: '#1f4e8c' })}>+ Box</button>
            <select value="" onChange={(e) => { if (e.target.value) add('header', { type: 'text', x: d.margin, y: 4, w: 90, h: 7, text: e.target.value, size: 11, color: '#15202b' }); }} aria-label="Insert field">
              <option value="">+ Lab detail…</option>
              {FIELDS.slice(0, 5).map(([v, n]) => <option key={v} value={v}>{n}</option>)}
            </select>
            <button className="ghost" disabled={!history.length} onClick={undo} title="Undo (Ctrl+Z)">Undo</button>
          </>
        )}
        <span className="grow" />
        <button onClick={() => preview(false)} disabled={action.busy}>Preview PDF</button>
        {!readOnly && <button className="primary" onClick={save} disabled={action.busy || !dirty}>Save</button>}
        {!readOnly && lh.id && !lh.active && <button className="primary" onClick={use} disabled={action.busy}>Use for reports</button>}
      </div>
      <Alert>{action.error}</Alert>
      <Alert kind="ok">{notice}</Alert>

      <div className="lh-work">
        <div className="lh-canvas-wrap">
          <div ref={pageRef} className="lh-page" style={{ width: PAGE_W * s, height: PAGE_H * s }} onPointerDown={(e) => { if (e.target === e.currentTarget) setSel(null); }}>
            <div className="lh-band header" style={{ top: 0 }}>
              <BandView band={d.header} scale={s} vars={vars} selected={sel?.where === 'header' ? sel.id : null} onPointerDown={onPointerDown('header')} />
            </div>
            {d.watermark && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={d.watermark.src} alt="" className="lh-watermark" style={{ width: d.watermark.width * s, opacity: d.watermark.opacity }} />
            )}
            <div className="lh-body" style={{ top: bodyTop * s, bottom: bodyBottom * s, left: d.margin * s, right: d.margin * s }}>
              <div className="lh-body-head"><b>Patient</b><span>Name · MRN · Age · Order</span></div>
              {Array.from({ length: 14 }, (_, i) => <div key={i} className="lh-body-line" style={{ width: `${60 + ((i * 37) % 40)}%` }} />)}
              <div className="lh-body-note">Report content goes here</div>
            </div>
            <div className="lh-band footer" style={{ top: (PAGE_H - d.footer.height - 8) * s }}>
              <BandView band={d.footer} scale={s} vars={vars} selected={sel?.where === 'footer' ? sel.id : null} onPointerDown={onPointerDown('footer')} />
              <div className="lh-pagelabel" style={{ left: d.margin * s, right: d.margin * s, fontSize: 7.5 * 0.3528 * s }}><span>Order no · MRN · version</span><span>Page 1 of 2</span></div>
            </div>
          </div>
        </div>

        <aside className="lh-panel">
          {selected && sel && !readOnly ? (
            <>
              <h3>{{ text: 'Text', image: 'Image', line: 'Line', box: 'Box' }[selected.type]} <span className="muted small">in the {sel.where}</span></h3>
              {selected.type === 'text' && (
                <>
                  <label className="field">Text<textarea rows={3} value={selected.text ?? ''} onChange={(e) => setEl({ text: e.target.value }, false)} dir="auto" /></label>
                  <div className="lh-chips">{FIELDS.filter(([v]) => sel.where === 'footer' || !v.includes('page')).map(([v, n]) => <button key={v} className="small ghost" onClick={() => setEl({ text: `${selected.text ?? ''}${v}` })}>{n}</button>)}</div>
                  <div className="lh-row">
                    <label className="field">Size<input type="number" min={4} max={72} step={0.5} value={selected.size ?? 10} onChange={(e) => setEl({ size: Number(e.target.value) })} /></label>
                    <label className="field">Colour<input type="color" value={selected.color || '#111111'} onChange={(e) => setEl({ color: e.target.value }, false)} /></label>
                    <label className="field">Font<select value={selected.font ?? 'sans'} onChange={(e) => setEl({ font: e.target.value as 'sans' | 'serif' })}><option value="sans">Sans</option><option value="serif">Serif</option></select></label>
                  </div>
                  <div className="btn-row">
                    <button className={`small ${selected.bold ? 'primary' : ''}`} onClick={() => setEl({ bold: !selected.bold })}><b>B</b></button>
                    <button className={`small ${selected.italic ? 'primary' : ''}`} onClick={() => setEl({ italic: !selected.italic })}><i>I</i></button>
                    {(['left', 'center', 'right'] as const).map((a) => <button key={a} className={`small ${(selected.align ?? 'left') === a ? 'primary' : ''}`} onClick={() => setEl({ align: a })}>{a}</button>)}
                  </div>
                </>
              )}
              {selected.type === 'image' && <label className="btn small">Replace image<input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => upload(e, (src) => setEl({ src }))} /></label>}
              {(selected.type === 'line' || selected.type === 'box') && (
                <div className="lh-row">
                  {selected.type === 'box' && <label className="field">Fill<input type="color" value={selected.fill || '#ffffff'} onChange={(e) => setEl({ fill: e.target.value }, false)} /></label>}
                  <label className="field">Line colour<input type="color" value={selected.stroke || '#1f3a5f'} onChange={(e) => setEl({ stroke: e.target.value }, false)} /></label>
                  <label className="field">Line (mm)<input type="number" min={0} max={5} step={0.1} value={selected.stroke_w ?? (selected.type === 'line' ? 0.4 : 0)} onChange={(e) => setEl({ stroke_w: Number(e.target.value) })} /></label>
                  {selected.type === 'box' && <label className="field">Corners<input type="number" min={0} max={50} step={0.5} value={selected.radius ?? 0} onChange={(e) => setEl({ radius: Number(e.target.value) })} /></label>}
                  {selected.type === 'box' && <button className="small ghost" onClick={() => setEl({ fill: '' })}>No fill</button>}
                </div>
              )}
              <div className="lh-row">
                {(['x', 'y', 'w', 'h'] as const).filter((k) => !(selected.type === 'line' && k === 'h')).map((k) => (
                  <label key={k} className="field">{{ x: 'Left', y: 'Top', w: 'Width', h: 'Height' }[k]} (mm)<input type="number" step={0.5} value={selected[k]} onChange={(e) => setEl({ [k]: Number(e.target.value) } as Partial<El>)} /></label>
                ))}
              </div>
              <div className="btn-row">
                <button className="small" onClick={() => setEl({ x: (PAGE_W - selected.w) / 2 })}>Centre on page</button>
                <button className="small" onClick={() => layer(1)}>Bring forward</button>
                <button className="small" onClick={() => layer(-1)}>Send back</button>
                <button className="small" onClick={duplicate}>Duplicate</button>
                <button className="small" onClick={() => {
                  const to: Where = sel.where === 'header' ? 'footer' : 'header';
                  update((x) => ({ ...x, [sel.where]: { ...x[sel.where], elements: x[sel.where].elements.filter((e) => e.id !== sel.id) }, [to]: { ...x[to], elements: [...x[to].elements, { ...selected, y: 1 }] } }));
                  setSel({ where: to, id: selected.id });
                }}>Move to {sel.where === 'header' ? 'footer' : 'header'}</button>
                <button className="small danger" onClick={() => { remove(); setSel(null); }}>Delete</button>
              </div>
              <p className="small muted">Drag on the page to move; drag the corner to resize. Arrow keys nudge by 0.5 mm (Shift: 5 mm).</p>
            </>
          ) : (
            <>
              <h3>Page</h3>
              <label className="field">For<select value={lh.branch_id ?? ''} disabled={readOnly} onChange={(e) => { setLh({ ...lh, branch_id: e.target.value || null }); setDirty(true); }}>
                <option value="">Whole lab</option>{branches.map((b) => <option key={b.id} value={b.id}>{b.name} only</option>)}
              </select></label>
              <label className="field">Header height: {d.header.height} mm<input type="range" min={0} max={80} disabled={readOnly} value={d.header.height} onChange={(e) => update((x) => ({ ...x, header: { ...x.header, height: Number(e.target.value) } }), false)} /></label>
              <label className="field">Footer height: {d.footer.height} mm<input type="range" min={0} max={60} disabled={readOnly} value={d.footer.height} onChange={(e) => update((x) => ({ ...x, footer: { ...x.footer, height: Number(e.target.value) } }), false)} /></label>
              <label className="field">Side margin: {d.margin} mm<input type="range" min={5} max={30} disabled={readOnly} value={d.margin} onChange={(e) => update((x) => ({ ...x, margin: Number(e.target.value) }), false)} /></label>
              <label className="check"><input type="checkbox" disabled={readOnly} checked={d.hide_lab_block ?? true} onChange={(e) => update((x) => ({ ...x, hide_lab_block: e.target.checked }))} />The letterhead shows the lab name (hide the report&apos;s own name line)</label>
              <h3 style={{ marginTop: 14 }}>Watermark</h3>
              {d.watermark ? (
                <>
                  <label className="field">Opacity<input type="range" min={0.02} max={0.5} step={0.01} disabled={readOnly} value={d.watermark.opacity} onChange={(e) => update((x) => ({ ...x, watermark: { ...x.watermark!, opacity: Number(e.target.value) } }), false)} /></label>
                  <label className="field">Width: {d.watermark.width} mm<input type="range" min={20} max={190} disabled={readOnly} value={d.watermark.width} onChange={(e) => update((x) => ({ ...x, watermark: { ...x.watermark!, width: Number(e.target.value) } }), false)} /></label>
                  {!readOnly && <button className="small ghost" onClick={() => update((x) => ({ ...x, watermark: null }))}>Remove watermark</button>}
                </>
              ) : !readOnly && <label className="btn small">Add a watermark image<input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => upload(e, (src) => update((x) => ({ ...x, watermark: { src, opacity: 0.08, width: 120 } })))} /></label>}
              <h3 style={{ marginTop: 14 }}>Paper</h3>
              <label className="check"><input type="checkbox" disabled={readOnly} checked={lh.preprinted_paper} onChange={(e) => { setLh({ ...lh, preprinted_paper: e.target.checked }); setDirty(true); }} />We also print on paper that already has our letterhead</label>
              <p className="small muted">Then every report is also kept without the letterhead, with the same spacing, for printing on that paper. {lh.preprinted_paper && <button className="small ghost" onClick={() => preview(true)}>Preview that copy</button>}</p>
              <p className="small muted">Tip: to use your existing printed letterhead, scan its top part and add it as one image across the header.</p>
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
