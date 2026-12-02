import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import { requireIfMatch } from '../common/if-match';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { Auth, AuthContext, OnlyIn, RequirePermission, RequireReauth } from '../auth/auth.decorators';
import { hashPassword, MIN_PASSWORD_LENGTH } from '../auth/password';
import { newId } from '../common/ids';
import { DbService, Tx } from '../db/db.service';
import { ReferenceService } from '../sync/reference';

class RoleGrantDto {
  @IsUUID() role_id: string;
  /** Every branch, including ones created later. Otherwise list `branch_ids`. */
  @IsOptional() @IsBoolean() all_branches?: boolean;
  @ValidateIf((g: RoleGrantDto) => !g.all_branches)
  @IsArray() @ArrayMinSize(1) @IsUUID('all', { each: true }) branch_ids?: string[];
  @IsOptional() @IsDateString() valid_from?: string;
  @IsOptional() @IsDateString() valid_until?: string;
}

class CreateUserDto {
  @Matches(/^[a-zA-Z0-9._-]{3,40}$/) username: string;
  @IsString() @Length(2, 120) display_name: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() @MaxLength(120) qualification?: string;
  @IsString() @MinLength(MIN_PASSWORD_LENGTH) @MaxLength(200) password: string;
  @IsArray() @ValidateNested({ each: true }) @Type(() => RoleGrantDto) roles: RoleGrantDto[];
}

class ReasonDto {
  @IsString() @Length(3, 500) reason: string;
}

class UpdateUserDto {
  @IsOptional() @IsString() @Length(2, 120) display_name?: string;
  /** An empty string clears it. */
  @IsOptional() @ValidateIf((d: UpdateUserDto) => d.email !== '') @IsEmail() email?: string;
  @IsOptional() @IsString() @MaxLength(120) qualification?: string;
}

class PasswordResetDto {
  @IsString() @MinLength(MIN_PASSWORD_LENGTH) @MaxLength(200) password: string;
  @IsString() @Length(3, 500) reason: string;
}

const USER_COLUMNS = 'id, username, email, display_name, qualification, status, mfa_enabled, version, created_at';

@Controller('users')
export class UsersController {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly reference: ReferenceService,
  ) {}

  @Get()
  @RequirePermission('user:read')
  list(@Auth() a: AuthContext) {
    return this.db.tx(a.tenantId, async (tx) => {
      const { rows } = await tx.query(`select ${USER_COLUMNS} from app_user order by display_name`);
      return { items: rows };
    });
  }

  @Get(':id')
  @RequirePermission('user:read')
  get(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.db.tx(a.tenantId, async (tx) => {
      const { rows } = await tx.query(`select ${USER_COLUMNS} from app_user where id = $1`, [id]);
      if (!rows[0]) throw new NotFoundException();
      const roles = await tx.query(
        `select r.id as role_id, r.name, ur.all_branches, ur.branch_ids, ur.valid_from, ur.valid_until
           from user_role ur join role r on r.id = ur.role_id where ur.user_id = $1 order by r.name`,
        [id],
      );
      return { ...rows[0], roles: roles.rows };
    });
  }

  @Post()
  @OnlyIn('cloud')
  @RequirePermission('user:manage')
  async create(@Auth() a: AuthContext, @Body() dto: CreateUserDto) {
    const passwordHash = await hashPassword(dto.password);
    return this.db.tx(a.tenantId, async (tx) => {
      const id = newId();
      const { rows } = await tx.query(
        `insert into app_user (id, tenant_id, username, email, display_name, qualification, password_hash, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8) returning ${USER_COLUMNS}`,
        [id, a.tenantId, dto.username, dto.email ?? null, dto.display_name, dto.qualification ?? null, passwordHash, a.userId],
      );
      for (const g of dto.roles) await this.grant(tx, a, id, g);
      await this.audit.record(tx, {
        tenantId: a.tenantId, userId: a.userId, action: 'user.create', recordType: 'app_user', recordId: id,
        after: { ...rows[0], roles: dto.roles },
      });
      await this.reference.publish(tx, a.tenantId, 'app_user', id);
      await this.reference.publish(tx, a.tenantId, 'user_roles', id);
      return rows[0];
    });
  }

  /** Changing roles is a sensitive action (IAM-007). Re-granting a role replaces its scope and dates. */
  @Post(':id/roles')
  @OnlyIn('cloud')
  @RequirePermission('role:manage')
  @RequireReauth()
  assignRole(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RoleGrantDto) {
    return this.db.tx(a.tenantId, async (tx) => {
      await this.requireUser(tx, id);
      await this.grant(tx, a, id, dto);
      await this.audit.record(tx, {
        tenantId: a.tenantId, userId: a.userId, action: 'user.role_granted', recordType: 'app_user', recordId: id, after: dto,
      });
      await this.reference.publish(tx, a.tenantId, 'user_roles', id);
      return { user_id: id, ...dto };
    });
  }

  @Delete(':id/roles/:roleId')
  @OnlyIn('cloud')
  @RequirePermission('role:manage')
  @RequireReauth()
  @HttpCode(204)
  async revokeRole(
    @Auth() a: AuthContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('roleId', ParseUUIDPipe) roleId: string,
  ) {
    await this.db.tx(a.tenantId, async (tx) => {
      const { rows } = await tx.query('delete from user_role where user_id = $1 and role_id = $2 returning *', [id, roleId]);
      if (!rows[0]) throw new NotFoundException();
      await this.audit.record(tx, {
        tenantId: a.tenantId, userId: a.userId, action: 'user.role_revoked', recordType: 'app_user', recordId: id, before: rows[0],
      });
      await this.reference.publish(tx, a.tenantId, 'user_roles', id);
    });
  }

  /** Disabling a user ends all of their sessions at once (IAM-005, offboarding). */
  @Post(':id/disable')
  @OnlyIn('cloud')
  @RequirePermission('user:manage')
  @RequireReauth()
  @HttpCode(204)
  async disable(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    if (id === a.userId) throw new BadRequestException({ code: 'cannot_disable_self', message: 'You cannot disable your own account' });
    await this.db.tx(a.tenantId, async (tx) => {
      const { rowCount } = await tx.query(`update app_user set status = 'disabled', version = version + 1 where id = $1`, [id]);
      if (!rowCount) throw new NotFoundException();
      await tx.query(`update auth_session set revoked_at = now(), revoke_reason = 'user_disabled' where user_id = $1 and revoked_at is null`, [id]);
      await this.audit.record(tx, {
        tenantId: a.tenantId, userId: a.userId, action: 'user.disable', recordType: 'app_user', recordId: id, reason: dto.reason,
      });
      await this.reference.publish(tx, a.tenantId, 'app_user', id);
    });
  }

  @Patch(':id')
  @OnlyIn('cloud')
  @RequirePermission('user:manage')
  update(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Headers('if-match') ifMatch: string | undefined, @Body() dto: UpdateUserDto) {
    const version = requireIfMatch(ifMatch);
    return this.db.tx(a.tenantId, async (tx) => {
      const before = (await tx.query(`select ${USER_COLUMNS} from app_user where id = $1 for update`, [id])).rows[0];
      if (!before) throw new NotFoundException();
      if (before.version !== version) throw new ConflictException({ code: 'version_conflict', message: 'Someone else changed this user; reload it' });
      const { rows } = await tx.query(
        `update app_user set display_name = coalesce($2, display_name), email = case when $3::boolean then $4 else email end,
                qualification = case when $5::boolean then $6 else qualification end, version = version + 1
          where id = $1 returning ${USER_COLUMNS}`,
        [id, dto.display_name ?? null, dto.email !== undefined, dto.email || null, dto.qualification !== undefined, dto.qualification || null],
      );
      await this.audit.record(tx, { tenantId: a.tenantId, userId: a.userId, action: 'user.update', recordType: 'app_user', recordId: id, before, after: rows[0] });
      await this.reference.publish(tx, a.tenantId, 'app_user', id);
      return rows[0];
    });
  }

  @Post(':id/enable')
  @OnlyIn('cloud')
  @RequirePermission('user:manage')
  @RequireReauth()
  @HttpCode(204)
  async enable(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    await this.db.tx(a.tenantId, async (tx) => {
      const { rowCount } = await tx.query(
        `update app_user set status = 'active', failed_login_count = 0, locked_until = null, version = version + 1 where id = $1`, [id],
      );
      if (!rowCount) throw new NotFoundException();
      await this.audit.record(tx, { tenantId: a.tenantId, userId: a.userId, action: 'user.enable', recordType: 'app_user', recordId: id, reason: dto.reason });
      await this.reference.publish(tx, a.tenantId, 'app_user', id);
    });
  }

  /**
   * An administrator sets a new password, e.g. when someone forgot theirs. It ends
   * that user's sessions everywhere; tell them the new password in person.
   */
  @Post(':id/password')
  @OnlyIn('cloud')
  @RequirePermission('user:manage')
  @RequireReauth()
  @HttpCode(204)
  async resetPassword(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PasswordResetDto) {
    if (id === a.userId) throw new BadRequestException({ code: 'use_own_change', message: 'Change your own password from your profile' });
    const hash = await hashPassword(dto.password);
    await this.db.tx(a.tenantId, async (tx) => {
      const { rowCount } = await tx.query(
        `update app_user set password_hash = $2, failed_login_count = 0, locked_until = null, version = version + 1 where id = $1`, [id, hash],
      );
      if (!rowCount) throw new NotFoundException();
      await tx.query(`update auth_session set revoked_at = now(), revoke_reason = 'password_reset' where user_id = $1 and revoked_at is null`, [id]);
      await this.audit.record(tx, { tenantId: a.tenantId, userId: a.userId, action: 'user.password_reset', recordType: 'app_user', recordId: id, reason: dto.reason });
      await this.reference.publish(tx, a.tenantId, 'app_user', id);
    });
  }

  private async requireUser(tx: Tx, id: string) {
    const { rows } = await tx.query('select id from app_user where id = $1', [id]);
    if (!rows[0]) throw new NotFoundException();
  }

  /**
   * Blocks privilege escalation: the granter must hold every permission of the
   * role in every branch they grant it for.
   */
  private async grant(tx: Tx, a: AuthContext, userId: string, g: RoleGrantDto) {
    const { rows } = await tx.query('select permissions from role where id = $1', [g.role_id]);
    if (!rows[0]) throw new NotFoundException({ code: 'role_not_found', message: 'Role not found' });
    const allBranches = g.all_branches === true;
    const branchIds = allBranches ? [] : [...new Set(g.branch_ids ?? [])];
    if (!allBranches) {
      const branches = await tx.query('select id from branch where id = any($1)', [branchIds]);
      if (branches.rowCount !== branchIds.length) {
        throw new NotFoundException({ code: 'branch_not_found', message: 'One or more branches were not found' });
      }
    }
    for (const p of rows[0].permissions as string[]) {
      const held = allBranches ? a.scopeOf(p) === 'all' : branchIds.every((b) => a.allows(p, b));
      if (!held) {
        throw new ForbiddenException({
          code: 'grant_exceeds_own_permissions',
          message: `You cannot grant ${p} where you do not hold it yourself`,
        });
      }
    }
    await tx.query(
      `insert into user_role (tenant_id, user_id, role_id, all_branches, branch_ids, valid_from, valid_until, granted_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (user_id, role_id) do update
         set all_branches = excluded.all_branches, branch_ids = excluded.branch_ids, valid_from = excluded.valid_from,
             valid_until = excluded.valid_until, granted_by = excluded.granted_by, granted_at = now()`,
      [a.tenantId, userId, g.role_id, allBranches, branchIds, g.valid_from ?? null, g.valid_until ?? null, a.userId],
    );
  }
}
