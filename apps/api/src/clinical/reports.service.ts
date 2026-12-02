import { createHash } from 'node:crypto';
import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import QRCode from 'qrcode';
import { AuditService } from '../audit/audit.service';
import { canonicalJson } from '../audit/canonical-json';
import { APP_CONFIG, AppConfig } from '../config/config';
import { newId } from '../common/ids';
import { DbService, Tx } from '../db/db.service';
import { ChangeLogService } from '../sync/change-log.service';
import { emitOwned } from '../sync/owned';
import { SyncWorkerService } from '../sync/sync-worker.service';
import { REPORT } from './aggregates';
import { OrdersService, OrderView } from './orders.service';
import { PdfRenderer } from './pdf-renderer';
import { fixed, renderReportHtml, ReportModel, ReportTest, TEMPLATE_VERSION } from './report-template';
import { LetterheadDesign, letterheadPages, LetterheadVars } from './letterhead';
import { CatalogService } from './catalog.service';
import { NotificationsService } from '../notifications/notifications.service';

@Injectable()
export class ReportsService {
  constructor(
    private readonly db: DbService,
    private readonly changes: ChangeLogService,
    private readonly audit: AuditService,
    private readonly orders: OrdersService,
    private readonly pdf: PdfRenderer,
    private readonly catalog: CatalogService,
    private readonly sync: SyncWorkerService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * Issues the next report version for an order (works offline).
   *  - final: every active test is authorized (RPT-003);
   *  - preliminary: only some are; the rest print as "Pending";
   *  - corrected: a final report existed and authorized values changed (RPT-006).
   * Values that are not authorized never appear. If nothing changed since the last
   * version, that version is returned as it is (RPT-004).
   */
  issue(tenantId: string, userId: string, orderId: string, changeNote?: string) {
    return this.db.tx(tenantId, async (tx) => {
      await this.orders.lockOrder(tx, orderId);
      const view = await this.orders.view(tx, orderId);
      const active = view.items.filter((i) => !i.cancelled);
      const authorized = active.flatMap((i) => i.results.filter((r) => r.status === 'authorized'));
      if (!authorized.length) throw new ConflictException({ code: 'nothing_to_report', message: 'No results are authorized yet' });
      const allDone = active.every((i) => i.status === 'authorized' || i.status === 'reported');

      const content = await this.contentOf(tx, view);
      const contentSha = sha256(canonicalJson(content));
      const existing = (await tx.query('select id, status, current_n, version from report where order_id = $1 for update', [orderId])).rows[0];
      const last = existing
        ? (await tx.query('select id, status, content_sha256 from report_version where report_id = $1 and n = $2', [existing.id, existing.current_n])).rows[0]
        : null;
      if (last && last.content_sha256 === contentSha) return this.versionInfo(tx, last.id, false);

      const everFinal = existing
        ? (await tx.query(`select 1 from report_version where report_id = $1 and status in ('final', 'corrected') limit 1`, [existing.id])).rowCount! > 0
        : false;
      if (everFinal && !allDone) {
        throw new ConflictException({ code: 'awaiting_reauthorization', message: 'A final report exists; authorize the amended results before issuing a corrected report' });
      }
      const status: ReportModel['status'] = everFinal ? 'corrected' : allDone ? 'final' : 'preliminary';
      const note = status === 'corrected' ? changeNote?.trim() || this.autoChangeNote(view) : null;

      const reportId = existing?.id ?? newId();
      const n = (existing?.current_n ?? 0) + 1;
      const versionId = newId();
      const issuedAt = new Date().toISOString();
      const verifyUrl = `${this.publicBase()}/api/v1/reports/verify/${versionId}?h=${contentSha.slice(0, 16)}`;
      const model = await this.model(tx, view, content, status, n, issuedAt, note, verifyUrl);
      const label = `${view.order_no} · ${view.patient_snapshot.mrn} · v${n}`;
      // RPT-008: the branch's letterhead, else the lab's; with pre-printed paper, a second copy without it.
      const lh = await this.letterheadFor(tx, view.branch_id);
      let pdf: Buffer;
      let pdfPlain: Buffer | null = null;
      if (lh) {
        const vars = await this.letterheadVars(tx, view.branch_id);
        const page = letterheadPages(lh.design, vars, label);
        pdf = await this.pdf.render(renderReportHtml(model, page.layout), label, page);
        if (lh.preprinted_paper) {
          const plain = letterheadPages(lh.design, vars, label, true);
          pdfPlain = await this.pdf.render(renderReportHtml(model, plain.layout), label, plain);
        }
      } else {
        pdf = await this.pdf.render(renderReportHtml(model), label);
      }
      const templateVersion = lh ? `${TEMPLATE_VERSION}+letterhead:${lh.id}:v${lh.version}` : TEMPLATE_VERSION;

      if (existing) {
        await tx.query('update report set status = $2, current_n = $3, version = version + 1, updated_at = now() where id = $1', [reportId, status, n]);
      } else {
        await tx.query(
          `insert into report (id, tenant_id, branch_id, order_id, status, current_n, version, origin_node_id, created_at, updated_at)
           values ($1, $2, $3, $4, $5, 1, 1, $6, now(), now())`,
          [reportId, tenantId, view.branch_id, orderId, status, this.changes.nodeId],
        );
      }
      await tx.query(
        `insert into report_version (id, tenant_id, report_id, n, status, template_version, pdf_sha256, content_sha256, pdf_size, pdf, result_refs,
           change_note, issued_by, issued_at, issued_offline, pdf_plain)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [versionId, tenantId, reportId, n, status, templateVersion, sha256(pdf), contentSha, pdf.length, pdf, JSON.stringify(content.results),
          note, userId, issuedAt, this.config.deploymentMode === 'node' && !this.sync.online, pdfPlain],
      );
      await emitOwned(tx, this.changes, REPORT, reportId, existing ? 'report.updated' : 'report.created', {
        baseVersion: existing?.version ?? null,
        append: { report_version: [{ id: versionId }] },
        transition: { action: 'issue', status },
      });
      // NTF-002: asked for here, with the report; sent from the cloud once it is confirmed there.
      if (status !== 'preliminary') {
        await this.notifications.request(tx, {
          tenantId, branchId: view.branch_id, event: 'report_ready', patientId: view.patient_id, orderId, reportId,
          payload: { report_version_id: versionId, status, order_no: view.order_no },
        });
      }
      await this.audit.record(tx, {
        tenantId, userId, branchId: view.branch_id, action: 'report.issue', recordType: 'report', recordId: reportId,
        after: { n, status, content_sha256: contentSha }, reason: note,
      });
      return this.versionInfo(tx, versionId, true);
    });
  }

  forOrder(tenantId: string, orderId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const r = (await tx.query('select id, order_id, status, current_n, version from report where order_id = $1', [orderId])).rows[0];
      if (!r) throw new NotFoundException({ code: 'no_report', message: 'No report has been issued for this order' });
      const versions = await tx.query(
        `select id, n, status, template_version, pdf_sha256, content_sha256, pdf_size, change_note, issued_by, issued_at, issued_offline,
                (pdf_plain is not null) as has_plain_copy
           from report_version where report_id = $1 order by n desc`,
        [r.id],
      );
      return { ...r, versions: versions.rows };
    });
  }

  /** The stored PDF bytes of a version; reprints never re-render (RPT-004). */
  /** `plain`: the copy for pre-printed letterhead paper, when the lab keeps one. */
  pdfOf(tenantId: string, versionId: string, variant: 'letterhead' | 'plain' = 'letterhead') {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query('select pdf, pdf_plain, n, status from report_version where id = $1', [versionId]);
      if (!rows[0]) throw new NotFoundException();
      if (variant === 'plain' && !rows[0].pdf_plain) throw new NotFoundException({ code: 'no_plain_copy', message: 'This report has no copy for pre-printed paper' });
      return { pdf: (variant === 'plain' ? rows[0].pdf_plain : rows[0].pdf) as Buffer, n: rows[0].n as number, status: rows[0].status as string };
    });
  }

  /** Public authenticity check behind the report's QR code (RPT-005). No patient data. */
  async verify(versionId: string, hashPrefix: string | undefined) {
    const { rows } = await this.db.pool.query('select * from app_verify_report($1)', [versionId]);
    const r = rows[0];
    if (!r) return { valid: false, reason: 'Unknown report' };
    const matches = !hashPrefix || r.content_sha256.startsWith(hashPrefix);
    return {
      valid: matches,
      lab: r.lab_name,
      status: r.status,
      issued_at: r.issued_at,
      superseded: r.superseded,
      ...(matches ? {} : { reason: 'The code does not match this report' }),
      ...(r.superseded ? { notice: 'A newer version of this report exists' } : {}),
    };
  }

  // ---------------------------------------------------------------------------

  private publicBase(): string {
    return (this.config.nodeIdentity?.cloud_url ?? process.env.PUBLIC_URL ?? `http://localhost:${this.config.port}`).replace(/\/$/, '');
  }

  /** What the report says, as data. Its hash decides whether a new version is needed. */
  private async contentOf(tx: Tx, view: OrderView) {
    const results = view.items
      .filter((i) => !i.cancelled)
      .flatMap((i) =>
        i.results
          .filter((r) => r.status === 'authorized')
          .map((r) => ({
            item: i.test_code, code: r.parameter_code, value_numeric: r.value_numeric, value_text: r.value_text, unit: r.unit, flag: r.flag,
            interval: r.interval, amended: r.amended, authorized_by: r.authorized_by, result_id: r.id, n: r.current_n,
          })),
      );
    const pending = view.items.filter((i) => !i.cancelled && i.status !== 'authorized' && i.status !== 'reported').map((i) => i.test_code);
    return { order_no: view.order_no, patient: view.patient_snapshot, results, pending };
  }

  /** The active letterhead for a branch: its own, or the lab's general one. */
  async letterheadFor(tx: Tx, branchId: string): Promise<{ id: string; version: number; design: LetterheadDesign; preprinted_paper: boolean } | null> {
    const { rows } = await tx.query(
      `select id, version, design, preprinted_paper from letterhead where active and (branch_id = $1 or branch_id is null) order by (branch_id is null) limit 1`, [branchId],
    );
    return rows[0] ?? null;
  }

  async letterheadVars(tx: Tx, branchId: string): Promise<LetterheadVars> {
    const b = (await tx.query(
      `select t.name as lab, b.name as branch, b.phone, b.address, (select email from app_user where tenant_id = t.id and email is not null order by created_at limit 1) as email
         from branch b join tenant t on t.id = b.tenant_id where b.id = $1`, [branchId],
    )).rows[0] ?? {};
    const addr = b.address && typeof b.address === 'object' ? [b.address.line1, b.address.city].filter(Boolean).join(', ') : (b.address ?? '');
    return { lab_name: b.lab ?? '', branch_name: b.branch ?? '', address: addr, phone: b.phone ?? '', email: b.email ?? '' };
  }

  private async model(
    tx: Tx, view: OrderView, content: Awaited<ReturnType<ReportsService['contentOf']>>,
    status: ReportModel['status'], n: number, issuedAt: string, note: string | null, verifyUrl: string,
  ): Promise<ReportModel> {
    const lab = (await tx.query(
      `select t.name as tenant, b.name as branch, b.phone, b.address from branch b join tenant t on t.id = b.tenant_id where b.id = $1`,
      [view.branch_id],
    )).rows[0];
    const signerIds = [...new Set(content.results.map((r) => r.authorized_by).filter(Boolean))];
    const signers = signerIds.length
      ? (await tx.query(
          `select u.display_name as name, u.qualification, max(r.authorized_at) as signed_at
             from result r join app_user u on u.id = r.authorized_by where r.order_id = $1 and r.authorized_by = any($2)
            group by u.display_name, u.qualification`,
          [view.id, signerIds],
        )).rows.map((s) => ({ ...s, signed_at: new Date(s.signed_at).toISOString() }))
      : [];
    const snap = view.patient_snapshot;
    const catalog = await this.catalog.byId(tx, view.catalog_version_id);
    const decimals = new Map(catalog.doc.tests.flatMap((t) => t.parameters.map((p) => [p.code, p.decimals] as const)));
    const tests: ReportTest[] = view.items
      .filter((i) => !i.cancelled)
      .map((i) => {
        const shown = i.results.filter((r) => r.status === 'authorized');
        return {
          name: i.test_name,
          department: i.department,
          pending: !shown.length,
          rows: shown.map((r) => {
            const d = decimals.get(r.parameter_code);
            return {
              name: r.parameter_name,
              value: r.value_numeric !== null && r.value_numeric !== undefined ? fixed(Number(r.value_numeric), d) : (r.value_text ?? ''),
              unit: r.unit, flag: r.flag, critical: r.critical, amended: r.amended, interval: r.interval, note: r.note, comment: r.comment,
              decimals: d,
            };
          }),
        };
      });
    const collected = view.specimens.map((s) => s.collected_at).filter(Boolean).sort()[0] ?? null;
    const received = view.specimens.map((s) => s.received_at).filter(Boolean).sort()[0] ?? null;
    return {
      status,
      version_n: n,
      issued_at: issuedAt,
      change_note: note,
      lab: { name: lab.tenant, branch: lab.branch, phone: lab.phone, address: Object.values(lab.address ?? {}).join(', ') || null },
      patient: {
        name: [snap.given_name, snap.family_name].filter(Boolean).join(' '),
        mrn: snap.mrn,
        sex: snap.sex === 'M' ? 'Male' : snap.sex === 'F' ? 'Female' : 'Unknown',
        age: formatAge(view.patient_age_days, snap.birth_date_estimated),
        birth_date: snap.birth_date,
      },
      order: {
        order_no: view.order_no, referring_doctor: view.referring_doctor, priority: view.priority,
        collected_at: collected ? new Date(collected).toISOString() : null, received_at: received ? new Date(received).toISOString() : null,
      },
      tests,
      signers,
      verify_url: verifyUrl,
      qr_svg: await QRCode.toString(verifyUrl, { type: 'svg', margin: 0, errorCorrectionLevel: 'M' }),
    };
  }

  private autoChangeNote(view: OrderView): string {
    const amended = view.items.flatMap((i) => i.results.filter((r) => r.amended && r.status === 'authorized'));
    return amended.length ? `Amended results: ${amended.map((r) => r.parameter_name).join(', ')}` : 'Results changed since the previous report';
  }

  private async versionInfo(tx: Tx, versionId: string, created: boolean) {
    const { rows } = await tx.query(
      `select rv.id, rv.report_id, rv.n, rv.status, rv.template_version, rv.pdf_sha256, rv.content_sha256, rv.pdf_size, rv.change_note,
              rv.issued_at, rv.issued_offline from report_version rv where rv.id = $1`,
      [versionId],
    );
    return { ...rows[0], created };
  }
}

const sha256 = (d: string | Buffer) => createHash('sha256').update(d).digest('hex');

function formatAge(days: number | null, estimated: boolean): string {
  if (days === null || days === undefined) return 'Unknown';
  const prefix = estimated ? '~' : '';
  if (days < 31) return `${prefix}${days} days`;
  if (days < 730) return `${prefix}${Math.floor(days / 30.44)} months`;
  return `${prefix}${Math.floor(days / 365.25)} years`;
}
