/**
 * Lifecycle rules (spec section 10). The Branch Node checks them before every
 * write, and the cloud replays them on every synced event, so an invalid
 * transition from any device becomes a conflict instead of a silent change.
 */
export type SpecimenStatus = 'to_collect' | 'collected' | 'in_transit' | 'received' | 'in_process' | 'stored' | 'disposed' | 'rejected' | 'cancelled';
export type ResultStatus = 'pending' | 'entered' | 'verified' | 'authorized' | 'cancelled';
export type ResultAction = 'enter' | 'verify' | 'authorize' | 'reject' | 'amend' | 'cancel';

export const SPECIMEN_TRANSITIONS: Record<SpecimenStatus, SpecimenStatus[]> = {
  to_collect: ['collected', 'rejected', 'cancelled'],
  collected: ['in_transit', 'received', 'rejected'],
  in_transit: ['received', 'rejected'],
  received: ['in_process', 'stored', 'rejected'],
  in_process: ['stored'],
  stored: ['disposed'],
  disposed: [],
  rejected: [],
  cancelled: [],
};

/**
 * Result actions: from -> to. An authorized result is locked: the only way on is
 * `amend`, which sends it back to verified for a fresh authorization (RES-008).
 * For tests released by technical verification (AUT-005), `verify` goes straight
 * to authorized.
 */
export const RESULT_ACTIONS: Record<ResultAction, { from: ResultStatus[]; to: ResultStatus[] }> = {
  enter: { from: ['pending', 'entered'], to: ['entered'] },
  verify: { from: ['entered'], to: ['verified', 'authorized'] },
  authorize: { from: ['verified'], to: ['authorized'] },
  reject: { from: ['entered', 'verified'], to: ['pending'] },
  amend: { from: ['authorized'], to: ['verified'] },
  cancel: { from: ['pending', 'entered', 'verified'], to: ['cancelled'] },
};

export function specimenTransitionError(from: SpecimenStatus, to: SpecimenStatus): string | null {
  if (from === to) return null;
  return SPECIMEN_TRANSITIONS[from]?.includes(to) ? null : `A specimen cannot go from ${from} to ${to}`;
}

export function resultTransitionError(
  action: ResultAction,
  from: ResultStatus,
  to: ResultStatus,
  approvalMode: 'technical' | 'medical',
): string | null {
  const rule = RESULT_ACTIONS[action];
  if (!rule) return `Unknown result action ${action}`;
  if (!rule.from.includes(from)) return `Cannot ${action} a result that is ${from}`;
  if (!rule.to.includes(to)) return `${action} cannot lead to ${to}`;
  if (action === 'verify' && to === 'authorized' && approvalMode !== 'technical') {
    return 'This test needs medical authorization; verification alone cannot release it';
  }
  return null;
}
