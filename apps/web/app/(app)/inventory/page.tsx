'use client';

import { FormEvent, Fragment, useState } from 'react';
import { Alert, Dialog, Empty, Loading, useAction, useLoad } from '@/components/ui';
import { api } from '@/lib/api';
import { shortTime } from '@/lib/format';
import { useSession } from '@/lib/session';

interface Lot { id: string; lot_no: string; expiry_date: string | null; location: string | null; balance: number; expired: boolean }
interface StockItem {
  id: string; code: string; name: string; kind: string; unit: string; pack_size: number; min: number; reorder: number;
  on_hand: number; expired_on_hand: number; low: boolean; lots: Lot[];
}
interface Item {
  id: string; code: string; name: string; kind: 'reagent' | 'consumable' | 'equipment'; unit: string; pack_size: number; default_min: number; default_reorder: number;
  consumption: { test_code: string; qty: number }[]; status: string; version: number;
}
interface Alerts {
  expiry_days: number;
  low_stock: { item_id: string; code: string; name: string; unit: string; on_hand: number; min: number; reorder: number }[];
  expiring: { id: string; lot_no: string; expiry_date: string; code: string; name: string; balance: number; unit: string }[];
  expired: { id: string; lot_no: string; expiry_date: string; code: string; name: string; balance: number; unit: string }[];
  negative: { id: string; lot_no: string; code: string; name: string; balance: number; unit: string }[];
}
interface Po {
  id: string; po_no: string; status: string; supplier: string | null; note: string | null; requested_by_name: string; requested_at: string;
  lines: { id: string; item_id: string; code: string; name: string; unit: string; pack_size: number; packs: number; received_packs: number }[];
  receipts: { id: string; line_id: string; packs: number; received_at: string; lot_no: string; expiry_date: string | null }[];
}

const MOVES: Record<string, string> = { issue: 'Issue to a bench', adjust: 'Adjust after a count', waste: 'Waste / damaged', transfer_out: 'Transfer to another branch', expire: 'Write off expired' };
const PO_STATUS: Record<string, string> = { requested: 'Requested', ordered: 'Ordered', partially_received: 'Partly received', received: 'Received', cancelled: 'Cancelled' };

/** Spec module 13 (UI-016): stock by lot, alerts, purchasing; the item master in the cloud. */
export default function InventoryPage() {
  const { me, can } = useSession();
  const node = me.mode === 'node';
  const [tab, setTab] = useState<'stock' | 'alerts' | 'purchases' | 'items'>(node ? 'stock' : 'items');
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Inventory</h1>
          <p>{node ? 'Stock is the sum of each lot’s movements. Reagents are used up automatically when results are entered.' : 'The item master is shared by every branch. Stock is kept on each branch server.'}</p>
        </div>
      </div>
      <div className="tabs" role="tablist">
        {(node ? (['stock', 'alerts', 'purchases', 'items'] as const) : (['items'] as const)).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
            {{ stock: 'Stock', alerts: 'Alerts', purchases: 'Purchases', items: 'Items' }[t]}
          </button>
        ))}
      </div>
      {tab === 'stock' && <StockTab manage={can('inventory:manage')} />}
      {tab === 'alerts' && <AlertsTab />}
      {tab === 'purchases' && <PurchasesTab manage={can('inventory:manage')} />}
      {tab === 'items' && <ItemsTab manage={can('inventory:manage') && !node} />}
    </>
  );
}

function StockTab({ manage }: { manage: boolean }) {
  const stock = useLoad(() => api<{ items: StockItem[] }>('/inventory/stock'), []);
  const [open, setOpen] = useState<string | null>(null);
  const [moving, setMoving] = useState<{ item: StockItem; lot: Lot } | null>(null);
  const [adding, setAdding] = useState<StockItem | null | 'pick'>(null);
  const [history, setHistory] = useState<Lot | null>(null);
  return (
    <div className="card flush">
      <div className="card-head"><h2>Stock</h2>{manage && <button className="small" onClick={() => setAdding('pick')}>Add stock…</button>}</div>
      <Alert>{stock.error}</Alert>
      {!stock.data ? <Loading /> : !stock.data.items.length ? <Empty>No items yet. Items are added in the cloud.</Empty> : (
        <table className="data">
          <thead><tr><th>Item</th><th>Kind</th><th className="num">On hand</th><th className="num">Minimum</th><th>Lots</th><th /></tr></thead>
          <tbody>
            {stock.data.items.map((it) => (
              <Fragment key={it.id}>
                <tr>
                  <td><button className="linkish" onClick={() => setOpen(open === it.id ? null : it.id)} aria-expanded={open === it.id}>{open === it.id ? '▾' : '▸'} {it.name}</button> <span className="mono small muted">{it.code}</span></td>
                  <td className="small">{it.kind}</td>
                  <td className="num">{it.on_hand} {it.unit}{it.low && <span className="badge warn" style={{ marginLeft: 6 }}>low</span>}</td>
                  <td className="num">{it.min}</td>
                  <td className="small">{it.lots.length}{it.expired_on_hand > 0 && <span className="badge danger" style={{ marginLeft: 6 }}>{it.expired_on_hand} expired</span>}</td>
                  <td className="right">{manage && <button className="small ghost" onClick={() => setAdding(it)}>Add lot</button>}</td>
                </tr>
                {open === it.id && it.lots.map((l) => (
                  <tr key={l.id} className="sub">
                    <td colSpan={2} className="small">Lot <span className="mono">{l.lot_no}</span>{l.location && ` · ${l.location}`}</td>
                    <td className={`num ${l.balance < 0 ? 'warn-text' : ''}`}>{l.balance} {it.unit}</td>
                    <td className="small">{l.expiry_date ? <>expires {l.expiry_date}{l.expired && <span className="badge danger" style={{ marginLeft: 6 }}>expired</span>}</> : 'no expiry'}</td>
                    <td />
                    <td className="right nowrap">
                      <button className="small ghost" onClick={() => setHistory(l)}>Movements</button>
                      {manage && <button className="small" onClick={() => setMoving({ item: it, lot: l })}>Move…</button>}
                    </td>
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
      {moving && <MoveDialog {...moving} onClose={() => setMoving(null)} onDone={() => { setMoving(null); stock.reload(); }} />}
      {adding && <AddStockDialog items={stock.data?.items ?? []} item={adding === 'pick' ? null : adding} onClose={() => setAdding(null)} onDone={() => { setAdding(null); stock.reload(); }} />}
      {history && <HistoryDialog lot={history} onClose={() => setHistory(null)} />}
    </div>
  );
}

function MoveDialog({ item, lot, onClose, onDone }: { item: StockItem; lot: Lot; onClose: () => void; onDone: () => void }) {
  const [type, setType] = useState(lot.expired ? 'expire' : 'issue');
  const [qty, setQty] = useState(lot.expired ? String(Math.max(lot.balance, 0)) : '');
  const [reason, setReason] = useState('');
  const [transferNo, setTransferNo] = useState('');
  const { busy, error, run } = useAction();
  const n = Number(qty);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = { type, qty: n, reason: reason || undefined, transfer_no: transferNo || undefined };
    if (await run(() => api(`/inventory/lots/${lot.id}/movements`, { body }))) onDone();
  };
  const after = lot.balance + (type === 'adjust' ? n : -n);
  return (
    <Dialog title={`${item.name} · lot ${lot.lot_no}`} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="body">
          <Alert>{error}</Alert>
          <p className="muted">In stock: {lot.balance} {item.unit}</p>
          <div className="form-grid">
            <label className="field">What<select value={type} onChange={(e) => setType(e.target.value)}>{Object.entries(MOVES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
            <label className="field">{type === 'adjust' ? 'Change (+ or −)' : 'Quantity'} ({item.unit})<input inputMode="numeric" required value={qty} onChange={(e) => setQty(e.target.value)} /></label>
            {type === 'transfer_out' && <label className="field">Transfer number<input required value={transferNo} onChange={(e) => setTransferNo(e.target.value)} /></label>}
            <label className="field wide">Reason{type === 'issue' ? ' (optional)' : ''}<input required={type !== 'issue'} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
          </div>
          {Number.isInteger(n) && n !== 0 && <p className={after < 0 ? 'warn-text' : 'muted'}>After this: {after} {item.unit}{after < 0 ? ' — below zero; it will be flagged for a stock count' : ''}</p>}
        </div>
        <footer><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !Number.isInteger(n) || n === 0}>Save</button></footer>
      </form>
    </Dialog>
  );
}

function AddStockDialog({ items, item, onClose, onDone }: { items: StockItem[]; item: StockItem | null; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ item_id: item?.id ?? '', lot_no: '', expiry_date: '', location: '', qty: '', source: 'opening', transfer_no: '' });
  const { busy, error, run } = useAction();
  const sel = items.find((i) => i.id === f.item_id);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = { ...f, qty: Number(f.qty), expiry_date: f.expiry_date || undefined, location: f.location || undefined, transfer_no: f.transfer_no || undefined };
    if (await run(() => api('/inventory/stock', { body }))) onDone();
  };
  return (
    <Dialog title="Add stock without a purchase order" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="body">
          <Alert>{error}</Alert>
          <div className="form-grid">
            <label className="field wide">Item<select required value={f.item_id} onChange={(e) => setF({ ...f, item_id: e.target.value })}><option value="">Choose…</option>{items.map((i) => <option key={i.id} value={i.id}>{i.name} ({i.code})</option>)}</select></label>
            <label className="field">Source<select value={f.source} onChange={(e) => setF({ ...f, source: e.target.value })}><option value="opening">Opening stock</option><option value="transfer_in">Transfer from another branch</option></select></label>
            {f.source === 'transfer_in' && <label className="field">Transfer number<input required value={f.transfer_no} onChange={(e) => setF({ ...f, transfer_no: e.target.value })} /></label>}
            <label className="field">Lot number<input required value={f.lot_no} onChange={(e) => setF({ ...f, lot_no: e.target.value })} /></label>
            <label className="field">Expiry{sel?.kind === 'reagent' ? '' : ' (optional)'}<input type="date" required={sel?.kind === 'reagent'} value={f.expiry_date} onChange={(e) => setF({ ...f, expiry_date: e.target.value })} /></label>
            <label className="field">Quantity{sel ? ` (${sel.unit})` : ''}<input inputMode="numeric" required value={f.qty} onChange={(e) => setF({ ...f, qty: e.target.value })} /></label>
            <label className="field">Location<input value={f.location} onChange={(e) => setF({ ...f, location: e.target.value })} placeholder="e.g. Fridge 1" /></label>
          </div>
        </div>
        <footer><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy}>Add</button></footer>
      </form>
    </Dialog>
  );
}

function HistoryDialog({ lot, onClose }: { lot: Lot; onClose: () => void }) {
  const h = useLoad(() => api<{ items: { id: string; seq: number; type: string; qty: number; balance_after: number; negative_balance: boolean; reason: string | null; at: string; by_name: string | null }[] }>(`/inventory/lots/${lot.id}/movements`), []);
  return (
    <Dialog title={`Lot ${lot.lot_no}: movements`} onClose={onClose} wide>
      <div className="body">
        {!h.data ? <Loading /> : (
          <table className="data">
            <thead><tr><th>#</th><th>When</th><th>Type</th><th className="num">Qty</th><th className="num">Balance</th><th>Reason</th><th>By</th></tr></thead>
            <tbody>
              {h.data.items.map((m) => (
                <tr key={m.id}>
                  <td className="small muted">{m.seq}</td><td className="nowrap">{shortTime(m.at)}</td><td>{m.type}</td>
                  <td className="num">{m.qty > 0 ? `+${m.qty}` : m.qty}</td>
                  <td className={`num ${m.negative_balance ? 'warn-text' : ''}`}>{m.balance_after}</td>
                  <td className="small">{m.reason}</td><td className="small">{m.by_name ?? 'automatic'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <footer><button onClick={onClose}>Close</button></footer>
    </Dialog>
  );
}

function AlertsTab() {
  const a = useLoad(() => api<Alerts>('/inventory/alerts'), []);
  if (!a.data) return <>{a.error ? <Alert>{a.error}</Alert> : <Loading />}</>;
  const d = a.data;
  const section = (title: string, empty: string, rows: { key: string; cells: (string | number)[] }[], head: string[]) => (
    <div className="card flush" style={{ marginBottom: 14 }}>
      <div className="card-head"><h2>{title}</h2><span className="badge">{rows.length}</span></div>
      {!rows.length ? <Empty>{empty}</Empty> : (
        <table className="data"><thead><tr>{head.map((h) => <th key={h}>{h}</th>)}</tr></thead>
          <tbody>{rows.map((r) => <tr key={r.key}>{r.cells.map((c, i) => <td key={i}>{c}</td>)}</tr>)}</tbody></table>
      )}
    </div>
  );
  return (
    <>
      {section('Below zero', 'No lot is below zero.', d.negative.map((l) => ({ key: l.id, cells: [l.name, l.lot_no, `${l.balance} ${l.unit}`] })), ['Item', 'Lot', 'Balance'])}
      {section('Low stock', 'Every item is above its minimum.', d.low_stock.map((l) => ({ key: l.item_id, cells: [l.name, `${l.on_hand} ${l.unit}`, l.min, l.reorder] })), ['Item', 'On hand', 'Minimum', 'Reorder qty'])}
      {section(`Expiring within ${d.expiry_days} days`, 'Nothing expires soon.', d.expiring.map((l) => ({ key: l.id, cells: [l.name, l.lot_no, l.expiry_date, `${l.balance} ${l.unit}`] })), ['Item', 'Lot', 'Expires', 'In stock'])}
      {section('Expired, still in stock', 'No expired stock.', d.expired.map((l) => ({ key: l.id, cells: [l.name, l.lot_no, l.expiry_date, `${l.balance} ${l.unit}`] })), ['Item', 'Lot', 'Expired', 'In stock'])}
    </>
  );
}

function PurchasesTab({ manage }: { manage: boolean }) {
  const pos = useLoad(() => api<{ items: Po[] }>('/inventory/purchase-orders'), []);
  const [requesting, setRequesting] = useState(false);
  const [receiving, setReceiving] = useState<Po | null>(null);
  const action = useAction();
  const order = async (po: Po) => {
    const supplier = window.prompt('Supplier for this order', po.supplier ?? '');
    if (supplier && supplier.trim().length >= 2 && (await action.run(() => api(`/inventory/purchase-orders/${po.id}/order`, { body: { supplier: supplier.trim() } })))) pos.reload();
  };
  const cancel = async (po: Po) => {
    const reason = window.prompt('Why cancel this purchase order?');
    if (reason && reason.trim().length >= 3 && (await action.run(() => api(`/inventory/purchase-orders/${po.id}/cancel`, { body: { reason: reason.trim() } })))) pos.reload();
  };
  return (
    <div className="card flush">
      <div className="card-head"><h2>Purchase orders</h2><button className="small" onClick={() => setRequesting(true)}>Request items…</button></div>
      <Alert>{action.error ?? pos.error}</Alert>
      {!pos.data ? <Loading /> : !pos.data.items.length ? <Empty>No purchase orders.</Empty> : (
        <table className="data">
          <thead><tr><th>No.</th><th>Status</th><th>Items</th><th>Supplier</th><th>Requested</th><th /></tr></thead>
          <tbody>
            {pos.data.items.map((po) => (
              <tr key={po.id}>
                <td className="mono">{po.po_no}</td>
                <td><span className={`badge ${po.status === 'received' ? 'ok' : po.status === 'cancelled' ? '' : 'info'}`}>{PO_STATUS[po.status]}</span></td>
                <td className="small">{po.lines.map((l) => `${l.name} ${l.received_packs}/${l.packs}`).join(', ')}</td>
                <td>{po.supplier ?? '—'}</td>
                <td className="small">{po.requested_by_name}, {shortTime(po.requested_at)}</td>
                <td className="right nowrap">
                  {manage && po.status === 'requested' && <button className="small" onClick={() => order(po)}>Order…</button>}
                  {manage && ['ordered', 'partially_received'].includes(po.status) && <button className="small" onClick={() => setReceiving(po)}>Receive…</button>}
                  {manage && ['requested', 'ordered'].includes(po.status) && <button className="small ghost" onClick={() => cancel(po)}>Cancel</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {requesting && <RequestDialog onClose={() => setRequesting(false)} onDone={() => { setRequesting(false); pos.reload(); }} />}
      {receiving && <ReceiveDialog po={receiving} onClose={() => setReceiving(null)} onDone={() => { setReceiving(null); pos.reload(); }} />}
    </div>
  );
}

function RequestDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const items = useLoad(() => api<{ items: Item[] }>('/inventory/items'), []);
  const [lines, setLines] = useState([{ item_id: '', packs: '1' }]);
  const [note, setNote] = useState('');
  const { busy, error, run } = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = { note: note || undefined, lines: lines.filter((l) => l.item_id).map((l) => ({ item_id: l.item_id, packs: Number(l.packs) })) };
    if (await run(() => api('/inventory/purchase-orders', { body }))) onDone();
  };
  const active = items.data?.items.filter((i) => i.status === 'active') ?? [];
  return (
    <Dialog title="Request items" onClose={onClose} wide>
      <form onSubmit={submit}>
        <div className="body">
          <Alert>{error}</Alert>
          {lines.map((l, i) => (
            <div key={i} className="form-grid" style={{ marginBottom: 8 }}>
              <label className="field">Item<select required={i === 0} value={l.item_id} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, item_id: e.target.value } : x)))}>
                <option value="">Choose…</option>{active.map((it) => <option key={it.id} value={it.id}>{it.name} (pack of {it.pack_size} {it.unit})</option>)}</select></label>
              <label className="field">Packs<input inputMode="numeric" value={l.packs} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, packs: e.target.value } : x)))} /></label>
            </div>
          ))}
          <button type="button" className="small" onClick={() => setLines([...lines, { item_id: '', packs: '1' }])}>Add item</button>
          <label className="field" style={{ marginTop: 10 }}>Note<input value={note} onChange={(e) => setNote(e.target.value)} /></label>
        </div>
        <footer><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy}>Send request</button></footer>
      </form>
    </Dialog>
  );
}

function ReceiveDialog({ po, onClose, onDone }: { po: Po; onClose: () => void; onDone: () => void }) {
  const due = po.lines.filter((l) => l.received_packs < l.packs);
  const [rows, setRows] = useState(due.map((l) => ({ line_id: l.id, packs: String(l.packs - l.received_packs), lot_no: '', expiry_date: '', location: '' })));
  const { busy, error, run } = useAction();
  const set = (i: number, k: string, v: string) => setRows(rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const lines = rows.filter((r) => Number(r.packs) > 0).map((r) => ({ ...r, packs: Number(r.packs), expiry_date: r.expiry_date || undefined, location: r.location || undefined }));
    if (await run(() => api(`/inventory/purchase-orders/${po.id}/receipts`, { body: { lines } }))) onDone();
  };
  return (
    <Dialog title={`Receive ${po.po_no}`} onClose={onClose} wide>
      <form onSubmit={submit}>
        <div className="body">
          <Alert>{error}</Alert>
          <table className="data">
            <thead><tr><th>Item</th><th>Packs now</th><th>Lot</th><th>Expiry</th><th>Location</th></tr></thead>
            <tbody>
              {due.map((l, i) => (
                <tr key={l.id}>
                  <td>{l.name}<div className="small muted">{l.received_packs}/{l.packs} received · pack of {l.pack_size} {l.unit}</div></td>
                  <td><input aria-label="Packs" inputMode="numeric" value={rows[i].packs} onChange={(e) => set(i, 'packs', e.target.value)} style={{ width: 60 }} /></td>
                  <td><input aria-label="Lot number" value={rows[i].lot_no} required={Number(rows[i].packs) > 0} onChange={(e) => set(i, 'lot_no', e.target.value)} style={{ width: 110 }} /></td>
                  <td><input aria-label="Expiry" type="date" value={rows[i].expiry_date} onChange={(e) => set(i, 'expiry_date', e.target.value)} /></td>
                  <td><input aria-label="Location" value={rows[i].location} onChange={(e) => set(i, 'location', e.target.value)} style={{ width: 100 }} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="small muted">Set packs to 0 for anything that did not arrive. The rest stays due on this order.</p>
        </div>
        <footer><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy}>Receive</button></footer>
      </form>
    </Dialog>
  );
}

function ItemsTab({ manage }: { manage: boolean }) {
  const items = useLoad(() => api<{ items: Item[] }>('/inventory/items'), []);
  const [editing, setEditing] = useState<Item | null | 'new'>(null);
  return (
    <div className="card flush">
      <div className="card-head"><h2>Items</h2>{manage && <button className="small" onClick={() => setEditing('new')}>Add item</button>}</div>
      {!manage && <div style={{ padding: '0 16px' }}><Alert kind="info">Items are edited in the cloud and reach this branch server with the next sync.</Alert></div>}
      {!items.data ? <Loading /> : !items.data.items.length ? <Empty>No items yet.</Empty> : (
        <table className="data">
          <thead><tr><th>Code</th><th>Name</th><th>Kind</th><th>Pack</th><th className="num">Min</th><th>Used by tests</th><th /></tr></thead>
          <tbody>
            {items.data.items.map((i) => (
              <tr key={i.id} className={i.status === 'inactive' ? 'muted' : ''}>
                <td className="mono">{i.code}</td><td>{i.name}</td><td className="small">{i.kind}</td><td className="small">{i.pack_size} {i.unit}</td>
                <td className="num">{i.default_min}</td>
                <td className="small">{i.consumption.map((c) => `${c.test_code} ×${c.qty}`).join(', ') || '—'}</td>
                <td className="right">{manage && <button className="small" onClick={() => setEditing(i)}>Edit</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {editing && <ItemDialog item={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onDone={() => { setEditing(null); items.reload(); }} />}
    </div>
  );
}

function ItemDialog({ item, onClose, onDone }: { item: Item | null; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({
    code: item?.code ?? '', name: item?.name ?? '', kind: item?.kind ?? 'reagent', unit: item?.unit ?? 'test', pack_size: String(item?.pack_size ?? 100),
    default_min: String(item?.default_min ?? 0), default_reorder: String(item?.default_reorder ?? 0), status: item?.status ?? 'active',
    consumption: (item?.consumption ?? []).map((c) => `${c.test_code}:${c.qty}`).join(', '),
  });
  const { busy, error, run } = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const consumption = f.consumption.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
      const [code, qty] = s.split(':');
      return { test_code: code.trim().toUpperCase(), qty: Number(qty ?? 1) };
    });
    const body = { ...f, pack_size: Number(f.pack_size), default_min: Number(f.default_min), default_reorder: Number(f.default_reorder), consumption };
    const req = item ? api(`/inventory/items/${item.id}`, { method: 'PATCH', body, headers: { 'If-Match': `"${item.version}"` } }) : api('/inventory/items', { body });
    if (await run(() => req)) onDone();
  };
  return (
    <Dialog title={item ? `Edit ${item.code}` : 'Add item'} onClose={onClose} wide>
      <form onSubmit={submit}>
        <div className="body">
          <Alert>{error}</Alert>
          <div className="form-grid">
            <label className="field">Code<input required disabled={!!item} value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} /></label>
            <label className="field">Name<input required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
            <label className="field">Kind<select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as Item['kind'] })}><option value="reagent">Reagent</option><option value="consumable">Consumable</option><option value="equipment">Equipment</option></select></label>
            <label className="field">Counted in<input required value={f.unit} onChange={(e) => setF({ ...f, unit: e.target.value })} placeholder="test, mL, pcs" /></label>
            <label className="field">Pack size<input inputMode="numeric" required value={f.pack_size} onChange={(e) => setF({ ...f, pack_size: e.target.value })} /></label>
            <label className="field">Minimum<input inputMode="numeric" value={f.default_min} onChange={(e) => setF({ ...f, default_min: e.target.value })} /></label>
            <label className="field">Reorder quantity<input inputMode="numeric" value={f.default_reorder} onChange={(e) => setF({ ...f, default_reorder: e.target.value })} /></label>
            <label className="field">Status<select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}><option value="active">Active</option><option value="inactive">Inactive</option></select></label>
            <label className="field wide">Used by tests<input value={f.consumption} onChange={(e) => setF({ ...f, consumption: e.target.value })} placeholder="GLUF:1, LIPID:2" /><span className="hint">Test code and quantity used per test; consumed when its result is first entered</span></label>
          </div>
        </div>
        <footer><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy}>Save</button></footer>
      </form>
    </Dialog>
  );
}
