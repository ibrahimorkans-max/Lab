import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { APP_CONFIG, AppConfig } from '../config/config';
import { newId } from '../common/ids';
import { DbService, Tx } from '../db/db.service';
import { ChangeLogService } from '../sync/change-log.service';
import { emitOwned } from '../sync/owned';
import { PATIENT } from './aggregates';
import { findDuplicates } from './duplicates';
import { formatMrn, nextNumber } from './numbers';

export interface PatientInput {
  given_name: string;
  family_name?: string;
  sex: 'M' | 'F' | 'U';
  birth_date?: string;
  birth_date_estimated?: boolean;
  phone?: string;
  email?: string;
  address?: Record<string, unknown>;
  identifiers?: { type: string; value: string }[];
  guardian?: Record<string, unknown>;
  consents?: { type: string; text_version: string; granted: boolean }[];
}

const COLUMNS = `id, branch_id, mrn, given_name, family_name, sex, to_char(birth_date, 'YYYY-MM-DD') as birth_date, birth_date_estimated,
  phone, email, address, identifiers, consents, guardian, merged_into, version, created_at, updated_at`;

/** Fields whose change needs a reason, because reports show them (PAT-007). */
const DEMOGRAPHIC = ['given_name', 'family_name', 'sex', 'birth_date'] as const;

@Injectable()
export class PatientsService {
  constructor(
    private readonly db: DbService,
    private readonly changes: ChangeLogService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Finds patients by MRN, phone, identifier or name (typo-tolerant). Searches the
   * records this server holds; on a node that means patients synced so far.
   */
  search(tenantId: string, q: string, limit = 20) {
    const term = q.trim();
    if (term.length < 2) throw new BadRequestException({ code: 'query_too_short', message: 'Type at least 2 characters' });
    const digits = term.replace(/\D/g, '');
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select ${COLUMNS},
                greatest(similarity(lower(given_name || ' ' || coalesce(family_name, '')), lower($1)),
                         case when upper(mrn) = upper($1) or identifiers @> jsonb_build_array(jsonb_build_object('value', $1::text)) then 2
                              when $2 <> '' and length($2) >= 4 and phone like '%' || $2 || '%' then 1 else 0 end) as score
           from patient
          where merged_into is null
            and (upper(mrn) like upper($1) || '%'
                 or ($2 <> '' and length($2) >= 4 and phone like '%' || $2 || '%')
                 or identifiers @> jsonb_build_array(jsonb_build_object('value', $1::text))
                 or lower(given_name || ' ' || coalesce(family_name, '')) % lower($1)
                 or lower(given_name || ' ' || coalesce(family_name, '')) like '%' || lower($1) || '%')
          order by score desc, updated_at desc
          limit $3`,
        [term, digits, Math.min(limit, 50)],
      );
      return rows;
    });
  }

  get(tenantId: string, id: string) {
    return this.db.tx(tenantId, async (tx) => {
      const p = await this.read(tx, id);
      if (!p) throw new NotFoundException();
      const visits = await tx.query(
        `select o.id, o.order_no, o.priority, o.status, o.created_at, r.status as report_status,
                (select count(*)::int from order_item i where i.order_id = o.id and not i.cancelled) as tests
           from lab_order o left join report r on r.order_id = o.id where o.patient_id = $1 order by o.created_at desc limit 50`,
        [id],
      );
      const unsynced = await tx.query(`select count(*)::int as n from change_event where aggregate_id = $1 and sync_status = 'pending'`, [id]);
      return { ...p, orders: visits.rows, unsynced_changes: unsynced.rows[0].n };
    });
  }

  /**
   * Registers a patient (works offline). Likely duplicates stop the save with a
   * 409 listing them; the receptionist can confirm it is a different person.
   */
  register(tenantId: string, userId: string, input: PatientInput, confirmNotDuplicate: boolean, clientId?: string) {
    const branchId = this.nodeBranch();
    return this.db.tx(tenantId, async (tx) => {
      // A registration replayed from a workstation's Degraded-mode outbox is answered with the patient it already created.
      if (clientId) {
        const done = await this.read(tx, clientId);
        if (done) {
          if (done.branch_id !== branchId) throw new ConflictException({ code: 'id_in_use', message: 'That id belongs to another record' });
          return { ...done, replayed: true };
        }
      }
      if (!confirmNotDuplicate) {
        const candidates = await findDuplicates(tx, input);
        if (candidates.length) {
          throw new ConflictException({ code: 'possible_duplicate', message: 'This may be a patient who is already registered', candidates });
        }
      }
      const branchCode = await this.branchCode(tx, branchId);
      const mrn = formatMrn(branchCode, await nextNumber(tx, tenantId, 'mrn'));
      const id = clientId ?? newId();
      const now = new Date().toISOString();
      const consents = (input.consents ?? []).map((c) => ({ ...c, captured_by: userId, captured_at: now }));
      await tx.query(
        `insert into patient (id, tenant_id, branch_id, mrn, given_name, family_name, sex, birth_date, birth_date_estimated, phone, email,
           address, identifiers, consents, guardian, version, origin_node_id, created_by, created_at, updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, 1, $16, $17, $18, $18)`,
        [id, tenantId, branchId, mrn, input.given_name.trim(), input.family_name?.trim() || null, input.sex, input.birth_date ?? null,
          input.birth_date_estimated ?? false, input.phone?.trim() || null, input.email?.trim() || null, JSON.stringify(input.address ?? {}),
          JSON.stringify(input.identifiers ?? []), JSON.stringify(consents), input.guardian ? JSON.stringify(input.guardian) : null,
          this.config.nodeId, userId, now],
      );
      await emitOwned(tx, this.changes, PATIENT, id, 'patient.created', { baseVersion: null });
      const created = await this.read(tx, id);
      await this.audit.record(tx, { tenantId, userId, branchId, action: 'patient.register', recordType: 'patient', recordId: id, after: created });
      return created;
    });
  }

  /** Corrections keep the previous values in the audit trail (PAT-007). */
  update(tenantId: string, userId: string, id: string, expectedVersion: number, changes: Partial<PatientInput>, reason: string | undefined) {
    return this.db.tx(tenantId, async (tx) => {
      const before = await this.read(tx, id, true);
      if (!before) throw new NotFoundException();
      if (before.version !== expectedVersion) {
        throw new ConflictException({ code: 'version_conflict', message: 'The patient was changed by someone else', current: before });
      }
      const touchesDemographics = DEMOGRAPHIC.some((k) => changes[k] !== undefined && changes[k] !== before[k]);
      if (touchesDemographics && !reason?.trim()) {
        throw new BadRequestException({ code: 'reason_required', message: 'Give a reason for changing name, sex or date of birth' });
      }
      const set = (k: keyof PatientInput, json = false) => (changes[k] === undefined ? null : json ? JSON.stringify(changes[k]) : changes[k]);
      await tx.query(
        `update patient set given_name = coalesce($2, given_name), family_name = coalesce($3, family_name), sex = coalesce($4, sex),
                birth_date = coalesce($5::date, birth_date), phone = coalesce($6, phone), email = coalesce($7, email),
                address = coalesce($8::jsonb, address), identifiers = coalesce($9::jsonb, identifiers), guardian = coalesce($10::jsonb, guardian),
                birth_date_estimated = coalesce($11, birth_date_estimated), version = version + 1, updated_at = now()
          where id = $1`,
        [id, set('given_name'), set('family_name'), set('sex'), set('birth_date'), set('phone'), set('email'), set('address', true),
          set('identifiers', true), set('guardian', true), set('birth_date_estimated')],
      );
      await emitOwned(tx, this.changes, PATIENT, id, 'patient.updated', { baseVersion: before.version, transition: { action: 'update', reason } });
      const after = await this.read(tx, id);
      await this.audit.record(tx, { tenantId, userId, branchId: before.branch_id, action: 'patient.update', recordType: 'patient', recordId: id, before, after, reason });
      return after;
    });
  }

  async read(tx: Tx, id: string, lock = false) {
    const { rows } = await tx.query(`select ${COLUMNS} from patient where id = $1 ${lock ? 'for update' : ''}`, [id]);
    return rows[0];
  }

  nodeBranch(): string {
    const id = this.config.nodeIdentity?.branch_id;
    if (!id) throw new ConflictException({ code: 'node_not_registered', message: 'This Branch Node is not registered yet' });
    return id;
  }

  async branchCode(tx: Tx, branchId: string): Promise<string> {
    const { rows } = await tx.query('select code from branch where id = $1', [branchId]);
    if (!rows[0]) throw new ConflictException({ code: 'branch_not_synced', message: 'This branch has not been synced from the cloud yet' });
    return rows[0].code;
  }
}
