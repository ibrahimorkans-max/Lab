import {
  CanActivate,
  ConflictException,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config/config';
import { StorageService } from '../sync/storage.service';
import { SyncWorkerService } from '../sync/sync-worker.service';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { isUuid } from '../common/ids';
import { DbService } from '../db/db.service';
import { AuthContext, BranchScope, IS_PUBLIC, ONLY_IN, REQUIRED_PERMISSIONS, REQUIRES_REAUTH } from './auth.decorators';

export interface AccessTokenClaims {
  sub: string;
  tid: string;
  sid: string;
}

export const REAUTH_WINDOW_SECONDS = 300;

/**
 * Global guard. Verifies the access token, then re-reads the session, user status
 * and role grants from the database on every request, so a revoked session, a
 * disabled user or a removed role takes effect immediately (IAM-005).
 */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly db: DbService,
    private readonly sync: SyncWorkerService,
    private readonly storage: StorageService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    const onlyIn = this.reflector.getAllAndOverride<'cloud' | 'node'>(ONLY_IN, targets);
    if (onlyIn && onlyIn !== this.config.deploymentMode) {
      throw new ConflictException(
        onlyIn === 'cloud'
          ? { code: 'online_only', message: 'This action needs the cloud. Do it online, or wait for the connection.' }
          : { code: 'node_only', message: 'This action is only available on a Branch Node' },
      );
    }
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const req = ctx.switchToHttp().getRequest<Request & { auth?: AuthContext }>();
    const claims = this.verifyToken(req);
    // On a Branch Node every action happens in the node's own branch.
    const branchId = requestedBranch(req) ?? (this.config.deploymentMode === 'node' ? (this.config.nodeIdentity?.branch_id ?? null) : null);
    if (!(await this.sync.credentialsFresh())) throw offlineExpired();
    // OFF-013: refuse new writes on a full disk rather than fail halfway; reads keep working.
    if (req.method !== 'GET' && !req.path.includes('/auth/') && (await this.storage.status())?.level === 'full') {
      throw new HttpException(
        { code: 'storage_full', message: 'The branch server is out of disk space. Nothing was saved. Free space or contact support.' },
        HttpStatus.INSUFFICIENT_STORAGE,
      );
    }

    const state = await this.db.tx(claims.tid, async (tx) => {
      // A branch id from another tenant is invisible under RLS, so it can never be "in scope".
      const branchOk = branchId ? (await tx.query('select 1 from branch where id = $1', [branchId])).rowCount === 1 : true;
      const session = await tx.query(
        `select s.reauth_at, u.status
           from auth_session s join app_user u on u.id = s.user_id
          where s.id = $1 and s.user_id = $2 and s.revoked_at is null and s.expires_at > now()`,
        [claims.sid, claims.sub],
      );
      const grants = await tx.query(
        `select r.permissions, ur.all_branches, ur.branch_ids
           from user_role ur join role r on r.id = ur.role_id
          where ur.user_id = $1
            and (ur.valid_from is null or ur.valid_from <= now())
            and (ur.valid_until is null or ur.valid_until > now())`,
        [claims.sub],
      );
      return { session: session.rows[0], grants: grants.rows as Grant[], branchOk };
    });
    if (!state.session || state.session.status !== 'active') {
      throw new UnauthorizedException({ code: 'session_invalid', message: 'Session is no longer valid' });
    }

    const auth = buildAuthContext(claims, state.grants);
    req.auth = auth;

    const required = this.reflector.getAllAndOverride<string[]>(REQUIRED_PERMISSIONS, targets) ?? [];
    for (const p of required) {
      const allowed = branchId ? state.branchOk && auth.allows(p, branchId) : auth.permissions.has(p);
      if (!allowed) {
        throw new ForbiddenException({
          code: 'permission_denied',
          message: branchId ? `Missing permission ${p} for this branch` : `Missing permission ${p}`,
        });
      }
    }

    if (this.reflector.getAllAndOverride<boolean>(REQUIRES_REAUTH, targets)) {
      const at: Date | null = state.session.reauth_at;
      if (!at || Date.now() - at.getTime() > REAUTH_WINDOW_SECONDS * 1000) {
        throw new ForbiddenException({ code: 'reauth_required', message: 'Re-enter your password to continue' });
      }
    }
    return true;
  }

  private verifyToken(req: Request): AccessTokenClaims {
    const header = req.headers.authorization ?? '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) {
      throw new UnauthorizedException({ code: 'unauthenticated', message: 'Missing bearer token' });
    }
    try {
      const claims = this.jwt.verify<AccessTokenClaims>(token);
      if (!isUuid(claims.sub) || !isUuid(claims.tid) || !isUuid(claims.sid)) throw new Error('bad claims');
      return claims;
    } catch {
      throw new UnauthorizedException({ code: 'token_invalid', message: 'Access token is invalid or expired' });
    }
  }
}

export const offlineExpired = () =>
  new UnauthorizedException({
    code: 'offline_credentials_expired',
    message: 'This branch server has not reached the cloud for too long. Reconnect it to continue.',
  });

interface Grant {
  permissions: string[];
  all_branches: boolean;
  branch_ids: string[];
}

export function buildAuthContext(claims: AccessTokenClaims, grants: Grant[]): AuthContext {
  const scopes = new Map<string, BranchScope>();
  for (const g of grants) {
    for (const p of g.permissions) {
      const current = scopes.get(p);
      if (current === 'all') continue;
      if (g.all_branches) {
        scopes.set(p, 'all');
      } else {
        const set = current ?? new Set<string>();
        g.branch_ids.forEach((b) => set.add(b));
        scopes.set(p, set);
      }
    }
  }
  return {
    userId: claims.sub,
    tenantId: claims.tid,
    sessionId: claims.sid,
    permissions: new Set(scopes.keys()),
    scopeOf: (p) => scopes.get(p) ?? new Set(),
    allows: (p, branchId) => {
      const s = scopes.get(p);
      return s === 'all' || (s?.has(branchId) ?? false);
    },
  };
}

function requestedBranch(req: Request): string | null {
  const fromParam = req.params?.branchId;
  const fromHeader = req.headers['x-branch-id'];
  const id = fromParam ?? (Array.isArray(fromHeader) ? fromHeader[0] : fromHeader);
  if (id === undefined) return null;
  if (!isUuid(id)) throw new ForbiddenException({ code: 'permission_denied', message: 'Invalid branch id' });
  return id;
}
