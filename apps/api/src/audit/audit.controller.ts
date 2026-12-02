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
  list(
    @Auth() a: AuthContext, @Query('before_seq') beforeSeq?: string, @Query('limit') limit?: string,
    @Query('action') action?: string, @Query('user_id') userId?: string, @Query('record_id') recordId?: string,
  ) {
    const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const uuid = (v?: string) => (v && /^[0-9a-f-]{36}$/i.test(v) ? v : null);
    // Cursor "<server_time>|<id>": seq is per node, so it cannot order a cloud that holds several nodes' chains.
    const [curTime, curId] = (beforeSeq ?? '').split('|');
    const cursorOk = !!curTime && /^[0-9 :.+T-]{10,40}$/.test(curTime) && !!uuid(curId);
    return this.db.tx(a.tenantId, async (tx) => {
      // The action filter matches a prefix: "user." finds every change to users.
      const { rows } = await tx.query(
        `select e.id, e.node_id, e.seq, e.branch_id, b.code as branch_code, e.user_id, u.display_name as user_name, e.device_id, e.action,
                e.record_type, e.record_id, e.before, e.after, e.reason, e.local_time, e.server_time, e.server_time::text as cursor_time, encode(e.hash, 'hex') as hash
           from audit_event e left join app_user u on u.id = e.user_id left join branch b on b.id = e.branch_id
          where ($1::timestamptz is null or (e.server_time, e.id) < ($1::timestamptz, $6::uuid))
            and ($3::text is null or e.action like $3 || '%') and ($4::uuid is null or e.user_id = $4) and ($5::uuid is null or e.record_id = $5)
          order by e.server_time desc, e.id desc limit $2`,
        [cursorOk ? curTime : null, n, action?.trim() || null, uuid(userId), uuid(recordId), cursorOk ? curId : null],
      );
      const last = rows[rows.length - 1];
      return { items: rows, next_cursor: rows.length === n ? `${last.cursor_time}|${last.id}` : null };
    });
  }

  @Get('verify')
  @RequirePermission('audit:read')
  async verify(@Auth() a: AuthContext) {
    const brokenAt = await this.db.tx(a.tenantId, (tx) => this.audit.verifyChain(tx, a.tenantId));
    return { intact: brokenAt === null, broken_at_seq: brokenAt };
  }
}
