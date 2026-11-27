import { Controller, Get, Query } from '@nestjs/common';
import { Auth, AuthContext, RequirePermission } from '../auth/auth.decorators';
import { DbService } from '../db/db.service';
import { AuditService } from './audit.service';

@Controller('audit')
export class AuditController {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
  ) {}

  /** Newest first, cursor = the `seq` to continue below. */
  @Get()
  @RequirePermission('audit:read')
  list(@Auth() a: AuthContext, @Query('before_seq') beforeSeq?: string, @Query('limit') limit?: string) {
    const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const before = Number(beforeSeq) || Number.MAX_SAFE_INTEGER;
    return this.db.tx(a.tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select id, node_id, seq, branch_id, user_id, device_id, action, record_type, record_id, before, after,
                reason, local_time, server_time, encode(hash, 'hex') as hash
           from audit_event where seq < $1 order by seq desc limit $2`,
        [before, n],
      );
      return { items: rows, next_cursor: rows.length === n ? String(rows[rows.length - 1].seq) : null };
    });
  }

  @Get('verify')
  @RequirePermission('audit:read')
  async verify(@Auth() a: AuthContext) {
    const brokenAt = await this.db.tx(a.tenantId, (tx) => this.audit.verifyChain(tx, a.tenantId));
    return { intact: brokenAt === null, broken_at_seq: brokenAt };
  }
}
