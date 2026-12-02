/**
 * Talks to the LIMS API. In production the page and the API share an origin
 * (the API serves this app); in development NEXT_PUBLIC_API_BASE points at it.
 *
 * Tokens live in sessionStorage: they survive a reload but end with the tab, which
 * suits shared lab workstations. An expired access token is refreshed once and the
 * request retried. A sensitive action answered with `reauth_required` asks the user
 * for their password through the registered prompt, then retries (IAM-007).
 */
import { cacheGet, cachePut, enqueue, isCacheable, OutboxKind, setDegraded } from './workstation';

export const API_BASE = process.env.NEXT_PUBLIC_API_BASE ?? '';

export interface Problem {
  status: number;
  code: string;
  title?: string;
  detail?: string;
  errors?: unknown[];
  [k: string]: unknown;
}

export class ApiError extends Error {
  constructor(readonly problem: Problem) {
    super(problem.detail ?? problem.title ?? problem.code);
  }
  get code() {
    return this.problem.code;
  }
  get status() {
    return this.problem.status;
  }
}

/** The server could not be reached at all (not an HTTP error). */
export class NetworkError extends Error {}

interface Tokens {
  access_token: string;
  refresh_token: string;
}

const KEY = 'lims.session';

export const tokens = {
  get(): Tokens | null {
    try {
      const raw = sessionStorage.getItem(KEY);
      return raw ? (JSON.parse(raw) as Tokens) : null;
    } catch {
      return null;
    }
  },
  set(t: Tokens) {
    try {
      sessionStorage.setItem(KEY, JSON.stringify({ access_token: t.access_token, refresh_token: t.refresh_token }));
    } catch {
      /* private mode: the session lasts for this page only */
    }
  },
  clear() {
    try {
      sessionStorage.removeItem(KEY);
    } catch {
      /* ignore */
    }
  },
};

type ReauthPrompt = () => Promise<boolean>;
let reauthPrompt: ReauthPrompt | null = null;
/** The app shell registers a dialog that asks for the password and calls /auth/reauth. */
export const setReauthPrompt = (p: ReauthPrompt | null): void => {
  reauthPrompt = p;
};

type SessionEnded = (reason: string) => void;
let onSessionEnded: SessionEnded = () => {};
export const setSessionEndedHandler = (h: SessionEnded): void => {
  onSessionEnded = h;
};

const SESSION_OVER = new Set(['session_invalid', 'offline_credentials_expired', 'unauthenticated']);

let refreshing: Promise<boolean> | null = null;

async function refresh(): Promise<boolean> {
  const t = tokens.get();
  if (!t) return false;
  refreshing ??= (async () => {
    try {
      const res = await fetch(`${API_BASE}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refresh_token: t.refresh_token }),
      });
      if (!res.ok) return false;
      tokens.set(await res.json());
      return true;
    } catch {
      return false;
    } finally {
      setTimeout(() => (refreshing = null), 0);
    }
  })();
  return refreshing;
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** Return the raw Response (for PDFs). */
  raw?: boolean;
  /**
   * SYN-041: this capture may be kept on the workstation if the branch server
   * cannot be reached, and sent later. The call then resolves to `{ queued: true }`.
   */
  offline?: { kind: OutboxKind; label: string; ref: string };
}

/** What a capture saved on this workstation (Degraded mode) resolves to. */
export interface Queued {
  queued: true;
  local_id: string;
}
export const isQueued = (v: unknown): v is Queued => !!v && typeof v === 'object' && (v as Queued).queued === true;

/** The signed-in user's id, read from the access token (for the outbox owner). */
export function currentUserId(): string | null {
  const t = tokens.get();
  try {
    return t ? (JSON.parse(atob(t.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub as string) : null;
  } catch {
    return null;
  }
}

export async function api<T = unknown>(path: string, opts: RequestOptions = {}, attempt = 0): Promise<T> {
  const t = tokens.get();
  const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST');
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/api/v1${path}`, {
      method,
      headers: {
        ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(t ? { authorization: `Bearer ${t.access_token}` } : {}),
        ...opts.headers,
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  } catch {
    setDegraded(true);
    if (method === 'GET' && isCacheable(path)) {
      const hit = await cacheGet<T>(path);
      if (hit) return hit.value;
    }
    const user = currentUserId();
    if (opts.offline && method !== 'GET' && user) {
      const item = await enqueue({ ...opts.offline, method, path, body: opts.body ?? null, user });
      return { queued: true, local_id: item.id } as T;
    }
    throw new NetworkError('The server cannot be reached. Check the network connection to the branch server.');
  }
  setDegraded(false);

  if (res.ok) {
    if (opts.raw) return res as unknown as T;
    if (res.status === 204) return undefined as T;
    const json = (await res.json()) as T;
    if (method === 'GET' && isCacheable(path)) void cachePut(path, json);
    return json;
  }

  const problem: Problem = await res.json().catch(() => ({ status: res.status, code: 'error', title: res.statusText }));
  if (res.status === 401 && problem.code === 'token_invalid' && attempt === 0 && (await refresh())) {
    return api<T>(path, opts, 1);
  }
  if (res.status === 401 && (SESSION_OVER.has(problem.code) || problem.code === 'token_invalid')) {
    tokens.clear();
    onSessionEnded(problem.code === 'offline_credentials_expired' ? (problem.detail ?? 'Session ended') : 'Your session has ended. Please sign in again.');
  }
  if (res.status === 403 && problem.code === 'reauth_required' && attempt < 2 && reauthPrompt && (await reauthPrompt())) {
    return api<T>(path, opts, attempt + 1);
  }
  throw new ApiError(problem);
}

/** For replaying the outbox: the raw answer, with one token refresh. Throws only when there is no connection. */
export async function send(method: string, path: string, body: unknown): Promise<Response> {
  const go = () => {
    const t = tokens.get();
    return fetch(`${API_BASE}/api/v1${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(t ? { authorization: `Bearer ${t.access_token}` } : {}) },
      body: body === null || body === undefined ? undefined : JSON.stringify(body),
    });
  };
  let res = await go();
  if (res.status === 401 && (await res.clone().json().catch(() => ({}))).code === 'token_invalid' && (await refresh())) res = await go();
  return res;
}

/** A readable message for any error thrown by `api`. */
export function messageOf(e: unknown): string {
  if (e instanceof ApiError) {
    const errs = e.problem.errors;
    if (Array.isArray(errs) && errs.length) return errs.join('. ');
    return e.message;
  }
  if (e instanceof Error) return e.message;
  return 'Something went wrong';
}

export async function login(tenant: string, username: string, password: string, totp?: string) {
  const res = await fetch(`${API_BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tenant, username, password, ...(totp ? { totp } : {}) }),
  }).catch(() => {
    throw new NetworkError('The server cannot be reached.');
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(body as Problem);
  tokens.set(body as Tokens);
}

export async function logout() {
  await api('/auth/logout', { method: 'POST' }).catch(() => {});
  tokens.clear();
}

/**
 * Opens a stored report PDF in a new tab. The request needs the auth header, so the
 * PDF is fetched first. Browsers only allow a new tab opened directly by a click, so
 * callers that wait for something first pass a tab they opened at click time.
 */
export async function openPdf(versionId: string, win: Window | null = window.open('', '_blank'), variant: 'letterhead' | 'plain' = 'letterhead') {
  const res = await api<Response>(`/reports/versions/${versionId}/pdf${variant === 'plain' ? '?variant=plain' : ''}`, { raw: true });
  const url = URL.createObjectURL(await res.blob());
  if (win) win.location.href = url;
  else window.location.href = url;
}
