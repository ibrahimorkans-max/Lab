import { Body, Controller, ForbiddenException, Get, Headers, Inject, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsISO8601, IsNumber, IsObject, IsOptional, IsString, IsUUID, Length, Matches, Max, MaxLength, Min,
  ValidateNested,
} from 'class-validator';
import { Auth, AuthContext, OnlyIn, RequirePermission } from '../auth/auth.decorators';
import { requireIfMatch } from '../common/if-match';
import { APP_CONFIG, AppConfig } from '../config/config';
import { AppointmentKind, AppointmentsService, FIELD_ACTIONS, FieldActionType, ScheduleRule } from './appointments.service';

class RuleDto implements ScheduleRule {
  @IsIn(['branch', 'home']) kind: AppointmentKind;
  @IsArray() @IsInt({ each: true }) weekdays: number[];
  @Matches(/^\d{2}:\d{2}$/) start: string;
  @Matches(/^\d{2}:\d{2}$/) end: string;
  @IsInt() slot_minutes: number;
  @IsInt() capacity: number;
}

class ScheduleDto {
  @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => RuleDto) rules: RuleDto[];
}

class AddressDto {
  @IsString() @Length(3, 200) line1: string;
  @IsOptional() @IsString() @MaxLength(100) area?: string;
  @IsString() @Length(2, 80) city: string;
  @IsOptional() @IsString() @MaxLength(200) landmark?: string;
}

class HomeDto {
  @ValidateNested() @Type(() => AddressDto) address: AddressDto;
  @IsOptional() @IsNumber() @Min(-90) @Max(90) lat?: number;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) lng?: number;
  @IsOptional() @IsInt() @Min(0) charge_minor?: number;
  @IsOptional() @IsUUID() assigned_to?: string;
}

class BookingDto {
  @IsIn(['branch', 'home']) kind: AppointmentKind;
  @IsUUID() patient_id: string;
  @IsISO8601() starts_at: string;
  @IsArray() @ArrayMinSize(1) @IsString({ each: true }) tests: string[];
  @IsOptional() @IsString() @MaxLength(500) notes?: string;
  @IsOptional() @ValidateNested() @Type(() => HomeDto) home?: HomeDto;
}

class AssignDto {
  @IsUUID() user_id: string;
}

class ReasonDto {
  @IsString() @Length(3, 300) reason: string;
}

class CompleteDto {
  @IsOptional() @IsUUID() order_id?: string;
}

class FieldActionDto {
  @IsUUID() id: string;
  @IsUUID() appointment_id: string;
  @IsIn(FIELD_ACTIONS) type: FieldActionType;
  @IsISO8601() at: string;
  @IsOptional() @IsObject() data?: Record<string, unknown>;
}

class FieldSyncDto {
  @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => FieldActionDto) actions: FieldActionDto[];
}

/** APT-001..003. Bookings and visits live on the branch server and work offline. */
@Controller()
@OnlyIn('node')
export class AppointmentsController {
  constructor(
    private readonly appts: AppointmentsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get('appointments/schedule')
  @RequirePermission('appointment:read')
  schedule(@Auth() a: AuthContext) {
    return this.appts.schedule(a.tenantId, this.branch());
  }

  @Put('appointments/schedule')
  @RequirePermission('appointment:manage')
  saveSchedule(@Auth() a: AuthContext, @Headers('if-match') ifMatch: string | undefined, @Body() dto: ScheduleDto) {
    return this.appts.saveSchedule(a.tenantId, this.branch(), a.userId, dto.rules, requireIfMatch(ifMatch));
  }

  @Get('appointments/availability')
  @RequirePermission('appointment:read')
  availability(@Auth() a: AuthContext, @Query('date') date: string, @Query('kind') kind: AppointmentKind = 'branch') {
    return this.appts.availability(a.tenantId, this.branch(), date, kind);
  }

  @Get('appointments/collectors')
  @RequirePermission('appointment:manage')
  collectors(@Auth() a: AuthContext) {
    return this.appts.collectors(a.tenantId, this.branch());
  }

  @Get('appointments')
  @RequirePermission('appointment:read')
  list(@Auth() a: AuthContext, @Query('date') date: string, @Query('kind') kind?: string, @Query('status') status?: string) {
    return this.appts.list(a.tenantId, this.branch(), { date, kind: kind || undefined, status: status || undefined });
  }

  @Get('appointments/:id')
  @RequirePermission('appointment:read')
  get(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.appts.get(a.tenantId, id);
  }

  /** A home booking also creates the order and invoice, so it needs order:create too. */
  @Post('appointments')
  @RequirePermission('appointment:manage')
  book(@Auth() a: AuthContext, @Body() dto: BookingDto) {
    if (dto.kind === 'home' && !a.allows('order:create', this.branch())) {
      throw new ForbiddenException({ code: 'permission_denied', message: 'Missing permission order:create for this branch' });
    }
    return this.appts.book(a.tenantId, this.branch(), a.userId, dto);
  }

  @Post('appointments/:id/assign')
  @RequirePermission('appointment:manage')
  assign(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AssignDto) {
    return this.appts.assign(a.tenantId, this.branch(), a.userId, id, dto.user_id);
  }

  @Post('appointments/:id/cancel')
  @RequirePermission('appointment:manage')
  cancel(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.appts.cancel(a.tenantId, this.branch(), a.userId, id, dto.reason);
  }

  @Post('appointments/:id/check-in')
  @RequirePermission('appointment:manage')
  checkIn(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.appts.checkIn(a.tenantId, this.branch(), a.userId, id);
  }

  @Post('appointments/:id/complete')
  @RequirePermission('appointment:manage')
  complete(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CompleteDto) {
    return this.appts.complete(a.tenantId, this.branch(), a.userId, id, dto.order_id);
  }

  @Post('appointments/:id/no-show')
  @RequirePermission('appointment:manage')
  noShow(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.appts.noShow(a.tenantId, this.branch(), a.userId, id);
  }

  /** APT-003: the phlebotomist's day, downloaded to the phone. */
  @Get('field/run-sheet')
  @RequirePermission('appointment:read')
  runSheet(@Auth() a: AuthContext, @Query('date') date?: string) {
    return this.appts.runSheet(a.tenantId, this.branch(), a.userId, date || undefined);
  }

  /** APT-003: what was done offline, uploaded when the phone is back on the network. */
  @Post('field/sync')
  @RequirePermission('appointment:read')
  fieldSync(@Auth() a: AuthContext, @Body() dto: FieldSyncDto) {
    const b = this.branch();
    return this.appts.fieldSync(a.tenantId, b, a.userId, { collect: a.allows('specimen:collect', b), pay: a.allows('billing:collect', b) }, dto.actions);
  }

  private branch(): string {
    return this.config.nodeIdentity!.branch_id;
  }
}
