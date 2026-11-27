/** Display helpers shared by the screens. */

export interface PatientSnapshot {
  mrn: string;
  given_name: string;
  family_name: string | null;
  sex: 'M' | 'F' | 'U';
  birth_date: string | null;
  birth_date_estimated?: boolean;
}

export const patientName = (p: { given_name: string; family_name?: string | null }) => [p.given_name, p.family_name].filter(Boolean).join(' ');

export const sexLabel = (s: string) => (s === 'M' ? 'Male' : s === 'F' ? 'Female' : 'Unknown');

export function ageFrom(birth: string | null | undefined, at = new Date()): string {
  if (!birth) return '—';
  const days = Math.floor((at.getTime() - Date.parse(`${birth.slice(0, 10)}T00:00:00Z`)) / 86_400_000);
  if (days < 31) return `${days} d`;
  if (days < 730) return `${Math.floor(days / 30.44)} mo`;
  return `${Math.floor(days / 365.25)} y`;
}

/** Money is stored in minor units (BIL-002); format for display only. */
export function money(minor: number, currency = 'PKR'): string {
  return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(minor / 100);
}

export function time(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function shortTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return d.toLocaleString(undefined, today ? { timeStyle: 'short' } : { dateStyle: 'short', timeStyle: 'short' });
}

export function relative(iso: string | null | undefined): string {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

export const FLAG_LABEL: Record<string, string> = { N: 'Normal', L: 'Low', H: 'High', LL: 'Critical low', HH: 'Critical high', A: 'Abnormal' };

export function intervalText(r: { low?: number; high?: number } | null | undefined, decimals?: number | null): string {
  if (!r) return '';
  const f = (v: number) => (decimals === null || decimals === undefined ? String(v) : v.toFixed(decimals));
  if (r.low !== undefined && r.high !== undefined) return `${f(r.low)} – ${f(r.high)}`;
  if (r.low !== undefined) return `≥ ${f(r.low)}`;
  if (r.high !== undefined) return `≤ ${f(r.high)}`;
  return '';
}

export const STATUS_LABEL: Record<string, string> = {
  registered: 'Registered',
  collected: 'Collected',
  in_process: 'In process',
  resulted: 'Resulted',
  verified: 'Verified',
  authorized: 'Authorized',
  reported: 'Reported',
  cancelled: 'Cancelled',
  to_collect: 'To collect',
  in_transit: 'In transit',
  received: 'Received',
  stored: 'Stored',
  rejected: 'Rejected',
  pending: 'Pending',
  entered: 'Entered',
  preliminary: 'Preliminary',
  final: 'Final',
  corrected: 'Corrected',
};
