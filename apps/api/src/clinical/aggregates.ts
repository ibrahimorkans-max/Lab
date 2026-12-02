import { Tx } from '../db/db.service';
import { ChangeEnvelope } from '../sync/envelope';
import { OwnedSpec, Row } from '../sync/owned';
import { findDuplicates } from './duplicates';
import { ResultAction, resultTransitionError, ResultStatus, SpecimenStatus, specimenTransitionError } from './states';

/** Sync definitions of the clinical records a Branch Node owns (spec 11.1). */

export const PATIENT: OwnedSpec = {
  aggregate: 'patient',
  root: {
    table: 'patient',
    columns: ['id', 'tenant_id', 'branch_id', 'mrn', 'given_name', 'family_name', 'sex', 'birth_date', 'birth_date_estimated', 'phone',
      'email', 'address', 'identifiers', 'consents', 'guardian', 'merged_into', 'version', 'origin_node_id', 'created_by', 'created_at', 'updated_at'],
    json: ['address', 'identifiers', 'consents', 'guardian'],
  },
  // PAT-005: a patient registered offline on two branches is flagged for a person to merge, never merged automatically.
  review: async (tx, prev, next) => {
    if (prev) return null;
    const birth = next.birth_date ? String(next.birth_date).slice(0, 10) : null;
    const candidates = await findDuplicates(
      tx,
      { given_name: String(next.given_name), family_name: next.family_name as string | null, birth_date: birth, phone: next.phone as string | null, identifiers: next.identifiers as { type: string; value: string }[] },
      String(next.id),
    );
    return candidates.length ? { kind: 'possible_duplicate', detail: { patient_id: next.id, candidates } } : null;
  },
};

export const ORDER: OwnedSpec = {
  aggregate: 'order',
  root: {
    table: 'lab_order',
    columns: ['id', 'tenant_id', 'branch_id', 'order_no', 'patient_id', 'patient_snapshot', 'patient_age_days', 'priority', 'referring_doctor',
      'clinical', 'catalog_version_id', 'currency', 'status', 'cancel_reason', 'version', 'origin_node_id', 'created_by', 'created_at', 'updated_at'],
    json: ['patient_snapshot', 'clinical'],
  },
  children: [{
    table: 'order_item',
    parentKey: 'order_id',
    key: ['id'],
    columns: ['id', 'tenant_id', 'order_id', 'test_code', 'test_name', 'department', 'profile_code', 'approval_mode', 'tat_minutes',
      'unit_price_minor', 'discount_minor', 'cancelled', 'cancel_reason', 'added_at', 'sort'],
  }],
  validate: (prev, next) => (prev?.status === 'cancelled' && next.status !== 'cancelled' ? 'A cancelled order cannot be reopened' : null),
};

export const SPECIMEN: OwnedSpec = {
  aggregate: 'specimen',
  root: {
    table: 'specimen',
    columns: ['id', 'tenant_id', 'branch_id', 'order_id', 'accession_no', 'specimen_type', 'container', 'status', 'location', 'collected_at',
      'collected_by', 'received_at', 'received_by', 'rejected_reason', 'rejected_at', 'parent_specimen_id', 'version', 'origin_node_id',
      'created_at', 'updated_at'],
  },
  children: [{ table: 'specimen_item', parentKey: 'specimen_id', key: ['specimen_id', 'order_item_id'], columns: ['tenant_id', 'specimen_id', 'order_item_id'] }],
  validate: (prev, next) => {
    if (!prev) return next.status === 'to_collect' || next.status === 'collected' ? null : `A new specimen cannot start as ${next.status}`;
    return specimenTransitionError(prev.status as SpecimenStatus, next.status as SpecimenStatus);
  },
};

export const RESULT: OwnedSpec = {
  aggregate: 'result',
  root: {
    table: 'result',
    columns: ['id', 'tenant_id', 'branch_id', 'order_id', 'order_item_id', 'patient_id', 'parameter_code', 'parameter_name', 'approval_mode',
      'status', 'value_numeric', 'value_text', 'unit', 'flag', 'critical', 'interval', 'delta', 'note', 'comment', 'catalog_version_id', 'amended',
      'current_n', 'entered_by', 'entered_at', 'verified_by', 'verified_at', 'authorized_by', 'authorized_at', 'signature', 'version',
      'origin_node_id', 'created_at', 'updated_at'],
    json: ['interval', 'delta', 'signature'],
  },
  append: [{
    table: 'result_version',
    parentKey: 'result_id',
    key: ['id'],
    columns: ['id', 'tenant_id', 'result_id', 'n', 'action', 'status', 'value_numeric', 'value_text', 'unit', 'flag', 'interval', 'reason',
      'user_id', 'local_time', 'signature', 'source', 'instrument_message_id'],
    json: ['interval', 'signature'],
  }],
  validate: (prev, next, payload) => {
    const action = payload.transition?.action as ResultAction | undefined;
    if (!action) return 'A result change must name its action';
    if (!prev) return action === 'enter' ? null : `A new result must start with enter, not ${action}`;
    const err = resultTransitionError(action, prev.status as ResultStatus, next.status as ResultStatus, next.approval_mode as 'technical' | 'medical');
    if (err) return err;
    // Locked once authorized (RES-008): only an amendment may change the value.
    if (prev.status === 'authorized' && action !== 'amend') return 'An authorized result is locked';
    if (action === 'amend' && !payload.transition?.reason) return 'An amendment needs a reason';
    return null;
  },
  review: authorizationReview,
};

export const CRITICAL: OwnedSpec = {
  aggregate: 'critical_result',
  root: {
    table: 'critical_result',
    columns: ['id', 'tenant_id', 'branch_id', 'result_id', 'result_n', 'value', 'flag', 'status', 'notified_person', 'notified_at', 'read_back',
      'acknowledged_by', 'version', 'origin_node_id', 'created_at', 'updated_at'],
  },
  validate: (prev, next) => (prev?.status === 'acknowledged' && next.status !== 'acknowledged' ? 'An acknowledged critical result cannot be reopened' : null),
};

export const REPORT: OwnedSpec = {
  aggregate: 'report',
  root: {
    table: 'report',
    columns: ['id', 'tenant_id', 'branch_id', 'order_id', 'status', 'current_n', 'version', 'origin_node_id', 'created_at', 'updated_at'],
  },
  append: [{
    table: 'report_version',
    parentKey: 'report_id',
    key: ['id'],
    columns: ['id', 'tenant_id', 'report_id', 'n', 'status', 'template_version', 'pdf_sha256', 'content_sha256', 'pdf_size', 'pdf', 'pdf_plain', 'result_refs', 'change_note',
      'issued_by', 'issued_at', 'issued_offline'],
    json: ['result_refs'],
    bytea: ['pdf', 'pdf_plain'],
  }],
  validate: (prev, next) => {
    if (prev && Number(next.current_n) !== Number(prev.current_n) + 1) return 'Report versions must be issued in order';
    return null;
  },
};

export const CLINICAL_AGGREGATES = [PATIENT, ORDER, SPECIMEN, RESULT, CRITICAL, REPORT];

/**
 * AUT-007: when an authorization made on a node arrives, check the signer still
 * holds the right to sign it for that branch and is active: result:authorize for
 * medical release, result:verify for tests released by verification (AUT-005). If not, keep the result
 * (it is a fact that it was signed) but open a review case.
 */
async function authorizationReview(tx: Tx, prev: Row | null, next: Row, e: ChangeEnvelope) {
  if (next.status !== 'authorized' || prev?.status === 'authorized') return null;
  const signer = next.authorized_by as string;
  const signedAt = String(next.authorized_at ?? e.local_time);
  const needed = next.approval_mode === 'technical' ? 'result:verify' : 'result:authorize';
  const { rows } = await tx.query(
    `select u.status,
            exists (select 1 from user_role ur join role r on r.id = ur.role_id
                     where ur.user_id = u.id and $4 = any(r.permissions)
                       and (ur.all_branches or $2 = any(ur.branch_ids))
                       and (ur.valid_from is null or ur.valid_from <= $3)
                       and (ur.valid_until is null or ur.valid_until > $3)) as allowed
       from app_user u where u.id = $1`,
    [signer, next.branch_id, signedAt, needed],
  );
  const s = rows[0];
  if (s && s.status === 'active' && s.allowed) return null;
  return {
    kind: 'authorization_review',
    detail: { signer, signed_at: signedAt, reason: !s ? 'unknown user' : s.status !== 'active' ? 'user is disabled' : `user does not hold ${needed} for this branch` },
  };
}
