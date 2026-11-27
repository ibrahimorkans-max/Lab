import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import { Permission } from './permissions';

export interface AuthContext {
  userId: string;
  tenantId: string;
  sessionId: string;
  /** Every permission the user holds in at least one branch. */
  permissions: Set<string>;
  /** Where a permission applies: every branch of the tenant, or a fixed list. */
  scopeOf(permission: string): BranchScope;
  /** True when the user holds the permission in that branch. */
  allows(permission: string, branchId: string): boolean;
}

export type BranchScope = 'all' | Set<string>;

export const IS_PUBLIC = 'auth:public';
export const REQUIRED_PERMISSIONS = 'auth:permissions';
export const REQUIRES_REAUTH = 'auth:reauth';

export const ONLY_IN = 'deployment:only-in';

/**
 * The endpoint exists in one deployment mode only. On a Branch Node, cloud-only
 * actions (offline class O in the spec) answer 409 `online_only`.
 */
export const OnlyIn = (mode: 'cloud' | 'node') => SetMetadata(ONLY_IN, mode);

/** No access token needed (signup, login, refresh, health). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/**
 * The caller must hold every listed permission. When the request names a branch
 * (`X-Branch-Id` header or `:branchId` route param), it must hold them in that branch.
 */
export const RequirePermission = (...permissions: Permission[]) => SetMetadata(REQUIRED_PERMISSIONS, permissions);

/** Sensitive action (IAM-007): the session must have re-entered its password in the last 5 minutes. */
export const RequireReauth = () => SetMetadata(REQUIRES_REAUTH, true);

export const Auth = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthContext => {
  return ctx.switchToHttp().getRequest().auth;
});
