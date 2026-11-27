import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { ArrayUnique, IsArray, IsOptional, IsString, Length, MaxLength } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { Auth, AuthContext, OnlyIn, RequirePermission, RequireReauth } from '../auth/auth.decorators';
import { isPermission, PERMISSIONS } from '../auth/permissions';
import { newId } from '../common/ids';
import { requireIfMatch } from '../common/if-match';
import { DbService } from '../db/db.service';
import { ReferenceService } from '../sync/reference';

class CreateRoleDto {
  @IsString() @Length(2, 80) name: string;
  @IsOptional() @IsString() @MaxLength(300) description?: string;
  @IsArray() @ArrayUnique() @IsString({ each: true }) permissions: string[];
}

class UpdateRoleDto {
  @IsOptional() @IsString() @Length(2, 80) name?: string;
  @IsOptional() @IsString() @MaxLength(300) description?: string;
  @IsOptional() @IsArray() @ArrayUnique() @IsString({ each: true }) permissions?: string[];
}

const COLUMNS = 'id, name, description, permissions, is_template, version, created_at';

@Controller('roles')
export class RolesController {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly reference: ReferenceService,
  ) {}

  @Get()
  @RequirePermission('user:read')
  list(@Auth() a: AuthContext) {
    return this.db.tx(a.tenantId, async (tx) => {
      const { rows } = await tx.query(`select ${COLUMNS} from role order by name`);
      return { items: rows, available_permissions: PERMISSIONS };
    });
  }

  @Post()
  @OnlyIn('cloud')
  @RequirePermission('role:manage')
  create(@Auth() a: AuthContext, @Body() dto: CreateRoleDto) {
    checkPermissions(a, dto.permissions);
    return this.db.tx(a.tenantId, async (tx) => {
      const { rows } = await tx.query(
        `insert into role (id, tenant_id, name, description, permissions) values ($1, $2, $3, $4, $5) returning ${COLUMNS}`,
        [newId(), a.tenantId, dto.name, dto.description ?? null, dto.permissions],
      );
      await this.audit.record(tx, {
        tenantId: a.tenantId, userId: a.userId, action: 'role.create', recordType: 'role', recordId: rows[0].id, after: rows[0],
      });
      await this.reference.publish(tx, a.tenantId, 'role', rows[0].id);
      return rows[0];
    });
  }

  /** Editing a role changes access for everyone holding it, so it needs re-auth (IAM-007). */
  @Patch(':id')
  @OnlyIn('cloud')
  @RequirePermission('role:manage')
  @RequireReauth()
  update(
    @Auth() a: AuthContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() dto: UpdateRoleDto,
  ) {
    const version = requireIfMatch(ifMatch);
    if (dto.permissions) checkPermissions(a, dto.permissions);
    return this.db.tx(a.tenantId, async (tx) => {
      const before = await tx.query(`select ${COLUMNS} from role where id = $1 for update`, [id]);
      if (!before.rows[0]) throw new NotFoundException();
      if (before.rows[0].version !== version) {
        throw new ConflictException({ code: 'version_conflict', message: 'The role was changed by someone else', current: before.rows[0] });
      }
      const { rows } = await tx.query(
        `update role set name = coalesce($2, name), description = coalesce($3, description),
                permissions = coalesce($4, permissions), version = version + 1
          where id = $1 returning ${COLUMNS}`,
        [id, dto.name ?? null, dto.description ?? null, dto.permissions ?? null],
      );
      await this.audit.record(tx, {
        tenantId: a.tenantId, userId: a.userId, action: 'role.update', recordType: 'role', recordId: id,
        before: before.rows[0], after: rows[0],
      });
      await this.reference.publish(tx, a.tenantId, 'role', id);
      return rows[0];
    });
  }
}

/** A role may only contain known permissions that the editor holds themselves. */
function checkPermissions(a: AuthContext, permissions: string[]) {
  const unknown = permissions.filter((p) => !isPermission(p));
  if (unknown.length) throw new BadRequestException({ code: 'unknown_permission', message: `Unknown permissions: ${unknown.join(', ')}` });
  const notHeld = permissions.filter((p) => !a.permissions.has(p));
  if (notHeld.length) {
    throw new ForbiddenException({ code: 'grant_exceeds_own_permissions', message: `You do not hold: ${notHeld.join(', ')}` });
  }
}
