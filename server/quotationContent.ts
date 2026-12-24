import { isProduction } from './environment.js';
import { deliveryWording, drivePolicy } from './packageDelivery.js';
import { covers, type Standard } from './estimateDefaults.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { StructuredVersion } from './structuredEstimateRoutes.js';
import { validateScope, topics } from './structuredEstimate.js';
import { WorkspaceError } from './workspaceCommands.js';

export const checksum = (value: Buffer | string) =>
  createHash('sha256').update(value).digest('hex');
export const templateVersion = 'shree-editorial-9';
export const acknowledgement =
  'I approve this quotation revision, its scope, payment schedule and terms.';
const text = z.string().trim().max(4000);
const secureUrl = z.url().refine((value) => {
  const url = URL.parse(value);
  return !!url && url.protocol === 'https:' && !url.username && !url.password;
});
export const configurationSchema = z.strictObject({
  legalName: z.string().trim().max(160).optional(),
  taxApproval: z.string().trim().max(160).optional(),
  taxStatement: z.string().trim().max(160).optional(),
  policyApproval: z.string().trim().max(160).optional(),
  approved: z.boolean(),
  studioName: z.string().trim().min(1).max(120),
  timezone: z.string().refine((value) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }),
  validityDays: z.number().int().min(1).max(90).nullable(),
  requiredTopics: z.array(z.enum(topics)).max(topics.length),
  phone: z
    .string()
    .regex(/^\+?[0-9]{7,16}$/)
    .or(z.literal('')),
  whatsapp: z
    .string()
    .regex(/^[0-9]{7,16}$/)
    .or(z.literal('')),
  email: z.email().or(z.literal('')),
  website: secureUrl.or(z.literal('')),
  managerIssue: z.boolean(),
  offlineAcceptance: z.boolean(),
});
export type QuoteConfiguration = z.infer<typeof configurationSchema>;
export const defaultConfiguration: QuoteConfiguration = {
  approved: false,
  studioName: 'Shree Capture',
  timezone: 'Asia/Kolkata',
  validityDays: null,
  requiredTopics: [],
  phone: '',
  whatsapp: '',
  email: '',
  website: '',
  managerIssue: false,
  offlineAcceptance: false,
};
export function businessConfigurationReview(config: QuoteConfiguration) {
  return [
    !config.approved && 'Owner approval of this configuration',
    !config.legalName && 'Studio legal identity',
    !(config.phone || config.email || config.whatsapp) &&
      'Verified studio contact',
    !config.website && 'Official studio website',
    !config.requiredTopics.length && 'Approved policy topics',
    !config.policyApproval && 'Owner policy approval reference',
    (!config.taxStatement || !config.taxApproval) &&
      'Accountant-approved tax wording and reference',
  ].filter((item): item is string => typeof item === 'string');
}

export const issueInput = z.strictObject({
  quoteId: z.uuid(),
  version: z.int().positive(),
  requestId: z.uuid(),
  issuedFor: z.string().trim().min(1).max(160),
  verificationAddress: z.email().max(160),
  validityDays: z.int().min(1).max(90).optional(),
  disclosure: text,
  exclusions: text,
  exceptionReason: z.string().trim().max(800).optional(),
  policiesReviewed: z.literal(true),
  deliveryTimelinesConfirmed: z.literal(true).optional(),
  supersede: z.boolean(),
});
export type IssueInput = z.infer<typeof issueInput>;

// Expiry is the beginning of the local calendar day following the validity window.
export function quotationExpiry(now: Date, days: number, timezone: string) {
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const part = (key: Intl.DateTimeFormatPartTypes) =>
    Number(date.find((item) => item.type === key)?.value);
  const localTarget = Date.UTC(
    part('year'),
    part('month') - 1,
    part('day') + days + 1,
  );
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const target = new Date(localTarget).toISOString().slice(0, 10);
  const label = (stamp: number) => {
    const pieces = day.formatToParts(stamp);
    return ['year', 'month', 'day']
      .map((key) => pieces.find((p) => p.type === key)?.value)
      .join('-');
  };
  let lower = localTarget - 48 * 3600000;
  let upper = localTarget + 48 * 3600000;
  while (upper - lower > 1) {
    const mid = Math.floor((upper + lower) / 2);
    if (label(mid) >= target) upper = mid;
    else lower = mid;
  }
  return new Date(upper);
}
const dueLabels = {
  fixed: 'Fixed date',
  'event-start': 'Event starts',
  'event-end': 'Event ends',
  delivery: 'handover of all agreed items',
  selections: 'we receive your selections',
  approval: 'you approve the design or work',
  dependency: 'the stated dependency is met',
  acceptance: 'you accept this quotation',
  booking: 'the studio confirms your booking',
};
type Draft = StructuredVersion['estimate'];
export function describeDue(
  due: Draft['milestones'][number]['due'],
  draft: Draft,
) {
  if (due.anchor === 'fixed')
    return new Intl.DateTimeFormat('en-IN', {
      dateStyle: 'medium',
      timeZone: 'UTC',
    }).format(new Date(due.date!));
  const target = [...draft.events, ...draft.deliverables].find(
    (item) => item.id === due.sourceId,
  )?.name;
  const base =
    (target
      ? due.anchor === 'delivery'
        ? 'handover of ' + target
        : target + (due.anchor === 'event-start' ? ' starts' : ' ends')
      : undefined) ??
    (due.anchor === 'event-start'
      ? 'the first event starts'
      : due.anchor === 'event-end'
        ? 'the last event ends'
        : dueLabels[due.anchor]);
  return due.days
    ? Math.abs(due.days) +
        (Math.abs(due.days) === 1 ? ' day ' : ' days ') +
        (due.days < 0 ? 'before ' : 'after ') +
        base
    : (due.anchor === 'delivery' ? 'On ' : 'When ') + base;
}

export function prepareQuotation(
  source: StructuredVersion,
  input: IssueInput,
  config: QuoteConfiguration,
  origin: string,
  now: Date,
  rendererVersion: string,
  standard: Standard,
  logo?: string,
) {
  const reject = (message: string): never => {
    throw new WorkspaceError(422, message);
  };
  if (isProduction() && businessConfigurationReview(config).length)
    reject('Verified identity, terms and tax approval are required.');
  if (!config.approved) reject('Approve quotation settings before issuing.');
  const days =
    input.validityDays ??
    config.validityDays ??
    reject('Choose an approved quotation validity window.');
  const draft = source.estimate;
  if (
    draft.showDeliveryTimelines &&
    draft.deliverables.some((item) => item.deadline) &&
    !input.deliveryTimelinesConfirmed
  )
    reject('Confirm the client-facing delivery timelines before issuing.');
  const deliveryNotes =
    draft.deliveryNotes ?? deliveryWording(draft.deliverables);
  const totals = validateScope(draft);
  if (JSON.stringify(totals) !== JSON.stringify(source.totals))
    reject('The saved pricing no longer reconciles.');
  if (!source.client.name || !draft.events.length)
    reject('Complete the client and event details.');
  if (
    !draft.deliverables.length ||
    draft.deliverables.some((item) => !item.deadline || !item.deliveryMethod)
  )
    reject('Every deliverable needs a delivery method and deadline.');
  if (!draft.milestones.length) reject('Add a reconciled payment schedule.');
  if (draft.tax.treatment === 'pending')
    reject('Resolve pending tax review before issuing.');
  if (!config.phone && !config.email && !config.whatsapp)
    reject('Configure an approved studio contact.');
  for (const topic of config.requiredTopics) {
    if (
      !covers(topic) &&
      !draft.clauses.some((clause) => clause.topic === topic)
    )
      reject('Add an approved policy for ' + topic + '.');
  }
  if (
    draft.events.some((event) => !event.venue || !event.start || !event.end) &&
    !input.disclosure
  )
    reject('Disclose the pending venue or event timing in the client notes.');
  const standardWording = new Set(
    standard.sections.map((section) => section.text.trim()).filter(Boolean),
  );
  return {
    ...(config.taxStatement && { taxStatement: config.taxStatement }),
    schemaVersion: 1,
    templateVersion,
    rendererVersion,
    number: source.number,
    revision: source.version,
    title: draft.title,
    issuedAt: now.toISOString(),
    expiresAt: quotationExpiry(now, days, config.timezone).toISOString(),
    timezone: config.timezone,
    client: { name: source.client.name, organization: source.client.couple },
    studio: {
      name: config.studioName,
      ...(logo && { logo }),
      ...(config.legalName && { legalName: config.legalName }),
      phone: config.phone,
      email: config.email,
      whatsapp: config.whatsapp,
      website: config.website,
      portal: new URL('/quotation', origin).href,
    },
    events: draft.events.map((item) => ({
      name: item.name,
      date: item.date,
      endDate: item.endDate ?? item.date,
      time:
        item.start && item.end
          ? item.start + '–' + item.end
          : 'Time to be confirmed',
      venue: item.venue || 'Venue to be confirmed',
      coverage: item.coverage,
      crew: item.crewRequirements.map(({ label, quantity }) => ({
        label,
        quantity,
      })),
      requirements: item.requirements.map(
        ({ name, kind, quantity, variant, specifications }) => ({
          name,
          kind,
          quantity,
          variant,
          specifications,
        }),
      ),
    })),
    standard,
    proposal: {
      sections: [
        ...(draft.proposal?.sections ?? []).filter(
          (s) => s.heading !== 'Delivery method' || s.text !== drivePolicy,
        ),
        ...(deliveryNotes
          ? [{ heading: 'Delivery method', text: deliveryNotes, enabled: true }]
          : []),
      ].filter(
        (s) => s.enabled && s.text && !standardWording.has(s.text.trim()),
      ),
      photos: draft.proposal?.portfolio ? draft.proposal.photos : [],
      contacts: true,
      instagram: standard.instagram,
      youtube: standard.youtube,
      maps: standard.maps,
    },
    outputs: draft.deliverables.map((item) => ({
      name: item.name,
      quantity: item.quantity,
      unit: item.unit,
      ...(item.description && { description: item.description }),
      ...(item.category && { category: item.category }),
      scope:
        item.coverageMode === 'all'
          ? 'All booked functions'
          : item.coverageMode === 'combined'
            ? 'Combined coverage'
            : item.coverageMode === 'selected'
              ? draft.events
                  .filter((e) => item.eventIds?.includes(e.id))
                  .map((e) => e.name + ' (' + e.date + ')')
                  .join(', ')
              : (draft.events.find((e) => e.id === item.eventId)?.name ?? ''),
      specifications: Object.entries({
        ...item.specifications,
        'editing style': item.editingStyle || undefined,
        'aspect ratio': item.aspectRatio || undefined,
      })
        .filter(([, value]) => value !== undefined)
        .map(([label, value]) => ({ label, value: String(value) })),
      deliveryMethod: item.deliveryMethod,
      deadline: draft.showDeliveryTimelines
        ? describeDue(item.deadline!, draft)
        : '',
      dependencies: item.dependencies,
      galleryAccessDays: item.galleryAccessDays ?? null,
      retentionDays: item.retentionDays ?? null,
    })),
    pricing: {
      basePaise: draft.basePaise,
      lines: draft.lines.map((item, index) => ({
        name: item.name,
        treatment: item.state,
        ...(item.onRequest && { onRequest: true }),
        ...(item.description && { description: item.description }),
        ...(item.details && { details: item.details }),
        ...(item.duration && { duration: item.duration }),
        ...(item.photo && { photo: item.photo }),
        quantity: item.quantity,
        unit: item.unit,
        unitPaise: item.unitPaise,
        quotedPaise: totals.priced[index].quotedPaise,
        scope:
          draft.events.find((event) => event.id === item.eventId)?.name ?? '',
      })),
      subtotalPaise: totals.subtotalPaise,
      discountPaise: totals.discountPaise,
      taxPaise: totals.taxPaise,
      totalPaise: totals.totalPaise,
    },
    milestones: draft.milestones.map((item, index) => ({
      name: item.name,
      basis:
        item.mode === 'percentage'
          ? item.value / 100 + '% of quotation total'
          : item.mode === 'fixed'
            ? 'Fixed amount'
            : 'Remaining balance',
      due: describeDue(item.due, draft),
      amountPaise: totals.amounts[index].amountPaise,
    })),
    terms: draft.clauses
      .filter(({ text }) => !standardWording.has(text.trim()))
      .map(({ topic, text }) => ({ topic, text })),
    disclosure: input.disclosure,
    exclusions: input.exclusions,
    acknowledgement,
  };
}
export type IssuedContent = ReturnType<typeof prepareQuotation>;

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a === b ? 0 : 1))
        .map(([key, item]) => JSON.stringify(key) + ':' + canonical(item))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
}
