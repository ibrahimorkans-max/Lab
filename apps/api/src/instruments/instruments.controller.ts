import { Body, Controller, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Query, Res } from '@nestjs/common';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsNumber, IsOptional, IsString, IsUUID, Length, Matches, MaxLength, ValidateNested } from 'class-validator';
import { Response } from 'express';
import { Auth, AuthContext, OnlyIn, Public, RequirePermission, RequireReauth } from '../auth/auth.decorators';
import { APP_CONFIG, AppConfig } from '../config/config';
import { requireIfMatch } from '../common/if-match';
import { IncomingMessage, InstrumentsService, Mapping } from './instruments.service';
import { MODEL_PRESETS } from './profiles';

class MappingDto implements Mapping {
  @IsString() @Length(1, 40) instrument_code: string;
  @IsString() @Length(1, 24) test_code: string;
  @IsString() @Length(1, 24) parameter_code: string;
  @IsOptional() @IsNumber() factor?: number;
}

class AnalyzerDto {
  @Matches(/^[A-Z0-9_-]{2,20}$/) code: string;
  @IsString() @Length(2, 80) name: string;
  @IsIn(MODEL_PRESETS.map((p) => p.model)) model: string;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => MappingDto) mappings?: MappingDto[];
}

class AnalyzerUpdateDto {
  @IsOptional() @IsString() @Length(2, 80) name?: string;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => MappingDto) mappings?: MappingDto[];
  @IsOptional() @IsIn(['active', 'inactive']) status?: 'active' | 'inactive';
}

class AgentDto {
  @IsString() @Length(2, 80) name: string;
}

class MessageDto implements IncomingMessage {
  @IsUUID() message_id: string;
  @IsString() @Length(1, 20) analyzer_code: string;
  @IsIn(['astm', 'hl7']) protocol: 'astm' | 'hl7';
  @IsString() raw: string;
  @IsString() received_at: string;
}

class ReportedPrinterDto {
  @IsString() @Length(1, 40) id: string;
  @IsString() @Length(1, 80) name: string;
  @IsIn(['label', 'receipt']) kind: 'label' | 'receipt';
}

class ClaimDto {
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => ReportedPrinterDto) printers?: ReportedPrinterDto[];
}

class JobDoneDto {
  @IsOptional() @IsString() @MaxLength(500) error?: string | null;
}

class ReasonDto {
  @IsString() @Length(3, 300) reason: string;
}

class LabelPrintDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @IsUUID('all', { each: true }) specimen_ids: string[];
  @IsUUID() printer_id: string;
}

/** Spec module 9 and SPC-003. Devices are local to a branch, so all of this lives on the Branch Node. */
@Controller()
@OnlyIn('node')
export class InstrumentsController {
  constructor(
    private readonly instruments: InstrumentsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private get branch() {
    return this.config.nodeIdentity!.branch_id;
  }

  // ---- called by the Device Agent (its own credential, not a user session)

  @Public()
  @Post('instruments/messages')
  @HttpCode(200)
  async message(@Headers('authorization') auth: string | undefined, @Body() dto: MessageDto) {
    const agent = await this.instruments.authenticate(auth);
    return this.instruments.receive(agent, dto);
  }

  @Public()
  @Post('instruments/print-jobs/claim')
  @HttpCode(200)
  async claim(@Headers('authorization') auth: string | undefined, @Body() dto: ClaimDto) {
    const agent = await this.instruments.authenticate(auth);
    return this.instruments.claimJobs(agent, dto.printers ?? []);
  }

  @Public()
  @Post('instruments/print-jobs/:id/done')
  @HttpCode(204)
  async done(@Headers('authorization') auth: string | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() dto: JobDoneDto) {
    const agent = await this.instruments.authenticate(auth);
    await this.instruments.finishJob(agent, id, dto.error ?? null);
  }

  // ---- staff

  @Get('instruments/presets')
  @RequirePermission('result:read')
  presets() {
    return { items: MODEL_PRESETS };
  }

  @Get('instruments/analyzers')
  @RequirePermission('result:read')
  analyzers(@Auth() a: AuthContext) {
    return this.instruments.listAnalyzers(a.tenantId).then((items) => ({ items }));
  }

  @Post('instruments/analyzers')
  @RequirePermission('device:manage')
  createAnalyzer(@Auth() a: AuthContext, @Body() dto: AnalyzerDto) {
    return this.instruments.createAnalyzer(a.tenantId, a.userId, this.branch, dto);
  }

  /** Mappings decide which value lands in which result, so changing them needs re-auth. */
  @Patch('instruments/analyzers/:id')
  @RequirePermission('device:manage')
  @RequireReauth()
  updateAnalyzer(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Headers('if-match') ifMatch: string | undefined, @Body() dto: AnalyzerUpdateDto) {
    return this.instruments.updateAnalyzer(a.tenantId, a.userId, id, requireIfMatch(ifMatch), dto);
  }

  @Get('instruments/messages')
  @RequirePermission('result:read')
  messages(@Auth() a: AuthContext, @Query('status') status?: string) {
    return this.instruments.listMessages(a.tenantId, status).then((items) => ({ items }));
  }

  @Post('instruments/messages/:id/reprocess')
  @RequirePermission('result:enter')
  @HttpCode(200)
  reprocess(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.instruments.reprocess(a.tenantId, a.userId, id);
  }

  @Post('instruments/messages/:id/discard')
  @RequirePermission('result:enter')
  @HttpCode(204)
  async discard(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    await this.instruments.discard(a.tenantId, a.userId, id, dto.reason);
  }

  @Get('instruments/agents')
  @RequirePermission('device:manage')
  agents(@Auth() a: AuthContext) {
    return this.instruments.listAgents(a.tenantId).then((items) => ({ items }));
  }

  /** Returns the agent's token once; it goes into the agent's configuration file. */
  @Post('instruments/agents')
  @RequirePermission('device:manage')
  @RequireReauth()
  createAgent(@Auth() a: AuthContext, @Body() dto: AgentDto) {
    return this.instruments.createAgent(a.tenantId, a.userId, this.branch, dto.name);
  }

  @Post('instruments/agents/:id/revoke')
  @RequirePermission('device:manage')
  @RequireReauth()
  @HttpCode(204)
  async revokeAgent(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    await this.instruments.revokeAgent(a.tenantId, a.userId, id);
  }

  @Get('instruments/printers')
  @RequirePermission('specimen:print')
  printers(@Auth() a: AuthContext) {
    return this.instruments.listPrinters(a.tenantId).then((items) => ({ items }));
  }

  @Post('specimens/labels/print')
  @RequirePermission('specimen:print')
  printLabels(@Auth() a: AuthContext, @Body() dto: LabelPrintDto) {
    return this.instruments.printLabels(a.tenantId, a.userId, dto.specimen_ids, dto.printer_id);
  }

  @Get('specimens/:id/label.zpl')
  @RequirePermission('specimen:print')
  async label(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
    res.type('text/plain').send(await this.instruments.labelFor(a.tenantId, id));
  }
}
