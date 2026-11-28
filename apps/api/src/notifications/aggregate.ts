import { OwnedSpec } from '../sync/owned';

/**
 * NTF-002: a message to send, written where the event happened. It never changes:
 * whether and when it is sent is decided in the cloud.
 */
export const NOTIFICATION_REQUEST: OwnedSpec = {
  aggregate: 'notification_request',
  root: {
    table: 'notification_request',
    columns: ['id', 'tenant_id', 'branch_id', 'event', 'patient_id', 'order_id', 'report_id', 'appointment_id', 'critical_id', 'payload', 'send_after',
      'version', 'origin_node_id', 'created_at'],
    json: ['payload'],
  },
  validate: (prev) => (prev ? 'A notification request never changes' : null),
};
