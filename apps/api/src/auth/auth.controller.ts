import { Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import { IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';
import { Request } from 'express';
import { DbService } from '../db/db.service';
import { Auth, AuthContext, OnlyIn, Public } from './auth.decorators';
import { AuthService } from './auth.service';

class LoginDto {
  @IsString() @MaxLength(40) tenant: string;
  @IsString() @MaxLength(100) username: string;
  @IsString() @MaxLength(200) password: string;
  @IsOptional() @Matches(/^\d{6}$/) totp?: string;
}

class RefreshDto {
  @IsString() @MaxLength(200) refresh_token: string;
}

class PasswordDto {
  @IsString() @MaxLength(200) password: string;
}

class TotpDto {
  @IsString() @Length(6, 6) code: string;
}

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly db: DbService,
  ) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  login(@Body() dto: LoginDto, @Req() req: Request) {
    return this.auth.login(dto.tenant, dto.username, dto.password, dto.totp, {
      userAgent: req.headers['user-agent'],
      ip: req.ip,
    });
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  refresh(@Body() dto: RefreshDto) {
    return this.auth.refresh(dto.refresh_token);
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@Auth() a: AuthContext) {
    await this.auth.logout(a.tenantId, a.userId, a.sessionId);
  }

  @Post('reauth')
  @HttpCode(204)
  async reauth(@Auth() a: AuthContext, @Body() dto: PasswordDto) {
    await this.auth.reauth(a.tenantId, a.userId, a.sessionId, dto.password);
  }

  @Post('mfa/enroll')
  @OnlyIn('cloud')
  enrollMfa(@Auth() a: AuthContext) {
    return this.auth.enrollMfa(a.tenantId, a.userId);
  }

  @Post('mfa/activate')
  @OnlyIn('cloud')
  @HttpCode(204)
  async activateMfa(@Auth() a: AuthContext, @Body() dto: TotpDto) {
    await this.auth.activateMfa(a.tenantId, a.userId, dto.code);
  }

  @Get('me')
  async me(@Auth() a: AuthContext) {
    const user = await this.db.tx(a.tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select u.id, u.username, u.email, u.display_name, u.qualification, u.mfa_enabled,
                t.id as tenant_id, t.slug as tenant_slug, t.name as tenant_name, t.subscription_state
           from app_user u join tenant t on t.id = u.tenant_id where u.id = $1`,
        [a.userId],
      );
      return rows[0];
    });
    const permissions = [...a.permissions].sort().map((p) => {
      const scope = a.scopeOf(p);
      return scope === 'all' ? { permission: p, all_branches: true } : { permission: p, branch_ids: [...scope] };
    });
    return { ...user, permissions };
  }
}
