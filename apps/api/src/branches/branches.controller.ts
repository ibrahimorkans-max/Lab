import {
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { IsIn, IsObject, IsOptional, IsString, IsUUID, Length, Matches, MaxLength } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { Auth, AuthContext, OnlyIn, RequirePermission } from '../auth/auth.decorators';
import { newId } from '../common/ids';
import { requireIfMatch } from '../common/if-match';
import { DbService } from '../db/db.service';
import { ReferenceService } from '../sync/reference';

class CreateBranchDto {
  @Matches(/^[A-Z0-9]{2,6}$/) code: string;
  @IsString() @Length(2, 120) name: string;
  @IsIn(['lab', 'collection_center']) kind: 'lab' | 'collection_center';
  @IsOptional() @IsUUID() parent_branch_id?: string;
  @IsOptional() @IsObject() address?: Record<string, unknown>;
  @IsOptional() @IsString() @MaxLength(40) phone?: string;
  @IsOptional() @IsString() @MaxLength(64) timezone?: string;
}

class UpdateBranchDto {
  @IsOptional() @IsString() @Length(2, 120) name?: string;
  @IsOptional() @IsObject() address?: Record<string, unknown>;
  @IsOptional() @IsString() @MaxLength(40) phone?: string;
  @IsOptional() @IsString() @MaxLength(64) timezone?: string;
}

const COLUMNS = 'id, code, name, kind, parent_branch_id, address, phone, timezone, version, created_at';

@Controller('branches')
export class BranchesController {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly reference: ReferenceService,
  ) {}

  /** Only the branches where the caller holds branch:read. */
  @Get()
  @RequirePermission('branch:read')
  list(@Auth() a: AuthContext) {
    const scope = a.scopeOf('branch:read');
    return this.db.tx(a.tenantId, async (tx) => {
      const { rows } =
        scope === 'all'
          ? await tx.query(`select ${COLUMNS} from branch order by code`)
          : await tx.query(`select ${COLUMNS} from branch where id = any($1) order by code`, [[...scope]]);
      return { items: rows };
    });
  }

  @Get(':branchId')
  @RequirePermission('branch:read')
  async get(@Auth() a: AuthContext, @Param('branchId', ParseUUIDPipe) id: string) {
    return this.db.tx(a.tenantId, async (tx) => {
      const { rows } = await tx.query(`select ${COLUMNS} from branch where id = $1`, [id]);
      if (!rows[0]) throw new NotFoundException();
      return rows[0];
    });
  }

  @Post()
  @OnlyIn('cloud')
  @RequirePermission('branch:manage')
  create(@Auth() a: AuthContext, @Body() dto: CreateBranchDto) {
    return this.db.tx(a.tenantId, async (tx) => {
      const { rows } = await tx.query(
        `insert into branch (id, tenant_id, code, name, kind, parent_branch_id, address, phone, timezone, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning ${COLUMNS}`,
        [newId(), a.tenantId, dto.code, dto.name, dto.kind, dto.parent_branch_id ?? null, dto.address ?? {},
          dto.phone ?? null, dto.timezone ?? null, a.userId],
      );
      await this.audit.record(tx, {
        tenantId: a.tenantId, userId: a.userId, branchId: rows[0].id, action: 'branch.create',
        recordType: 'branch', recordId: rows[0].id, after: rows[0],
      });
      await this.reference.publish(tx, a.tenantId, 'branch', rows[0].id);
      return rows[0];
    });
  }

  @Patch(':branchId')
  @OnlyIn('cloud')
  @RequirePermission('branch:manage')
  update(
    @Auth() a: AuthContext,
    @Param('branchId', ParseUUIDPipe) id: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() dto: UpdateBranchDto,
  ) {
    const version = requireIfMatch(ifMatch);
    return this.db.tx(a.tenantId, async (tx) => {
      const before = await tx.query(`select ${COLUMNS} from branch where id = $1 for update`, [id]);
      if (!before.rows[0]) throw new NotFoundException();
      if (before.rows[0].version !== version) {
        throw new ConflictException({ code: 'version_conflict', message: 'The branch was changed by someone else', current: before.rows[0] });
      }
      const { rows } = await tx.query(
        `update branch set name = coalesce($2, name), address = coalesce($3, address), phone = coalesce($4, phone),
                timezone = coalesce($5, timezone), version = version + 1
          where id = $1 returning ${COLUMNS}`,
        [id, dto.name ?? null, dto.address ?? null, dto.phone ?? null, dto.timezone ?? null],
      );
      await this.audit.record(tx, {
        tenantId: a.tenantId, userId: a.userId, branchId: id, action: 'branch.update', recordType: 'branch',
        recordId: id, before: before.rows[0], after: rows[0],
      });
      await this.reference.publish(tx, a.tenantId, 'branch', id);
      return rows[0];
    });
  }
}
