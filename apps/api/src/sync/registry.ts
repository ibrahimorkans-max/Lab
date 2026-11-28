import { APPOINTMENT_AGGREGATES } from '../appointments/aggregate';
import { CASH_SHIFT, EXPENSE, INVOICE } from '../billing/aggregate';
import { INVENTORY_AGGREGATES } from '../inventory/aggregate';
import { NOTIFICATION_REQUEST } from '../notifications/aggregate';
import { CLINICAL_AGGREGATES } from '../clinical/aggregates';
import { AggregateHandler } from './aggregates';
import { ownedAggregate } from './owned';
import { probeAggregate } from './probe.aggregate';
import { referenceAggregates } from './reference';

/** Every aggregate that travels through sync. Later milestones register theirs here. */
export const AGGREGATES = new Map<string, AggregateHandler>(
  [probeAggregate, ...referenceAggregates, ...[...CLINICAL_AGGREGATES, INVOICE, CASH_SHIFT, EXPENSE, ...INVENTORY_AGGREGATES, ...APPOINTMENT_AGGREGATES, NOTIFICATION_REQUEST].map(ownedAggregate)].map((h) => [h.aggregate, h]),
);
