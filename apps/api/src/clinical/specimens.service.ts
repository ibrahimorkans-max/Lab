import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { DbService, Tx } from '../db/db.service';
import { ChangeLogService } from '../sync/change-log.service';
import { emitOwned } from '../sync/owned';
import { SPECIMEN } from './aggregates';
import { OrdersService } from './orders.service';
import { PatientsService } from './patients.service';
import { SpecimenStatus, specimenTransitionError } from './states';

export const REJECTION_REASONS = ['hemolyzed', 'clotted', 'insufficient', 'unlabeled', 'mislabeled', 'wrong_container', 'leaked', 'other'] as const;
export type RejectionReason = (typeof REJECTION_REASONS)[number];

const COLUMNS = `s.id, s.order_id, s.accession_no, s.specimen_type, s.container, s.status, s.location, s.collected_at, s.collected_by,
  s.received_at, s.received_by, s.rejected_reason, s.parent_specimen_id, s.version, o.order_no, o.priority, o.patient_snapshot`;

@Injectable()
export class SpecimensService {
  constructor(
    private readonly db: DbService,
    private readonly changes: ChangeLogService,
    private readonly audit: AuditService,
    private readonly orders: OrdersService,
    private readonly patients: PatientsService,
  ) {}

  toCollect(tenantId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select ${COLUMNS},
                (select json_agg(json_build_object('id', i.id, 'test_code', i.test_code, 'test_name', i.test_name, 'cancelled', i.cancelled))
                   from specimen_item si join order_item i on i.id = si.order_item_id where si.specimen_id = s.id) as tests
           from specimen s join lab_order o on o.id = s.order_id
          where s.status = 'to_collect' and o.status = 'active' and s.created_at > now() - interval '7 days'
          order by s.created_at desc limit 500`,
      );
      return { items: rows };
    });
  }

  byAccession(tenantId: string, accession: string) {
    return this.db.tx(tenantId, async (tx) => {
      const s = await this.find(tx, 'accession_no', accession.trim().toUpperCase());
      if (!s) throw new NotFoundException({ code: 'specimen_not_found', message: `No specimen with barcode ${accession}` });
      return s;
    });
  }

  /** SPC-004: the collector scans the tube; the scan must match the specimen being collected. */
  collect(tenantId: string, userId: string, id: string, scannedAccession: string, collectedAt?: string) {
    let at = new Date();
    if (collectedAt) {
      at = new Date(collectedAt);
      // A workstation's queued collection keeps its time, within the 72 hours a node may work offline.
      if (Number.isNaN(at.getTime()) || at.getTime() > Date.now() + 5 * 60_000 || at.getTime() < Date.now() - 72 * 3600_000) {
        throw new BadRequestException({ code: 'invalid_time', message: 'The collection time must be within the last 72 hours' });
      }
    }
    return this.db.tx(tenantId, (tx) => this.collectTx(tx, tenantId, userId, id, scannedAccession, at));
  }

  /** Inside a caller's transaction; a home collection keeps the time it happened at the patient's home. */
  async collectTx(tx: Tx, tenantId: string, userId: string, id: string, scannedAccession: string, at: Date = new Date()) {
    const s = await this.find(tx, 'id', id, true);
    if (!s) throw new NotFoundException();
    // The same scan sent twice (a replayed Degraded-mode collection) is not an error.
    if (s.status === 'collected' && s.accession_no === scannedAccession.trim().toUpperCase() && (s as { collected_by?: string }).collected_by === userId) {
      return this.find(tx, 'id', id);
    }
    return this.apply(tx, tenantId, userId, s, 'collected', 'collect', async () => {
      if (s.accession_no !== scannedAccession.trim().toUpperCase()) {
        throw new ConflictException({ code: 'barcode_mismatch', message: `Scanned ${scannedAccession}, but this is ${s.accession_no}` });
      }
      await tx.query(`update specimen set collected_at = $3, collected_by = $2, location = 'collection' where id = $1`, [id, userId, at.toISOString()]);
    });
  }

  /**
   * SPC-005: reception scans a tube. It must belong to an open order and have
   * been collected. Returns the specimen with the tests it carries.
   */
  receive(tenantId: string, userId: string, accession: string) {
    return this.db.tx(tenantId, async (tx) => {
      const s = await this.find(tx, 'accession_no', accession.trim().toUpperCase(), true);
      if (!s) throw new NotFoundException({ code: 'specimen_not_found', message: `No specimen with barcode ${accession}` });
      const order = await tx.query('select status from lab_order where id = $1', [s.order_id]);
      if (order.rows[0].status !== 'active') throw new ConflictException({ code: 'order_cancelled', message: 'This specimen belongs to a cancelled order' });
      if (s.status === 'to_collect') throw new ConflictException({ code: 'not_collected', message: 'This specimen has not been marked as collected' });
      return this.apply(tx, tenantId, userId, s, 'received', 'receive', async () => {
        await tx.query(`update specimen set received_at = now(), received_by = $2, location = 'reception' where id = $1`, [s.id, userId]);
      });
    });
  }

  /** SPC-006: coded reason; optionally creates a new specimen for the same tests (ORD-007). */
  reject(tenantId: string, userId: string, id: string, reason: RejectionReason, note: string | undefined, recollect: boolean) {
    if (!REJECTION_REASONS.includes(reason)) throw new BadRequestException({ code: 'invalid_reason', message: `Reason must be one of ${REJECTION_REASONS.join(', ')}` });
    return this.db.tx(tenantId, async (tx) => {
      const s = await this.find(tx, 'id', id, true);
      if (!s) throw new NotFoundException();
      const updated = await this.apply(tx, tenantId, userId, s, 'rejected', 'reject', async () => {
        await tx.query('update specimen set rejected_reason = $2, rejected_at = now() where id = $1', [id, note ? `${reason}: ${note}` : reason]);
      });
      let replacement: string | null = null;
      if (recollect) {
        const items = await tx.query(
          `select si.order_item_id from specimen_item si join order_item i on i.id = si.order_item_id where si.specimen_id = $1 and not i.cancelled`,
          [id],
        );
        const order = await tx.query('select branch_id from lab_order where id = $1', [s.order_id]);
        const branchCode = await this.patients.branchCode(tx, order.rows[0].branch_id);
        replacement = await this.orders.insertSpecimen(tx, tenantId, order.rows[0].branch_id, branchCode, s.order_id, s.specimen_type, s.container,
          items.rows.map((r) => r.order_item_id), new Date(), id);
      }
      return { ...updated, replacement: replacement ? await this.find(tx, 'id', replacement) : null };
    });
  }

  /** Moves a received specimen into processing; called when its first result is entered. */
  async startProcessing(tx: Tx, tenantId: string, userId: string | null, specimenId: string) {
    const s = await this.find(tx, 'id', specimenId, true);
    if (s?.status === 'received') await this.apply(tx, tenantId, userId, s, 'in_process', 'process', async () => {
      await tx.query(`update specimen set location = 'department' where id = $1`, [specimenId]);
    });
  }

  private transition(tenantId: string, userId: string, id: string, to: SpecimenStatus, action: string, change: (tx: Tx, s: SpecimenRow) => Promise<void>) {
    return this.db.tx(tenantId, async (tx) => {
      const s = await this.find(tx, 'id', id, true);
      if (!s) throw new NotFoundException();
      return this.apply(tx, tenantId, userId, s, to, action, () => change(tx, s));
    });
  }

  private async apply(tx: Tx, tenantId: string, userId: string | null, s: SpecimenRow, to: SpecimenStatus, action: string, change: () => Promise<void>) {
    const err = specimenTransitionError(s.status, to);
    if (err || s.status === to) throw new ConflictException({ code: 'invalid_transition', message: err ?? `The specimen is already ${to}` });
    await change();
    await tx.query('update specimen set status = $2, version = version + 1, updated_at = now() where id = $1', [s.id, to]);
    await emitOwned(tx, this.changes, SPECIMEN, s.id, 'specimen.updated', { baseVersion: s.version, transition: { action } });
    await this.audit.record(tx, {
      tenantId, userId, action: `specimen.${action}`, recordType: 'specimen', recordId: s.id, before: { status: s.status }, after: { status: to },
    });
    return this.find(tx, 'id', s.id);
  }

  private async find(tx: Tx, by: 'id' | 'accession_no', value: string, lock = false): Promise<SpecimenRow | undefined> {
    const { rows } = await tx.query(
      `select ${COLUMNS},
              (select json_agg(json_build_object('id', i.id, 'test_code', i.test_code, 'test_name', i.test_name, 'cancelled', i.cancelled))
                 from specimen_item si join order_item i on i.id = si.order_item_id where si.specimen_id = s.id) as tests
         from specimen s join lab_order o on o.id = s.order_id where s.${by} = $1 ${lock ? 'for update of s' : ''}`,
      [value],
    );
    return rows[0];
  }
}

interface SpecimenRow {
  id: string;
  order_id: string;
  accession_no: string;
  specimen_type: string;
  container: string;
  status: SpecimenStatus;
  version: number;
}
