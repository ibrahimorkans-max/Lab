import { Logger } from '@nestjs/common';

export type Channel = 'sms' | 'whatsapp' | 'email';

export interface OutgoingMessage {
  channel: Channel;
  to: string;
  subject?: string | null;
  body: string;
  /** Our delivery id: providers that support it use it to drop a repeated request. */
  idempotencyKey: string;
}

export interface ProviderResult {
  provider: string;
  messageId: string;
}

/** Thrown for a provider error. `permanent` errors (bad number, blocked) are not retried. */
export class ProviderError extends Error {
  constructor(message: string, readonly permanent = false) {
    super(message);
  }
}

export interface NotificationProvider {
  readonly name: string;
  send(m: OutgoingMessage): Promise<ProviderResult>;
}

/**
 * Development and tests: nothing leaves the machine. Messages are kept in memory
 * and written to the log without their body (it may hold patient data or a code).
 */
export class LogProvider implements NotificationProvider {
  readonly name = 'log';
  readonly sent: OutgoingMessage[] = [];
  private readonly logger = new Logger('Notifications');
  private n = 0;

  async send(m: OutgoingMessage): Promise<ProviderResult> {
    this.sent.push(m);
    // NOTIFY_LOG_BODIES=1 is for local development only (to read sign-in codes); never set it where real patients are.
    this.logger.log(process.env.NOTIFY_LOG_BODIES === '1' ? `${m.channel} to ${m.to}: ${m.body}` : `${m.channel} to ${mask(m.to)} (${m.body.length} chars)`);
    return { provider: this.name, messageId: `log-${Date.now()}-${++this.n}` };
  }
}

/**
 * A gateway reached over HTTPS (an SMS aggregator, WhatsApp Business API relay or
 * email service). It receives one JSON message and answers with its message id.
 */
export class HttpProvider implements NotificationProvider {
  readonly name = 'http';
  constructor(private readonly url: string, private readonly token: string | undefined, private readonly fetchFn: typeof fetch = fetch) {}

  async send(m: OutgoingMessage): Promise<ProviderResult> {
    let res: Response;
    try {
      res = await this.fetchFn(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': m.idempotencyKey, ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
        body: JSON.stringify({ channel: m.channel, to: m.to, subject: m.subject ?? undefined, body: m.body, reference: m.idempotencyKey }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      throw new ProviderError(`Gateway unreachable: ${(e as Error).message}`);
    }
    const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
    if (!res.ok) throw new ProviderError(body.error ?? `Gateway answered ${res.status}`, res.status >= 400 && res.status < 500 && res.status !== 429);
    if (!body.id) throw new ProviderError('Gateway gave no message id');
    return { provider: this.name, messageId: String(body.id) };
  }
}

export function providerFromEnv(env: NodeJS.ProcessEnv = process.env): NotificationProvider {
  if (env.NOTIFY_PROVIDER === 'http' && env.NOTIFY_HTTP_URL) return new HttpProvider(env.NOTIFY_HTTP_URL, env.NOTIFY_HTTP_TOKEN);
  return new LogProvider();
}

export const mask = (to: string) => (to.includes('@') ? to.replace(/^(.).*(@.*)$/, '$1***$2') : `***${to.slice(-3)}`);
