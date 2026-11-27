import { Body, Controller, ForbiddenException, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Length, Matches, MaxLength, Min, ValidateNested } from 'class-validator';
import { Response } from 'express';
import { Auth, AuthContext, OnlyIn, RequirePermission, RequireReauth } from '../auth/auth.decorators';
import { APP_CONFIG, AppConfig } from '../config/config';
import { ExpenseSource, ShiftsService } from './shifts.service';

class OpenShiftDto {
  @IsInt() @Min(0) opening_float_minor: number;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
}

class CloseShiftDto {
  @IsInt() @Min(0) counted_minor: number;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
}

class AdjustShiftDto {
  @IsInt() amount_minor: number;
  @IsString() @Length(3, 500) reason: string;
}

class AttachmentDto {
  @IsString() @Length(1, 120) name: string;
  @IsString() type: string;
  @IsString() base64: string;
}

class ExpenseDto {
  @IsString() @Length(2, 60) category: string;
  @IsOptional() @IsString() @MaxLength(300) description?: string;
  @IsInt() @Min(1) amount_minor: number;
  @IsString() @Length(2, 120) payee: string;
  @IsIn(['drawer', 'bank', 'card', 'other']) paid_from: ExpenseSource;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) spent_on?: string;
  @IsOptional() @ValidateNested() @Type(() => AttachmentDto) attachment?: AttachmentDto;
}

class ReasonDto {
  @IsString() @Length(3, 500) reason: string;
}

/** BIL-010/011 cash shifts and BIL-015 expenses. Money moves on the branch server. */
@Controller()
export class ShiftsController {
  constructor(
    private readonly shifts: ShiftsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get('shifts/current')
  @OnlyIn('node')
  @RequirePermission('billing:collect')
  current(@Auth() a: AuthContext) {
    return this.shifts.current(a.tenantId, this.branch(), a.userId);
  }

  @Post('shifts')
  @OnlyIn('node')
  @RequirePermission('billing:collect')
  open(@Auth() a: AuthContext, @Body() dto: OpenShiftDto) {
    return this.shifts.open(a.tenantId, this.branch(), a.userId, dto.opening_float_minor, dto.note);
  }

  @Get('shifts')
  @RequirePermission('billing:read')
  list(@Auth() a: AuthContext, @Query('status') status?: string, @Query('date') date?: string) {
    const scope = a.scopeOf('billing:read');
    return this.shifts.list(a.tenantId, scope === 'all' ? 'all' : [...scope], { status: status || undefined, date: date || undefined });
  }

  @Get('shifts/:id')
  @RequirePermission('billing:read')
  async get(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    const s = await this.shifts.get(a.tenantId, id);
    if (!a.allows('billing:read', s.branch_id)) throw new NotFoundException();
    return s;
  }

  @Post('shifts/:id/close')
  @OnlyIn('node')
  @RequirePermission('billing:collect')
  close(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CloseShiftDto) {
    return this.shifts.close(a.tenantId, a.userId, a.allows('billing:adjust_shift', this.branch()), id, dto.counted_minor, dto.note);
  }

  @Post('shifts/:id/adjustments')
  @OnlyIn('node')
  @RequirePermission('billing:adjust_shift')
  @RequireReauth()
  adjust(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AdjustShiftDto) {
    return this.shifts.adjust(a.tenantId, a.userId, id, dto.amount_minor, dto.reason);
  }

  @Get('expenses')
  @RequirePermission('billing:read')
  expenses(@Auth() a: AuthContext, @Query('from') from?: string, @Query('to') to?: string) {
    const scope = a.scopeOf('billing:read');
    return this.shifts.expenses(a.tenantId, scope === 'all' ? 'all' : [...scope], from || undefined, to || undefined);
  }

  @Post('expenses')
  @OnlyIn('node')
  @RequirePermission('billing:collect')
  record(@Auth() a: AuthContext, @Body() dto: ExpenseDto) {
    return this.shifts.recordExpense(a.tenantId, this.branch(), a.userId, dto);
  }

  @Post('expenses/:id/void')
  @OnlyIn('node')
  @RequirePermission('billing:adjust_shift')
  void(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.shifts.voidExpense(a.tenantId, a.userId, id, dto.reason);
  }

  @Get('expenses/:id/attachment')
  @RequirePermission('billing:read')
  async attachment(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
    const f = await this.shifts.attachment(a.tenantId, id);
    if (!a.allows('billing:read', f.branch_id)) throw new ForbiddenException({ code: 'permission_denied', message: 'Missing permission billing:read for this branch' });
    res.setHeader('Content-Type', f.attachment_type);
    res.setHeader('Content-Disposition', `inline; filename="${f.attachment_name.replace(/[^\w.\- ]/g, '_')}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(f.attachment);
  }

  private branch(): string {
    return this.config.nodeIdentity!.branch_id;
  }
}
