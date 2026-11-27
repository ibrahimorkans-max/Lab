import { Body, Controller, ForbiddenException, Get, Headers, Inject, NotFoundException, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { IsIn, IsInt, IsOptional, IsString, Length, MaxLength, Min } from 'class-validator';
import { Auth, AuthContext, OnlyIn, RequirePermission, RequireReauth } from '../auth/auth.decorators';
import { APP_CONFIG, AppConfig } from '../config/config';
import { DbService } from '../db/db.service';
import { BillingService, PAYMENT_METHODS, PaymentMethod } from './billing.service';

class PaymentDto {
  @IsIn(PAYMENT_METHODS) method: PaymentMethod;
  @IsInt() @Min(1) amount_minor: number;
  /** Card slip, transfer or wallet transaction reference. */
  @IsOptional() @IsString() @MaxLength(80) reference?: string;
}

class RefundDto {
  @IsInt() @Min(1) amount_minor: number;
  @IsString() @Length(3, 500) reason: string;
}

/** Spec module 11 (UI-013). Money moves on the branch server that owns the order. */
@Controller()
export class BillingController {
  constructor(
    private readonly billing: BillingService,
    private readonly db: DbService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get('orders/:id/invoice')
  @RequirePermission('billing:read')
  async invoice(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) orderId: string) {
    const inv = await this.billing.forOrder(a.tenantId, orderId);
    if (!a.allows('billing:read', inv.branch_id)) throw new NotFoundException();
    return inv;
  }

  /** Idempotency-Key is required: a repeated request returns the first payment (BIL-004). */
  @Post('invoices/:id/payments')
  @OnlyIn('node')
  @RequirePermission('billing:collect')
  pay(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Headers('idempotency-key') key: string, @Body() dto: PaymentDto) {
    return this.billing.pay(a.tenantId, a.userId, id, dto, key);
  }

  @Get('payments/:id/receipt')
  @RequirePermission('billing:read')
  receipt(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.billing.receipt(a.tenantId, id);
  }

  @Post('payments/:id/refunds')
  @OnlyIn('node')
  @RequirePermission('billing:refund')
  @RequireReauth()
  refund(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Headers('idempotency-key') key: string, @Body() dto: RefundDto) {
    return this.billing.refund(a.tenantId, a.userId, id, dto.amount_minor, dto.reason, key);
  }

  @Get('billing/outstanding')
  @RequirePermission('billing:read')
  outstanding(@Auth() a: AuthContext) {
    const scope = a.scopeOf('billing:read');
    return this.billing.outstanding(a.tenantId, scope === 'all' ? 'all' : [...scope]);
  }

  /** BIL-014. On a branch server the branch is the server's own; in the cloud, pass branch_id. */
  @Get('billing/daily')
  @RequirePermission('billing:read')
  async daily(@Auth() a: AuthContext, @Query('date') date?: string, @Query('branch_id') branchId?: string) {
    const branch = this.config.deploymentMode === 'node' ? this.config.nodeIdentity!.branch_id : branchId;
    if (!branch) throw new NotFoundException({ code: 'branch_required', message: 'Pass branch_id' });
    if (!a.allows('billing:read', branch)) throw new ForbiddenException({ code: 'permission_denied', message: 'Missing permission billing:read for this branch' });
    const day = date ?? (await this.today(a.tenantId, branch));
    return this.billing.daily(a.tenantId, branch, day, this.config.deploymentMode);
  }

  private async today(tenantId: string, branchId: string): Promise<string> {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select to_char(now() at time zone coalesce(b.timezone, t.timezone), 'YYYY-MM-DD') as d
           from branch b join tenant t on t.id = b.tenant_id where b.id = $1`,
        [branchId],
      );
      return rows[0]?.d ?? new Date().toISOString().slice(0, 10);
    });
  }
}
