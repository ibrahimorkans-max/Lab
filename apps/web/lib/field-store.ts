import Dexie, { Table } from 'dexie';

/**
 * The phlebotomist's phone (APT-003): the day's run sheet and everything done in
 * the field are kept in IndexedDB, so the app works for a whole day without a
 * connection and nothing is lost if the browser is closed.
 */

export interface FieldSpecimen {
  id: string;
  accession_no: string;
  specimen_type: string;
  container: string;
  status: string;
  tests: string | null;
}

export interface FieldVisit {
  id: string;
  status: string;
  starts_at: string;
  ends_at: string;
  tests: string[];
  notes: string | null;
  address: { line1: string; area?: string; city: string; landmark?: string } | null;
  lat: number | null;
  lng: number | null;
  charge_minor: number | null;
  order_no: string | null;
  patient: { id: string; mrn: string; given_name: string; family_name: string | null; sex: string; birth_date: string | null; phone: string | null };
  specimens: FieldSpecimen[];
  invoice?: { id: string; currency: string; total_minor: number; balance_minor: number; paid_minor: number };
}

export interface RunSheet {
  date: string;
  server_time: string;
  lab_name: string;
  branch_name: string;
  currency: string;
  collector: string;
  visits: FieldVisit[];
  /** Actions up to this one were already known to the server when the sheet was downloaded. */
  baseline_seq?: number;
}

export type ActionType = 'arrive' | 'collect' | 'pay' | 'complete' | 'fail';

export interface OutboxAction {
  id: string;
  seq: number;
  appointment_id: string;
  type: ActionType;
  at: string;
  data?: Record<string, unknown>;
  /** pending: not uploaded yet; applied / rejected: the branch server's answer. */
  state: 'pending' | 'applied' | 'rejected';
  detail?: string | null;
  receipt_no?: string;
}

interface Meta {
  key: string;
  value: unknown;
}

class FieldDb extends Dexie {
  meta!: Table<Meta, string>;
  outbox!: Table<OutboxAction, string>;

  constructor() {
    super('lims-field');
    this.version(1).stores({ meta: 'key', outbox: 'id, seq, state, appointment_id' });
  }
}

let instance: FieldDb | null = null;
const fdb = () => (instance ??= new FieldDb());

export const store = {
  async sheet(): Promise<RunSheet | null> {
    return ((await fdb().meta.get('sheet'))?.value as RunSheet) ?? null;
  },
  async saveSheet(s: RunSheet) {
    await fdb().meta.put({ key: 'sheet', value: s });
  },
  async session(): Promise<{ access_token: string; refresh_token: string; user: string } | null> {
    return ((await fdb().meta.get('session'))?.value as { access_token: string; refresh_token: string; user: string }) ?? null;
  },
  async saveSession(s: { access_token: string; refresh_token: string; user: string }) {
    await fdb().meta.put({ key: 'session', value: s });
  },
  async actions(): Promise<OutboxAction[]> {
    return fdb().outbox.orderBy('seq').toArray();
  },
  async lastSeq(): Promise<number> {
    return (await fdb().outbox.orderBy('seq').last())?.seq ?? 0;
  },
  async add(a: Omit<OutboxAction, 'id' | 'seq' | 'state'>): Promise<OutboxAction> {
    const last = await fdb().outbox.orderBy('seq').last();
    const row: OutboxAction = { ...a, id: crypto.randomUUID(), seq: (last?.seq ?? 0) + 1, state: 'pending' };
    await fdb().outbox.add(row);
    return row;
  },
  async settle(results: { id: string; outcome: 'applied' | 'rejected'; detail: string | null; receipt_no?: string }[]) {
    await fdb().transaction('rw', fdb().outbox, async () => {
      for (const r of results) await fdb().outbox.update(r.id, { state: r.outcome, detail: r.detail, receipt_no: r.receipt_no });
    });
  },
  /** Starting a new day: only once everything of the old one has been uploaded. */
  async clearDay() {
    if (await fdb().outbox.where('state').equals('pending').count()) throw new Error('Some of your work has not been uploaded yet.');
    await fdb().transaction('rw', fdb().outbox, fdb().meta, async () => {
      await fdb().outbox.clear();
      await fdb().meta.delete('sheet');
    });
  },
  async signOut() {
    await fdb().meta.delete('session');
  },
};

/** The visit as it is now on the phone: the downloaded state with the day's actions applied. */
export function localView(v: FieldVisit, actions: OutboxAction[], baseline = 0) {
  const mine = actions.filter((a) => a.appointment_id === v.id && a.state !== 'rejected' && a.seq > baseline);
  let status = v.status;
  const collected = new Set(v.specimens.filter((s) => !['to_collect', 'cancelled', 'rejected'].includes(s.status)).map((s) => s.id));
  let paid = 0;
  for (const a of mine) {
    if (a.type === 'arrive' && status === 'booked') status = 'arrived';
    if (a.type === 'complete') status = 'completed';
    if (a.type === 'fail') status = 'failed';
    if (a.type === 'collect') collected.add(String(a.data?.specimen_id));
    if (a.type === 'pay') paid += Number(a.data?.amount_minor ?? 0);
  }
  const balance = Math.max((v.invoice?.balance_minor ?? 0) - paid, 0);
  const rejected = actions.filter((a) => a.appointment_id === v.id && a.state === 'rejected');
  return { status, collected, balance, paidHere: paid, rejected, pending: mine.filter((a) => a.state === 'pending').length };
}
