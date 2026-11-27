import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { hashPassword } from '../auth/password';
import { OWNER_ROLE, ROLE_TEMPLATES } from '../auth/permissions';
import { newId } from '../common/ids';
import { DbService } from '../db/db.service';
import { CatalogService } from '../clinical/catalog.service';
import { ReferenceService } from '../sync/reference';
import type { SignupDto, TenantSettingsDto } from './tenancy.controller';

export const TRIAL_DAYS = 14;

@Injectable()
export class TenancyService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly auth: AuthService,
    private readonly reference: ReferenceService,
    private readonly catalog: CatalogService,
  ) {}

  async signup(dto: SignupDto, meta: { userAgent?: string; ip?: string }) {
    if (!isValidTimezone(dto.timezone)) throw new BadRequestException({ code: 'invalid_timezone', message: 'Unknown IANA timezone' });
    if (await this.db.resolveTenant(dto.slug)) throw new ConflictException({ code: 'slug_taken', message: 'This lab address is already taken' });

    const tenantId = newId();
    const branchId = newId();
    const userId = newId();
    const passwordHash = await hashPassword(dto.admin.password);

    // The new tenant's id is set as the transaction's tenant before the tenant row
    // exists, so every insert below passes the RLS WITH CHECK for that tenant only.
    return this.db.tx(tenantId, async (tx) => {
      const tenant = await tx.query(
        `insert into tenant (id, name, slug, country, currency, timezone, subscription_state, trial_ends_at, settings)
         values ($1, $2, $3, $4, $5, $6, 'trial', now() + make_interval(days => $7), $8)
         returning id, name, slug, country, currency, timezone, subscription_state, trial_ends_at`,
        [tenantId, dto.name, dto.slug, dto.country, dto.currency, dto.timezone, TRIAL_DAYS, { plan: dto.plan ?? 'trial' }],
      );
      const branch = await tx.query(
        `insert into branch (id, tenant_id, code, name, kind, created_by) values ($1, $2, $3, $4, 'lab', $5)
         returning id, code, name, kind`,
        [branchId, tenantId, dto.branch.code, dto.branch.name, userId],
      );

      let ownerRoleId = '';
      for (const r of ROLE_TEMPLATES) {
        const id = newId();
        if (r.name === OWNER_ROLE) ownerRoleId = id;
        await tx.query(
          'insert into role (id, tenant_id, name, description, permissions, is_template) values ($1, $2, $3, $4, $5, true)',
          [id, tenantId, r.name, r.description, r.permissions],
        );
      }

      await tx.query(
        `insert into app_user (id, tenant_id, username, email, display_name, password_hash, created_by)
         values ($1, $2, $3, $4, $5, $6, $1)`,
        [userId, tenantId, dto.admin.username, dto.admin.email, dto.admin.display_name, passwordHash],
      );
      await tx.query(
        'insert into user_role (tenant_id, user_id, role_id, all_branches, granted_by) values ($1, $2, $3, true, $2)',
        [tenantId, userId, ownerRoleId],
      );

      await this.audit.record(tx, {
        tenantId, userId, branchId, action: 'tenant.signup', recordType: 'tenant', recordId: tenantId, after: tenant.rows[0],
      });
      await this.reference.publishSnapshot(tx, tenantId);
      // After the snapshot, so nodes receive the tenant before its catalog.
      await this.catalog.seed(tx, tenantId, userId);
      const tokens = await this.auth.createSession(tx, tenantId, userId, meta);
      return {
        tenant: tenant.rows[0],
        branch: branch.rows[0],
        user: { id: userId, username: dto.admin.username, display_name: dto.admin.display_name },
        ...tokens,
      };
    });
  }

  updateSettings(tenantId: string, userId: string, changes: TenantSettingsDto) {
    return this.db.tx(tenantId, async (tx) => {
      const before = await tx.query('select settings from tenant where id = $1 for update', [tenantId]);
      const { rows } = await tx.query(
        `update tenant set settings = settings || $2::jsonb, version = version + 1 where id = $1 returning settings, version`,
        [tenantId, JSON.stringify(changes)],
      );
      await this.audit.record(tx, {
        tenantId, userId, action: 'tenant.settings', recordType: 'tenant', recordId: tenantId, before: before.rows[0].settings, after: rows[0].settings,
      });
      await this.reference.publish(tx, tenantId, 'tenant', tenantId);
      return rows[0];
    });
  }

  async current(tenantId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select id, name, slug, country, currency, timezone, subscription_state, trial_ends_at, settings, version, created_at
           from tenant where id = $1`,
        [tenantId],
      );
      return rows[0];
    });
  }
}

function isValidTimezone(tz: string) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
