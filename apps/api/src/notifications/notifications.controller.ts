import { Body, Controller, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Post, Put, Query, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import { IsIn, IsOptional, IsString, Length, MaxLength } from 'class-validator';
import { Auth, AuthContext, OnlyIn, Public, RequirePermission } from '../auth/auth.decorators';
import { requireIfMatch } from '../common/if-match';
import { APP_CONFIG, AppConfig } from '../config/config';
import { NotificationsService } from './notifications.service';
import { Channel } from './providers';
import { CHANNELS, EVENTS, LANGUAGES, NotificationEvent } from './templates';

class TemplateDto {
  @IsIn(EVENTS) event: NotificationEvent;
  @IsIn(CHANNELS) channel: Channel;
  @IsIn(LANGUAGES) language: string;
  @IsOptional() @IsString() @MaxLength(200) subject?: string;
  @IsString() @Length(1, 2000) body: string;
}

class ReceiptDto {
  @IsString() @Length(1, 200) message_id: string;
  @IsIn(['delivered', 'undelivered']) status: 'delivered' | 'undelivered';
  @IsOptional() @IsString() @MaxLength(500) error?: string;
}

/** Spec module 14: what was sent, templates, and the gateway's delivery receipts. */
@Controller('notifications')
export class NotificationsController {
  constructor(
    private readonly notifications: NotificationsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get()
  @OnlyIn('cloud')
  @RequirePermission('notification:read')
  list(@Auth() a: AuthContext, @Query('status') status?: string, @Query('event') event?: string) {
    return this.notifications.deliveries(a.tenantId, { status: status || undefined, event: event || undefined });
  }

  @Get('requests')
  @OnlyIn('node')
  @RequirePermission('notification:read')
  requests(@Auth() a: AuthContext) {
    return this.notifications.requests(a.tenantId);
  }

  @Post(':id/retry')
  @OnlyIn('cloud')
  @RequirePermission('notification:manage')
  retry(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.notifications.retry(a.tenantId, a.userId, id);
  }

  @Get('templates')
  @OnlyIn('cloud')
  @RequirePermission('notification:read')
  templates(@Auth() a: AuthContext) {
    return this.notifications.templates(a.tenantId);
  }

  @Put('templates')
  @OnlyIn('cloud')
  @RequirePermission('notification:manage')
  saveTemplate(@Auth() a: AuthContext, @Headers('if-match') ifMatch: string | undefined, @Body() dto: TemplateDto) {
    return this.notifications.saveTemplate(a.tenantId, a.userId, dto, requireIfMatch(ifMatch));
  }

  /** NTF-004: the gateway reports delivery. It authenticates with a shared token. */
  @Post('receipts/:provider')
  @Public()
  @OnlyIn('cloud')
  @HttpCode(204)
  async receipt(@Param('provider') provider: string, @Headers('authorization') auth: string | undefined, @Body() dto: ReceiptDto) {
    const expected = process.env.NOTIFY_CALLBACK_TOKEN;
    const given = auth?.replace(/^Bearer /, '') ?? '';
    if (!expected || given.length !== expected.length || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
      throw new UnauthorizedException({ code: 'unauthenticated', message: 'Invalid callback token' });
    }
    await this.notifications.receipt(provider, dto.message_id, dto.status, dto.error);
  }
}
