import { OwnedSpec } from '../sync/owned';

/** APT-001: a branch's opening hours for bookings, with capacity per slot. */
export const APPOINTMENT_SCHEDULE: OwnedSpec = {
  aggregate: 'appointment_schedule',
  root: {
    table: 'appointment_schedule',
    columns: ['id', 'tenant_id', 'branch_id', 'rules', 'version', 'origin_node_id', 'updated_by', 'created_at', 'updated_at'],
    json: ['rules'],
  },
};

const FLOW: Record<string, string[]> = {
  booked: ['checked_in', 'arrived', 'completed', 'failed', 'cancelled', 'no_show'],
  checked_in: ['completed', 'cancelled'],
  arrived: ['completed', 'failed'],
  completed: [],
  failed: [],
  cancelled: [],
  no_show: [],
};

export const appointmentTransitionError = (from: string, to: string): string | null =>
  from === to || FLOW[from]?.includes(to) ? null : `A ${from} appointment cannot become ${to}`;

/**
 * APT-001/002: a booking at the branch or a home collection. What happened at
 * a visit is appended as events, in the order it happened in the field.
 */
export const APPOINTMENT: OwnedSpec = {
  aggregate: 'appointment',
  root: {
    table: 'appointment',
    columns: ['id', 'tenant_id', 'branch_id', 'kind', 'patient_id', 'starts_at', 'ends_at', 'status', 'tests', 'notes', 'source', 'address', 'lat', 'lng',
      'charge_minor', 'assigned_to', 'order_id', 'status_reason', 'created_by', 'booking_request_id', 'version', 'origin_node_id', 'created_at', 'updated_at'],
    json: ['address'],
  },
  append: [{
    table: 'appointment_event',
    parentKey: 'appointment_id',
    key: ['id'],
    columns: ['id', 'tenant_id', 'appointment_id', 'action', 'at', 'by_user', 'data', 'client_action_id', 'outcome', 'detail'],
    json: ['data'],
  }],
  validate: (prev, next) => {
    if (!prev) return next.status === 'booked' ? null : 'A new appointment starts as booked';
    if (prev.kind !== next.kind || prev.patient_id !== next.patient_id) return 'An appointment never changes kind or patient';
    return appointmentTransitionError(String(prev.status), String(next.status));
  },
};

export const APPOINTMENT_AGGREGATES = [APPOINTMENT_SCHEDULE, APPOINTMENT];
