import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsISO8601,
  IsUUID,
  Length,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Response } from 'express';
import { Auth, AuthContext, OnlyIn, Public, RequirePermission, RequireReauth } from '../auth/auth.decorators';
import { requireIfMatch } from '../common/if-match';
import { DbService } from '../db/db.service';
import { CatalogDoc } from './catalog';
import { CatalogService } from './catalog.service';
import { OrdersService } from './orders.service';
import { PatientsService } from './patients.service';
import { ReportsService } from './reports.service';
import { ResultsService } from './results.service';
import { REJECTION_REASONS, RejectionReason, SpecimensService } from './specimens.service';

/** In the cloud, records of a branch are visible only with the permission in that branch. */
function assertBranch(a: AuthContext, permission: string, branchId: string) {
  if (!a.allows(permission, branchId)) throw new NotFoundException();
}

// ----------------------------------------------------------------------------- catalog

class PublishDto {
  @IsString() @Length(3, 500) notes: string;
}

class CatalogImportDto {
  @IsString() @Length(1, 200) filename: string;
  @IsString() base64: string;
  @IsIn(['merge', 'replace']) mode: 'merge' | 'replace';
  @IsOptional() @IsBoolean() dry_run?: boolean;
}

@Controller('catalog')
export class CatalogController {
  constructor(private readonly catalog: CatalogService) {}

  @Get()
  @RequirePermission('catalog:read')
  async current(@Auth() a: AuthContext) {
    const c = await this.catalog.current(a.tenantId);
    return { id: c.id, number: c.number, published_at: c.published_at, ...c.doc };
  }

  @Get('draft')
  @OnlyIn('cloud')
  @RequirePermission('catalog:manage')
  draft(@Auth() a: AuthContext) {
    return this.catalog.getDraft(a.tenantId);
  }

  @Put('draft')
  @OnlyIn('cloud')
  @RequirePermission('catalog:manage')
  saveDraft(@Auth() a: AuthContext, @Headers('if-match') ifMatch: string | undefined, @Body() doc: CatalogDoc) {
    return this.catalog.saveDraft(a.tenantId, a.userId, doc, requireIfMatch(ifMatch));
  }

  /** CAT-009: tests from Excel or CSV into the draft (dry_run first to see what would change). */
  @Post('import')
  @OnlyIn('cloud')
  @RequirePermission('catalog:manage')
  @HttpCode(200)
  importFile(@Auth() a: AuthContext, @Headers('if-match') ifMatch: string | undefined, @Body() dto: CatalogImportDto) {
    return this.catalog.importFile(a.tenantId, a.userId, dto, dto.mode, dto.dry_run !== false, ifMatch ? requireIfMatch(ifMatch) : undefined);
  }

  /** The catalog as a spreadsheet: source = draft | current | starter, format = xlsx | csv. */
  @Get('export')
  @RequirePermission('catalog:read')
  async exportFile(@Auth() a: AuthContext, @Query('source') source: string | undefined, @Query('format') format: string | undefined, @Res() res: Response) {
    const src = source === 'starter' || source === 'draft' ? source : 'current';
    const fmt = format === 'csv' ? 'csv' : 'xlsx';
    const file = await this.catalog.exportFile(a.tenantId, src, fmt);
    res.setHeader('Content-Type', fmt === 'csv' ? 'text/csv; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${src === 'starter' ? 'starter-catalog' : `test-catalog-${src}`}.${fmt}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(file);
  }

  /** Publishing changes how results are interpreted, so it needs re-auth. */
  @Post('publish')
  @OnlyIn('cloud')
  @RequirePermission('catalog:manage')
  @RequireReauth()
  publish(@Auth() a: AuthContext, @Body() dto: PublishDto) {
    return this.catalog.publish(a.tenantId, a.userId, dto.notes);
  }
}

// ----------------------------------------------------------------------------- patients

class IdentifierDto {
  @IsString() @Length(1, 40) type: string;
  @IsString() @Length(1, 80) value: string;
}

class ConsentDto {
  @IsString() @Length(1, 40) type: string;
  @IsString() @Length(1, 40) text_version: string;
  @IsBoolean() granted: boolean;
}

class PatientDto {
  /** Chosen by a workstation that registered the patient while the branch server was unreachable (SYN-041): a repeat is the same patient. */
  @IsOptional() @IsUUID() id?: string;
  @IsString() @Length(1, 100) given_name: string;
  @IsOptional() @IsString() @MaxLength(100) family_name?: string;
  @IsIn(['M', 'F', 'U']) sex: 'M' | 'F' | 'U';
  @IsOptional() @IsDateString() birth_date?: string;
  @IsOptional() @IsBoolean() birth_date_estimated?: boolean;
  @IsOptional() @IsString() @MaxLength(30) phone?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsObject() address?: Record<string, unknown>;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => IdentifierDto) identifiers?: IdentifierDto[];
  @IsOptional() @IsObject() guardian?: Record<string, unknown>;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => ConsentDto) consents?: ConsentDto[];
  /** Set after reviewing the duplicate warning: this is a different person. */
  @IsOptional() @IsBoolean() confirm_not_duplicate?: boolean;
}

class PatientUpdateDto {
  @IsOptional() @IsString() @Length(1, 100) given_name?: string;
  @IsOptional() @IsString() @MaxLength(100) family_name?: string;
  @IsOptional() @IsIn(['M', 'F', 'U']) sex?: 'M' | 'F' | 'U';
  @IsOptional() @IsDateString() birth_date?: string;
  @IsOptional() @IsBoolean() birth_date_estimated?: boolean;
  @IsOptional() @IsString() @MaxLength(30) phone?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsObject() address?: Record<string, unknown>;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => IdentifierDto) identifiers?: IdentifierDto[];
  @IsOptional() @IsObject() guardian?: Record<string, unknown>;
  @IsOptional() @IsString() @Length(3, 500) reason?: string;
}

@Controller('patients')
export class PatientsController {
  constructor(private readonly patients: PatientsService) {}

  @Get()
  @RequirePermission('patient:read')
  search(@Auth() a: AuthContext, @Query('q') q = '') {
    return this.patients.search(a.tenantId, q).then((items) => ({ items }));
  }

  @Get(':id')
  @RequirePermission('patient:read')
  get(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.patients.get(a.tenantId, id);
  }

  @Post()
  @OnlyIn('node')
  @RequirePermission('patient:create')
  register(@Auth() a: AuthContext, @Body() dto: PatientDto) {
    const { confirm_not_duplicate, id, ...input } = dto;
    return this.patients.register(a.tenantId, a.userId, input, confirm_not_duplicate === true, id);
  }

  @Patch(':id')
  @OnlyIn('node')
  @RequirePermission('patient:update')
  update(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Headers('if-match') ifMatch: string | undefined, @Body() dto: PatientUpdateDto) {
    const { reason, ...changes } = dto;
    return this.patients.update(a.tenantId, a.userId, id, requireIfMatch(ifMatch), changes, reason);
  }
}

// ----------------------------------------------------------------------------- orders

class ClinicalDto {
  @IsOptional() @IsBoolean() pregnant?: boolean;
  @IsOptional() @IsNumber() fasting_hours?: number;
  @IsOptional() @IsString() @MaxLength(500) medications?: string;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
}

class ApproverDto {
  @IsString() @Length(1, 100) username: string;
  @IsString() @Length(1, 200) password: string;
}

class DiscountDto {
  @IsOptional() @IsNumber() percent?: number;
  @IsOptional() @IsInt() amount_minor?: number;
  @IsString() @Length(3, 300) reason: string;
  @IsOptional() @ValidateNested() @Type(() => ApproverDto) approver?: ApproverDto;
}

class OrderDto {
  @IsUUID() patient_id: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @IsString({ each: true }) items: string[];
  @IsIn(['routine', 'urgent', 'stat']) priority: 'routine' | 'urgent' | 'stat';
  @IsOptional() @IsString() @MaxLength(120) referring_doctor?: string;
  @IsOptional() @ValidateNested() @Type(() => ClinicalDto) clinical?: ClinicalDto;
  @IsOptional() @ValidateNested() @Type(() => DiscountDto) discount?: DiscountDto;
}

class AddTestsDto {
  @IsArray() @ArrayMinSize(1) @IsString({ each: true }) items: string[];
}

class ReasonDto {
  @IsString() @Length(3, 500) reason: string;
}

@Controller('orders')
export class OrdersController {
  constructor(
    private readonly orders: OrdersService,
    private readonly reports: ReportsService,
    private readonly db: DbService,
  ) {}

  @Post()
  @OnlyIn('node')
  @RequirePermission('order:create')
  create(@Auth() a: AuthContext, @Body() dto: OrderDto) {
    return this.orders.create(a.tenantId, a.userId, dto, { canApproveDiscount: (branchId) => a.allows('billing:approve_discount', branchId) });
  }

  @Get()
  @RequirePermission('order:read')
  async list(@Auth() a: AuthContext, @Query('patient_id') patientId?: string, @Query('status') status?: string) {
    const rows = await this.orders.list(a.tenantId, { patientId, status });
    const scope = a.scopeOf('order:read');
    return { items: scope === 'all' ? rows : rows.filter((r) => scope.has(r.branch_id ?? '')) };
  }

  @Get(':id')
  @RequirePermission('order:read')
  async get(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    const o = await this.orders.get(a.tenantId, id);
    assertBranch(a, 'order:read', o.branch_id);
    return o;
  }

  @Post(':id/tests')
  @OnlyIn('node')
  @RequirePermission('order:update')
  addTests(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AddTestsDto) {
    return this.orders.addTests(a.tenantId, a.userId, id, dto.items);
  }

  @Post(':id/items/:itemId/cancel')
  @OnlyIn('node')
  @RequirePermission('order:cancel')
  cancelItem(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Param('itemId', ParseUUIDPipe) itemId: string, @Body() dto: ReasonDto) {
    return this.orders.cancelItem(a.tenantId, a.userId, id, itemId, dto.reason);
  }

  @Post(':id/report')
  @OnlyIn('node')
  @RequirePermission('report:issue')
  issueReport(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: { change_note?: string }) {
    return this.reports.issue(a.tenantId, a.userId, id, typeof dto?.change_note === 'string' ? dto.change_note : undefined);
  }

  @Get(':id/report')
  @RequirePermission('report:read')
  async report(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    const o = await this.orders.get(a.tenantId, id);
    assertBranch(a, 'report:read', o.branch_id);
    return this.reports.forOrder(a.tenantId, id);
  }
}

// ----------------------------------------------------------------------------- specimens

class ScanDto {
  @IsString() @Length(4, 40) accession: string;
}

class CollectDto extends ScanDto {
  /** When the tube was really drawn, if that was earlier (recorded on a workstation in Degraded mode, SYN-041). */
  @IsOptional() @IsISO8601() collected_at?: string;
}

class RejectSpecimenDto {
  @IsIn([...REJECTION_REASONS]) reason: RejectionReason;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
  @IsOptional() @IsBoolean() recollect?: boolean;
}

@Controller('specimens')
export class SpecimensController {
  constructor(private readonly specimens: SpecimensService) {}

  /** Tubes waiting to be drawn: workstations keep a copy so collection works in Degraded mode (SYN-041). */
  @Get('to-collect')
  @OnlyIn('node')
  @RequirePermission('specimen:collect')
  toCollect(@Auth() a: AuthContext) {
    return this.specimens.toCollect(a.tenantId);
  }

  @Get('by-accession/:accession')
  @RequirePermission('specimen:read')
  byAccession(@Auth() a: AuthContext, @Param('accession') accession: string) {
    return this.specimens.byAccession(a.tenantId, accession);
  }

  @Post(':id/collect')
  @OnlyIn('node')
  @RequirePermission('specimen:collect')
  @HttpCode(200)
  collect(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CollectDto) {
    return this.specimens.collect(a.tenantId, a.userId, id, dto.accession, dto.collected_at);
  }

  @Post('receive')
  @OnlyIn('node')
  @RequirePermission('specimen:receive')
  @HttpCode(200)
  receive(@Auth() a: AuthContext, @Body() dto: ScanDto) {
    return this.specimens.receive(a.tenantId, a.userId, dto.accession);
  }

  @Post(':id/reject')
  @OnlyIn('node')
  @RequirePermission('specimen:reject')
  @HttpCode(200)
  reject(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RejectSpecimenDto) {
    return this.specimens.reject(a.tenantId, a.userId, id, dto.reason, dto.note, dto.recollect === true);
  }
}

// ----------------------------------------------------------------------------- results

class EnterDto {
  @IsObject() values: Record<string, string | number | null>;
  @IsOptional() @IsObject() comments?: Record<string, string>;
}

class AmendDto {
  @IsObject() values: Record<string, string | number | null>;
  @IsString() @Length(3, 500) reason: string;
}

class AuthorizeDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @IsUUID('all', { each: true }) order_item_ids: string[];
}

class CriticalAckDto {
  @IsString() @Length(2, 120) notified_person: string;
  @IsBoolean() read_back: boolean;
}

@Controller()
export class ResultsController {
  constructor(private readonly results: ResultsService) {}

  @Get('worklist')
  @RequirePermission('result:read')
  worklist(@Auth() a: AuthContext, @Query('department') department?: string, @Query('status') status?: string) {
    return this.results.worklist(a.tenantId, { department, status }).then((items) => ({ items }));
  }

  @Get('results/queue')
  @RequirePermission('result:authorize')
  queue(@Auth() a: AuthContext) {
    return this.results.authorizationQueue(a.tenantId).then((items) => ({ items }));
  }

  @Post('order-items/:id/results')
  @OnlyIn('node')
  @RequirePermission('result:enter')
  @HttpCode(200)
  enter(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: EnterDto) {
    return this.results.enter(a.tenantId, a.userId, id, dto.values, dto.comments);
  }

  @Post('order-items/:id/verify')
  @OnlyIn('node')
  @RequirePermission('result:verify')
  @HttpCode(200)
  verify(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.results.verify(a.tenantId, a.userId, id);
  }

  @Post('order-items/:id/reject')
  @OnlyIn('node')
  @RequirePermission('result:verify')
  @HttpCode(200)
  reject(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.results.reject(a.tenantId, a.userId, id, dto.reason);
  }

  @Post('order-items/:id/amend')
  @OnlyIn('node')
  @RequirePermission('result:amend')
  @RequireReauth()
  @HttpCode(200)
  amend(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AmendDto) {
    return this.results.amend(a.tenantId, a.userId, id, dto.values, dto.reason);
  }

  /** Electronic signature: needs a password entered within the last 5 minutes (AUT-004, IAM-007). */
  @Post('results/authorize')
  @OnlyIn('node')
  @RequirePermission('result:authorize')
  @RequireReauth()
  @HttpCode(200)
  authorize(@Auth() a: AuthContext, @Body() dto: AuthorizeDto) {
    return this.results.authorize(a.tenantId, a.userId, dto.order_item_ids);
  }

  @Get('results/:id/history')
  @RequirePermission('result:read')
  history(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.results.history(a.tenantId, id).then((items) => ({ items }));
  }

  @Get('criticals')
  @RequirePermission('result:read')
  criticals(@Auth() a: AuthContext, @Query('status') status?: string) {
    return this.results.criticals(a.tenantId, status === 'acknowledged' ? 'acknowledged' : 'open').then((items) => ({ items }));
  }

  @Post('criticals/:id/acknowledge')
  @OnlyIn('node')
  @RequirePermission('result:critical_ack')
  @HttpCode(200)
  acknowledge(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CriticalAckDto) {
    return this.results.acknowledgeCritical(a.tenantId, a.userId, id, dto.notified_person, dto.read_back);
  }
}

// ----------------------------------------------------------------------------- reports

@Controller('reports')
export class ReportsController {
  constructor(
    private readonly reports: ReportsService,
    private readonly db: DbService,
  ) {}

  @Get('versions/:id/pdf')
  @RequirePermission('report:read')
  async pdf(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Query('variant') variant: string | undefined, @Res() res: Response) {
    const branch = await this.db.tx(a.tenantId, async (tx) => {
      const { rows } = await tx.query('select r.branch_id from report_version v join report r on r.id = v.report_id where v.id = $1', [id]);
      return rows[0]?.branch_id as string | undefined;
    });
    if (!branch) throw new NotFoundException();
    if (!a.allows('report:read', branch)) throw new ForbiddenException({ code: 'permission_denied', message: 'Missing permission report:read for this branch' });
    const { pdf, n, status } = await this.reports.pdfOf(a.tenantId, id, variant === 'plain' ? 'plain' : 'letterhead');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="report-v${n}-${status}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(pdf);
  }

  /** Behind the QR code on every report (RPT-005). Public, and shows no patient data. */
  @Public()
  @Get('verify/:id')
  verify(@Param('id', ParseUUIDPipe) id: string, @Query('h') h?: string) {
    return this.reports.verify(id, h);
  }
}
