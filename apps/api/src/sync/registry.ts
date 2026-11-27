import { INVOICE } from '../billing/aggregate';
import { CLINICAL_AGGREGATES } from '../clinical/aggregates';
import { AggregateHandler } from './aggregates';
import { ownedAggregate } from './owned';
import { probeAggregate } from './probe.aggregate';
import { referenceAggregates } from './reference';

/** Every aggregate that travels through sync. Later milestones register theirs here. */
export const AGGREGATES = new Map<string, AggregateHandler>(
  [probeAggregate, ...referenceAggregates, ...[...CLINICAL_AGGREGATES, INVOICE].map(ownedAggregate)].map((h) => [h.aggregate, h]),
);
