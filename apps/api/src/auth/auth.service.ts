import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { authenticator } from 'otplib';
import { AuditService } from '../audit/audit.service';
import { APP_CONFIG, AppConfig } from '../config/config';
import { isUuid, newId } from '../common/ids';
import { DbService, Tx } from '../db/db.service';
import { ReferenceService } from '../sync/reference';
import { SyncWorkerService } from '../sync/sync-worker.service';
import { AccessTokenClaims, offlineExpired } from './access.guard';
import { dummyPasswordHash, verifyPassword } from './password';

export const LOCKOUT_THRESHOLD = 5;
export const LOCKOUT_WINDOW_MINUTES = 15;
export const LOCKOUT_MINUTES = 15;

export interface TokenPair {
  access_token: string;
  refresh_token: string;
  token_type: 'Bearer';
  expires_in: number;
}

interface ClientMeta {
  userAgent?: string;
  ip?: string;
}

type LoginOutcome =
  | { ok: true; tokens: TokenPair }
  | { ok: false; status: number; code: string; message: string };

const invalidCredentials: Extract<LoginOutcome, { ok: false }> = {
  ok: false, status: 401, code: 'invalid_credentials', message: 'Tenant, username or password is incorrect',
};

@Injectable()
export class AuthService {
  constructor(
    private readonly db: DbService,
    private readonly jwt: JwtService,
    private readonly audit: AuditService,
    private readonly reference: ReferenceService,
    private readonly sync: SyncWorkerService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Password (+ TOTP when enrolled) login. Failed attempts are counted inside the
   * same transaction that rejects them, and the transaction commits before the
   * error is thrown, so the counter survives (IAM-008).
   */
  async login(tenantSlug: string, username: string, password: string, totp: string | undefined, meta: ClientMeta): Promise<TokenPair> {
    if (!(await this.sync.credentialsFresh())) throw offlineExpired();
    const tenantId = await this.db.resolveTenant(tenantSlug);
    if (!tenantId) {
      await verifyPassword(await dummyPasswordHash(), password);
      throw toHttp(invalidCredentials);
    }

    const outcome = await this.db.tx<LoginOutcome>(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select id, password_hash, status, mfa_enabled, mfa_secret, failed_login_count, failed_window_start, locked_until
           from app_user where username = $1 for update`,
        [username],
      );
      const user = rows[0];
      if (!user) {
        await verifyPassword(await dummyPasswordHash(), password);
        return invalidCredentials;
      }
      if (user.locked_until && user.locked_until > new Date()) {
        return { ok: false, status: 423, code: 'account_locked', message: 'Too many failed attempts. Try again later.' };
      }
      if (user.status !== 'active') return invalidCredentials;

      if (!(await verifyPassword(user.password_hash, password))) {
        return this.recordFailure(tx, tenantId, user, 'password');
      }
      if (user.mfa_enabled) {
        if (!totp) return { ok: false, status: 401, code: 'mfa_required', message: 'Enter the code from your authenticator app' };
        if (!authenticator.check(totp, user.mfa_secret)) return this.recordFailure(tx, tenantId, user, 'totp');
      }

      await tx.query(
        'update app_user set failed_login_count = 0, failed_window_start = null, locked_until = null where id = $1',
        [user.id],
      );
      const tokens = await this.createSession(tx, tenantId, user.id, meta);
      await this.audit.record(tx, { tenantId, userId: user.id, action: 'auth.login', recordType: 'app_user', recordId: user.id });
      return { ok: true, tokens };
    });

    if (!outcome.ok) throw toHttp(outcome);
    return outcome.tokens;
  }

  /**
   * Rotates the refresh token. Presenting an old (already rotated) secret means
   * the token was copied, so the whole session is revoked.
   */
  async refresh(refreshToken: string): Promise<TokenPair> {
    const parsed = parseRefreshToken(refreshToken);
    if (!parsed) throw sessionInvalid();
    const { tenantId, sessionId, secret } = parsed;

    const outcome = await this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select s.user_id, s.refresh_hash, u.status
           from auth_session s join app_user u on u.id = s.user_id
          where s.id = $1 and s.revoked_at is null and s.expires_at > now()
          for update of s`,
        [sessionId],
      );
      const s = rows[0];
      if (!s || s.status !== 'active') return null;
      if (!timingSafeEqual(sha256(secret), s.refresh_hash)) {
        await tx.query(`update auth_session set revoked_at = now(), revoke_reason = 'refresh_reuse' where id = $1`, [sessionId]);
        await this.audit.record(tx, {
          tenantId, userId: s.user_id, action: 'auth.refresh_reuse', recordType: 'auth_session', recordId: sessionId,
        });
        return null;
      }
      const next = randomSecret();
      await tx.query('update auth_session set refresh_hash = $2, last_used_at = now() where id = $1', [sessionId, sha256(next)]);
      return this.tokenPair({ sub: s.user_id, tid: tenantId, sid: sessionId }, next);
    });
    if (!outcome) throw sessionInvalid();
    return outcome;
  }

  async logout(tenantId: string, userId: string, sessionId: string): Promise<void> {
    await this.db.tx(tenantId, async (tx) => {
      await tx.query(`update auth_session set revoked_at = now(), revoke_reason = 'logout' where id = $1 and revoked_at is null`, [sessionId]);
      await this.audit.record(tx, { tenantId, userId, action: 'auth.logout', recordType: 'auth_session', recordId: sessionId });
    });
  }

  /** IAM-007: confirms the password and opens a 5-minute window for sensitive actions. */
  async reauth(tenantId: string, userId: string, sessionId: string, password: string): Promise<void> {
    const outcome = await this.db.tx<LoginOutcome | null>(tenantId, async (tx) => {
      const { rows } = await tx.query(
        'select id, password_hash, failed_login_count, failed_window_start from app_user where id = $1 for update',
        [userId],
      );
      if (!(await verifyPassword(rows[0].password_hash, password))) {
        return this.recordFailure(tx, tenantId, rows[0], 'reauth');
      }
      await tx.query('update auth_session set reauth_at = now() where id = $1', [sessionId]);
      await this.audit.record(tx, { tenantId, userId, action: 'auth.reauth', recordType: 'auth_session', recordId: sessionId });
      return null;
    });
    if (outcome && !outcome.ok) {
      // A revoked or locked session is handled by the guard on the next call; here we only report the failure.
      throw new HttpException({ code: 'invalid_password', message: 'Password is incorrect' }, 401);
    }
  }

  /** Starts TOTP enrolment. MFA becomes active only after `activateMfa` proves the app is set up. */
  async enrollMfa(tenantId: string, userId: string): Promise<{ secret: string; otpauth_url: string }> {
    const secret = authenticator.generateSecret();
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `update app_user u set mfa_secret = $2 from tenant t
          where u.id = $1 and t.id = u.tenant_id and not u.mfa_enabled returning u.username, t.slug`,
        [userId, secret],
      );
      if (!rows[0]) throw new HttpException({ code: 'mfa_already_enabled', message: 'MFA is already enabled' }, 409);
      return { secret, otpauth_url: authenticator.keyuri(`${rows[0].username}@${rows[0].slug}`, 'LIMS', secret) };
    });
  }

  async activateMfa(tenantId: string, userId: string, code: string): Promise<void> {
    await this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query('select mfa_secret, mfa_enabled from app_user where id = $1 for update', [userId]);
      const u = rows[0];
      if (!u?.mfa_secret || u.mfa_enabled || !authenticator.check(code, u.mfa_secret)) {
        throw new HttpException({ code: 'mfa_code_invalid', message: 'The code is invalid or MFA is not being enrolled' }, 400);
      }
      await tx.query('update app_user set mfa_enabled = true, version = version + 1 where id = $1', [userId]);
      await this.audit.record(tx, { tenantId, userId, action: 'auth.mfa_enabled', recordType: 'app_user', recordId: userId });
      await this.reference.publish(tx, tenantId, 'app_user', userId);
    });
  }

  async createSession(tx: Tx, tenantId: string, userId: string, meta: ClientMeta): Promise<TokenPair> {
    const sessionId = newId();
    const secret = randomSecret();
    await tx.query(
      `insert into auth_session (id, tenant_id, user_id, refresh_hash, expires_at, user_agent, ip)
       values ($1, $2, $3, $4, now() + make_interval(days => $5), $6, $7)`,
      [sessionId, tenantId, userId, sha256(secret), this.config.refreshTokenTtlDays, meta.userAgent ?? null, meta.ip ?? null],
    );
    return this.tokenPair({ sub: userId, tid: tenantId, sid: sessionId }, secret);
  }

  private tokenPair(claims: AccessTokenClaims, secret: string): TokenPair {
    return {
      access_token: this.jwt.sign(claims),
      refresh_token: `${claims.tid}.${claims.sid}.${secret}`,
      token_type: 'Bearer',
      expires_in: this.config.accessTokenTtlSeconds,
    };
  }

  private async recordFailure(
    tx: Tx,
    tenantId: string,
    user: { id: string; failed_login_count: number; failed_window_start: Date | null },
    kind: string,
  ): Promise<LoginOutcome> {
    const windowOpen =
      user.failed_window_start && Date.now() - user.failed_window_start.getTime() < LOCKOUT_WINDOW_MINUTES * 60_000;
    const count = windowOpen ? user.failed_login_count + 1 : 1;
    const lock = count >= LOCKOUT_THRESHOLD;
    await tx.query(
      `update app_user set failed_login_count = $2,
              failed_window_start = case when $3 then failed_window_start else now() end,
              locked_until = case when $4 then now() + make_interval(mins => $5) else locked_until end
        where id = $1`,
      [user.id, count, windowOpen, lock, LOCKOUT_MINUTES],
    );
    await this.audit.record(tx, {
      tenantId, userId: user.id, action: lock ? 'auth.locked' : 'auth.failed', recordType: 'app_user', recordId: user.id,
      after: { kind, failed_count: count },
    });
    return invalidCredentials;
  }
}

function parseRefreshToken(token: string) {
  const [tenantId, sessionId, secret, ...rest] = token.split('.');
  if (rest.length || !isUuid(tenantId) || !isUuid(sessionId) || !secret || secret.length !== 43) return null;
  return { tenantId, sessionId, secret };
}

const randomSecret = () => randomBytes(32).toString('base64url');
const sha256 = (s: string) => createHash('sha256').update(s).digest();
const sessionInvalid = () => new UnauthorizedException({ code: 'session_invalid', message: 'Refresh token is invalid' });
const toHttp = (o: Extract<LoginOutcome, { ok: false }>) => new HttpException({ code: o.code, message: o.message }, o.status);
