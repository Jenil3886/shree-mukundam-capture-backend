import { delivery } from './packageDelivery.js';
import { isDeepStrictEqual } from 'node:util';
import type { Catalog, SampleScope } from './structuredEstimate.js';

type Definition = Extract<Catalog, { kind: 'deliverable' }>;
type Output = SampleScope['deliverables'][number];
export type CapabilityApproval = { by: string; at: Date };

export function requiresIndividualReview(value: unknown) {
  return /face[ -]*recognition|facial recognition|biometric|client consent|privacy|publication|publish(?:ing)?|posting|(?:instagram|social media)[ -]*(?:story|stories|post)\b/i.test(
    JSON.stringify(value),
  );
}

function offer(definition: Definition) {
  return {
    ...definition.defaults,
    name: definition.name,
    category: definition.category,
  };
}

export function sameCapability(before: Catalog, after: Catalog) {
  return (
    before.kind === 'deliverable' &&
    after.kind === 'deliverable' &&
    isDeepStrictEqual(offer(before), offer(after)) &&
    requiresIndividualReview(before) === requiresIndividualReview(after)
  );
}

export function matchesCapability(definition: Catalog, output: Output) {
  if (
    definition.kind !== 'deliverable' ||
    definition.archived ||
    requiresIndividualReview(definition) ||
    requiresIndividualReview(output)
  )
    return false;
  const {
    id,
    master,
    coverageMode,
    eventIds,
    eventId,
    timelineOverride,
    deliveryOverride,
    ...details
  } = delivery(output);
  void [
    master,
    coverageMode,
    eventIds,
    eventId,
    timelineOverride,
    deliveryOverride,
  ];
  // An event-specific delivery rule is a separate commitment, even for a common service.
  if (output.deadline?.sourceId) return false;
  const expected = delivery({ id, ...offer(definition) });
  if (!details.deadline) delete expected.deadline;
  return isDeepStrictEqual(expected, { id, ...details });
}
