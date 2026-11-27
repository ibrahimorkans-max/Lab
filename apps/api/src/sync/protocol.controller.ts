import { Body, Controller, Get, Headers, HttpCode, Post, Query } from '@nestjs/common';
import { IsArray, IsOptional, IsString, MaxLength } from 'class-validator';
import { OnlyIn, Public } from '../auth/auth.decorators';
import { ChangeEnvelope } from './envelope';
import { AuditWire, IngestService, MIN_NODE_VERSION } from './ingest.service';

class RegisterDto {
  @IsString() @MaxLength(200) enrollment_token: string;
  @IsString() @MaxLength(200) public_key: string;
  @IsOptional() @IsString() @MaxLength(40) app_version?: string;
}

class PushDto {
  @IsString() node_id: string;
  @IsOptional() @IsString() sent_at?: string;
  @IsOptional() @IsString() @MaxLength(40) app_version?: string;
  // Each envelope is checked field by field in IngestService; a bad one is rejected on its own.
  @IsArray() events: ChangeEnvelope[];
}

class AuditPushDto {
  @IsArray() events: AuditWire[];
}

/**
 * The node-to-cloud protocol (spec 13, "Sync endpoints"). Nodes authenticate with
 * their node credential, not a user token, so these routes skip the user guard.
 */
@Controller('sync/v1')
@OnlyIn('cloud')
@Public()
export class ProtocolController {
  constructor(private readonly ingest: IngestService) {}

  @Get('health')
  health() {
    return { ok: true, server_time: new Date().toISOString(), min_node_version: MIN_NODE_VERSION };
  }

  @Post('register')
  register(@Body() dto: RegisterDto) {
    return this.ingest.register(dto.enrollment_token, dto.public_key, dto.app_version);
  }

  @Post('push')
  @HttpCode(200)
  async push(@Headers('authorization') auth: string | undefined, @Body() dto: PushDto) {
    const node = await this.ingest.authenticate(auth);
    return this.ingest.push(node, dto.events, dto.sent_at);
  }

  /** AUD-001: the node's audit chain, in seq order; the cloud checks every link. */
  @Post('audit')
  @HttpCode(200)
  async audit(@Headers('authorization') auth: string | undefined, @Body() dto: AuditPushDto) {
    const node = await this.ingest.authenticate(auth);
    return this.ingest.pushAudit(node, dto.events);
  }

  @Get('pull')
  async pull(@Headers('authorization') auth: string | undefined, @Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    const node = await this.ingest.authenticate(auth);
    return this.ingest.pull(node, Math.max(Number(cursor) || 0, 0), Number(limit) || 0);
  }
}
