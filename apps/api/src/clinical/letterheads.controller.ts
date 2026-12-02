import { BadRequestException, Body, ConflictException, Controller, Get, Headers, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Put, Res } from '@nestjs/common';
import { IsBoolean, IsObject, IsOptional, IsString, IsUUID, Length } from 'class-validator';
import { Response } from 'express';
import QRCode from 'qrcode';
import { AuditService } from '../audit/audit.service';
import { Auth, AuthContext, OnlyIn, RequirePermission } from '../auth/auth.decorators';
import { requireIfMatch } from '../common/if-match';
import { newId } from '../common/ids';
import { DbService, Tx } from '../db/db.service';
import { ReferenceService } from '../sync/reference';
import { LetterheadDesign, letterheadPages, validateDesign } from './letterhead';
import { PdfRenderer } from './pdf-renderer';
import { renderReportHtml, ReportModel } from './report-template';
import { ReportsService } from './reports.service';

class LetterheadDto {
  @IsString() @Length(2, 80) name: string;
  @IsOptional() @IsUUID() branch_id?: string | null;
  @IsObject() design: LetterheadDesign;
  @IsOptional() @IsBoolean() preprinted_paper?: boolean;
}

class PreviewDto {
  @IsObject() design: LetterheadDesign;
  @IsOptional() @IsUUID() branch_id?: string | null;
  @IsOptional() @IsBoolean() plain?: boolean;
}

const COLUMNS = 'id, branch_id, name, design, preprinted_paper, active, version, updated_at';

/**
 * RPT-008: the lab's letterheads. Designed in the cloud and copied to every
 * branch server, where reports are rendered; one active letterhead per branch,
 * plus one for the whole lab.
 */
@Controller('letterheads')
export class LetterheadsController {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly reference: ReferenceService,
    private readonly pdf: PdfRenderer,
    private readonly reports: ReportsService,
  ) {}

  @Get()
  @RequirePermission('tenant:read')
  list(@Auth() a: AuthContext) {
    return this.db.tx(a.tenantId, async (tx) => ({ items: (await tx.query(`select ${COLUMNS} from letterhead order by branch_id nulls first, name`)).rows }));
  }

  @Post()
  @OnlyIn('cloud')
  @RequirePermission('tenant:manage')
  create(@Auth() a: AuthContext, @Body() dto: LetterheadDto) {
    this.check(dto.design);
    return this.db.tx(a.tenantId, async (tx) => {
      const id = newId();
      await tx.query(
        `insert into letterhead (id, tenant_id, branch_id, name, design, preprinted_paper, active, version, updated_by, created_at, updated_at)
         values ($1,$2,$3,$4,$5,$6,false,1,$7,now(),now())`,
        [id, a.tenantId, dto.branch_id ?? null, dto.name.trim(), JSON.stringify(dto.design), dto.preprinted_paper ?? false, a.userId],
      );
      await this.reference.publish(tx, a.tenantId, 'letterhead', id);
      await this.audit.record(tx, { tenantId: a.tenantId, userId: a.userId, action: 'letterhead.create', recordType: 'letterhead', recordId: id, after: { name: dto.name } });
      return this.get(tx, id);
    });
  }

  @Put(':id')
  @OnlyIn('cloud')
  @RequirePermission('tenant:manage')
  save(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Headers('if-match') ifMatch: string | undefined, @Body() dto: LetterheadDto) {
    this.check(dto.design);
    const version = requireIfMatch(ifMatch);
    return this.db.tx(a.tenantId, async (tx) => {
      const cur = (await tx.query('select version, active from letterhead where id = $1 for update', [id])).rows[0];
      if (!cur) throw new NotFoundException();
      if (cur.version !== version) throw new ConflictException({ code: 'version_conflict', message: 'Someone else saved this letterhead; reload it' });
      if (cur.active) await this.deactivateOthers(tx, a.tenantId, dto.branch_id ?? null, id);
      await tx.query(
        `update letterhead set name = $2, branch_id = $3, design = $4, preprinted_paper = $5, version = version + 1, updated_by = $6, updated_at = now() where id = $1`,
        [id, dto.name.trim(), dto.branch_id ?? null, JSON.stringify(dto.design), dto.preprinted_paper ?? false, a.userId],
      );
      await this.reference.publish(tx, a.tenantId, 'letterhead', id);
      await this.audit.record(tx, { tenantId: a.tenantId, userId: a.userId, action: 'letterhead.save', recordType: 'letterhead', recordId: id, after: { name: dto.name, version: version + 1 } });
      return this.get(tx, id);
    });
  }

  /** New reports use it from now on; reports already issued keep the letterhead they were printed with (RPT-004). */
  @Post(':id/activate')
  @OnlyIn('cloud')
  @RequirePermission('tenant:manage')
  @HttpCode(200)
  activate(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.setActive(a, id, true);
  }

  @Post(':id/deactivate')
  @OnlyIn('cloud')
  @RequirePermission('tenant:manage')
  @HttpCode(200)
  deactivate(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.setActive(a, id, false);
  }

  /** A sample report with this design, before saving it. */
  @Post('preview')
  @HttpCode(200)
  @RequirePermission('tenant:read')
  async preview(@Auth() a: AuthContext, @Body() dto: PreviewDto, @Res() res: Response) {
    this.check(dto.design);
    const vars = await this.db.tx(a.tenantId, async (tx) => {
      const branch = dto.branch_id ?? (await tx.query('select id from branch order by created_at limit 1')).rows[0]?.id;
      return this.reports.letterheadVars(tx, branch);
    });
    const label = 'KHI-2611-000123 · KHI-000045 · v1 · SAMPLE';
    const page = letterheadPages(dto.design, vars, label, dto.plain === true);
    const html = renderReportHtml(await sampleReport(vars.lab_name, vars.branch_name), page.layout);
    const pdf = await this.pdf.render(html, label, page);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="letterhead-preview.pdf"');
    res.setHeader('Cache-Control', 'no-store');
    res.end(pdf);
  }

  private check(design: LetterheadDesign) {
    const errors = validateDesign(design);
    if (errors.length) throw new BadRequestException({ code: 'invalid_design', message: errors[0], errors });
  }

  private async get(tx: Tx, id: string) {
    const { rows } = await tx.query(`select ${COLUMNS} from letterhead where id = $1`, [id]);
    if (!rows[0]) throw new NotFoundException();
    return rows[0];
  }

  /** At most one active letterhead per branch, and one for the whole lab. Turned off first, so nodes apply them in order. */
  private async deactivateOthers(tx: Tx, tenantId: string, branchId: string | null, keep: string) {
    const { rows } = await tx.query(
      `update letterhead set active = false, version = version + 1, updated_at = now()
        where active and id <> $1 and branch_id is not distinct from $2 returning id`,
      [keep, branchId],
    );
    for (const r of rows) await this.reference.publish(tx, tenantId, 'letterhead', r.id);
  }

  private setActive(a: AuthContext, id: string, on: boolean) {
    return this.db.tx(a.tenantId, async (tx) => {
      const cur = (await tx.query('select branch_id from letterhead where id = $1 for update', [id])).rows[0];
      if (!cur) throw new NotFoundException();
      if (on) await this.deactivateOthers(tx, a.tenantId, cur.branch_id, id);
      await tx.query('update letterhead set active = $2, version = version + 1, updated_at = now() where id = $1', [id, on]);
      await this.reference.publish(tx, a.tenantId, 'letterhead', id);
      await this.audit.record(tx, { tenantId: a.tenantId, userId: a.userId, action: on ? 'letterhead.activate' : 'letterhead.deactivate', recordType: 'letterhead', recordId: id });
      return this.get(tx, id);
    });
  }
}

/** A made-up report to show how a letterhead looks; it says SAMPLE in its footer. */
async function sampleReport(lab: string, branch: string): Promise<ReportModel> {
  const row = (name: string, value: string, unit: string, low: number, high: number, flag: string | null = null) =>
    ({ name, value, unit, flag, critical: false, amended: false, interval: { low, high }, note: null, comment: null, decimals: 1 });
  return {
    status: 'final', version_n: 1, issued_at: new Date().toISOString(), change_note: null,
    lab: { name: lab, branch, address: null, phone: null },
    patient: { name: 'Sample Patient', mrn: 'KHI-000045', sex: 'Female', age: '34 y', birth_date: '1992-03-14' },
    order: { order_no: 'KHI-2611-000123', referring_doctor: 'Dr. Example', collected_at: new Date().toISOString(), received_at: new Date().toISOString(), priority: 'routine' },
    tests: [
      { name: 'Complete Blood Count', department: 'HEM', pending: false, rows: [
        row('Haemoglobin', '11.2', 'g/dL', 12, 15, 'L'), row('White cell count', '7.4', '10^9/L', 4, 11), row('Platelets', '265', '10^9/L', 150, 400),
        row('Haematocrit', '35.1', '%', 36, 46, 'L'), row('MCV', '82.0', 'fL', 80, 100),
      ] },
      { name: 'Glucose, fasting', department: 'CHEM', pending: false, rows: [row('Glucose', '92', 'mg/dL', 70, 99)] },
      { name: 'Lipid Profile', department: 'CHEM', pending: false, rows: [
        row('Cholesterol', '182', 'mg/dL', 0, 199), row('Triglycerides', '141', 'mg/dL', 0, 149), row('HDL cholesterol', '52', 'mg/dL', 40, 100),
      ] },
    ],
    signers: [{ name: 'Dr. Sample Pathologist', qualification: 'MBBS, FCPS (Chemical Pathology)', signed_at: new Date().toISOString() }],
    verify_url: 'https://example.invalid/verify/sample',
    qr_svg: await QRCode.toString('SAMPLE', { type: 'svg', margin: 0 }),
  };
}
