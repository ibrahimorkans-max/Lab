import { Body, Controller, Get, Patch, Post, Req } from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, MinLength, ValidateNested,
} from 'class-validator';
import { Request } from 'express';
import { Auth, AuthContext, OnlyIn, Public, RequirePermission, RequireReauth } from '../auth/auth.decorators';
import { MIN_PASSWORD_LENGTH } from '../auth/password';
import { TenancyService } from './tenancy.service';

export class SignupBranchDto {
  @Matches(/^[A-Z0-9]{2,6}$/) code: string;
  @IsString() @Length(2, 120) name: string;
}

export class SignupAdminDto {
  @Matches(/^[a-zA-Z0-9._-]{3,40}$/) username: string;
  @IsString() @Length(2, 120) display_name: string;
  @IsEmail() email: string;
  @IsString() @MinLength(MIN_PASSWORD_LENGTH) @MaxLength(200) password: string;
}

export class SignupDto {
  @IsString() @Length(2, 120) name: string;
  @Matches(/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/) slug: string;
  @Matches(/^[A-Z]{2}$/) country: string;
  @Matches(/^[A-Z]{3}$/) currency: string;
  @IsString() @MaxLength(64) timezone: string;
  @ValidateNested() @Type(() => SignupBranchDto) branch: SignupBranchDto;
  @ValidateNested() @Type(() => SignupAdminDto) admin: SignupAdminDto;
  @IsOptional() @IsString() @MaxLength(64) plan?: string;
}

export class TenantSettingsDto {
  /** AUT-006: may pathologists authorize results while the branch server is offline? */
  @IsOptional() @IsBoolean() offline_authorization?: boolean;
  /** RES-007: departments where the person who entered a result may also verify it. */
  @IsOptional() @IsArray() @IsString({ each: true }) single_person_departments?: string[];
  /** BIL-007: discounts up to this percent need no supervisor (default 0). */
  @IsOptional() @IsNumber() @Min(0) @Max(100) discount_limit_pct?: number;
  /** APT-002: default charge for a home collection, in minor units. */
  @IsOptional() @IsInt() @Min(0) home_collection_charge_minor?: number;
  /** APT-004: reminders this many hours before a visit. */
  @IsOptional() @IsArray() @ArrayMaxSize(4) @IsInt({ each: true }) @Min(1, { each: true }) @Max(168, { each: true }) appointment_reminder_hours?: number[];
  /** NTF: channels the lab uses for patient messages. */
  @IsOptional() @IsArray() @ArrayUnique() @IsIn(['sms', 'whatsapp', 'email'], { each: true }) notify_channels?: string[];
  /** NTF-001: language of patient messages unless the patient chose one. */
  @IsOptional() @IsIn(['en', 'ur']) default_language?: string;
  /** Phones that receive critical-value SMS alerts, besides staff email. */
  @IsOptional() @IsArray() @ArrayMaxSize(10) @Matches(/^\+?[0-9 ()-]{7,20}$/, { each: true }) critical_alert_phones?: string[];
  /** INV-007: warn this many days before a lot expires. */
  @IsOptional() @IsInt() @Min(1) @Max(365) inventory_expiry_alert_days?: number;
}

@Controller()
export class TenancyController {
  constructor(private readonly tenancy: TenancyService) {}

  /** TEN-002: self-service signup. Creates the tenant, first branch, role templates and owner, and logs the owner in. */
  @Public()
  @OnlyIn('cloud')
  @Post('tenants/signup')
  signup(@Body() dto: SignupDto, @Req() req: Request) {
    return this.tenancy.signup(dto, { userAgent: req.headers['user-agent'], ip: req.ip });
  }

  @Get('tenant')
  @RequirePermission('tenant:read')
  current(@Auth() a: AuthContext) {
    return this.tenancy.current(a.tenantId);
  }

  /** Clinical policy settings. Reaches every node with the tenant record. */
  @Patch('tenant/settings')
  @OnlyIn('cloud')
  @RequirePermission('tenant:manage')
  @RequireReauth()
  updateSettings(@Auth() a: AuthContext, @Body() dto: TenantSettingsDto) {
    return this.tenancy.updateSettings(a.tenantId, a.userId, dto);
  }
}
