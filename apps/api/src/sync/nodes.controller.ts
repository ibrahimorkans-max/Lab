import { createHash, randomBytes } from 'node:crypto';
import { Body, Controller, ForbiddenException, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { IsString, IsUUID, Length } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { Auth, AuthContext, OnlyIn, RequirePermission, RequireReauth } from '../auth/auth.decorators';
import { newId } from '../common/ids';
import { DbService } from '../db/db.service';

class EnrollNodeDto {
  @IsUUID() branch_id: string;
  @IsString() @Length(2, 80) name: string;
}

export const ENROLLMENT_HOURS = 24;

/** Cloud: enrolling, listing and revoking Branch Nodes. */
@Controller('sync/nodes')
@OnlyIn('cloud')
export class NodesController {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
  ) {}

  /** Creates a node record and a one-time enrolment token, valid for 24 h. The token is shown once. */
  @Post()
  @RequirePermission('device:manage')
  @RequireReauth()
  enroll(@Auth() a: AuthContext, @Body() dto: EnrollNodeDto) {
    if (!a.allows('device:manage', dto.branch_id)) {
      throw new ForbiddenException({ code: 'permission_denied', message: 'Missing permission device:manage for this branch' });
    }
    const id = newId();
    const token = randomBytes(32).toString('base64url');
    return this.db.tx(a.tenantId, async (tx) => {
      const branch = await tx.query('select 1 from branch where id = $1', [dto.branch_id]);
      if (!branch.rowCount) throw new NotFoundException({ code: 'branch_not_found', message: 'Branch not found' });
      const { rows } = await tx.query(
        `insert into node (id, tenant_id, branch_id, name, status, enrollment_hash, enrollment_expires_at, created_by)
         values ($1, $2, $3, $4, 'pending', $5, now() + make_interval(hours => $6), $7)
         returning id, branch_id, name, status, enrollment_expires_at`,
        [id, a.tenantId, dto.branch_id, dto.name, createHash('sha256').update(token).digest(), ENROLLMENT_HOURS, a.userId],
      );
      await this.audit.record(tx, {
        tenantId: a.tenantId, userId: a.userId, branchId: dto.branch_id, action: 'node.enrolled', recordType: 'node', recordId: id,
        after: rows[0],
      });
      return { ...rows[0], enrollment_token: `${a.tenantId}.${id}.${token}` };
    });
  }

  @Get()
  @RequirePermission('sync:read')
  list(@Auth() a: AuthContext) {
    return this.db.tx(a.tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select n.id, n.branch_id, n.name, n.status, n.app_version, n.registered_at, n.last_push_at, n.last_pull_at,
                n.last_pull_cursor::int as last_pull_cursor, n.last_clock_skew_ms::int as last_clock_skew_ms,
                greatest(coalesce(f.last_seq, 0) - n.last_pull_cursor, 0)::int as events_behind
           from node n left join tenant_feed f on f.tenant_id = n.tenant_id
          order by n.created_at`,
      );
      return { items: rows };
    });
  }

  /** Revoked nodes can no longer push or pull. Their already-accepted data stays. */
  @Post(':id/revoke')
  @RequirePermission('device:manage')
  @RequireReauth()
  @HttpCode(204)
  async revoke(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    await this.db.tx(a.tenantId, async (tx) => {
      const { rows } = await tx.query(`update node set status = 'revoked', secret_hash = null where id = $1 returning branch_id`, [id]);
      if (!rows[0]) throw new NotFoundException();
      await this.audit.record(tx, { tenantId: a.tenantId, userId: a.userId, branchId: rows[0].branch_id, action: 'node.revoked', recordType: 'node', recordId: id });
    });
  }
}
