import { defaultPaymentTermsSchema } from './estimatePayments.js';
import { z } from 'zod';
import { crewRequirements, crewTotal, maxPositions } from './crew.js';
import { WorkspaceError } from './workspaceCommands.js';

export const maxPaise = 10_000_000_000;
export const paise = z.int().min(0).max(maxPaise);
export const name = z.string().trim().min(1).max(160);
const short = z.string().trim().max(160);
export const notes = z.string().trim().max(4000);
export const id = z.uuid();
const qty = z.int().min(1).max(10000);
const date = z.iso.date();
const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
export const units = [
  'event',
  'day',
  'hour',
  'item',
  'page',
  'copy',
  'package',
] as const;
const unit = z.string().trim().min(1).max(64);
const ref = z.strictObject({ id, revision: z.int().positive() });
const row = z.strictObject({ id, name });
const measure = z.strictObject({
  anchor: z.enum([
    'fixed',
    'event-start',
    'event-end',
    'delivery',
    'selections',
    'approval',
    'dependency',
    'acceptance',
    'booking',
  ]),
  date: date.optional(),
  sourceId: id.optional(),
  days: z.int().min(-365).max(365).optional(),
});
const requirement = row.extend({
  kind: z.enum(['equipment', 'service']),
  source: z.enum(['studio', 'rental', 'vendor', 'client', 'undecided']),
  quantity: qty,
  variant: short,
  specifications: notes,
  master: ref.optional(),
});
const event = row.extend({
  date,
  endDate: date.optional(),
  start: z.union([time, z.literal('')]),
  end: z.union([time, z.literal('')]),
  venue: short,
  coverage: z
    .array(z.enum(['Photography', 'Video', 'Drone']))
    .min(1)
    .max(3),
  crewRequirements,
  requirements: z.array(requirement).max(30),
});
export const specKeys = [
  'duration',
  'resolution',
  'dimensions',
  'pages',
  'copies',
] as const;
const specs = z.strictObject({
  duration: short.optional(),
  resolution: short.optional(),
  dimensions: short.optional(),
  pages: qty.optional(),
  copies: qty.optional(),
});
// Only bounded, self-contained thumbnails can enter an issued revision.
const photo = z.strictObject({
  alt: name,
  jpeg: z
    .string()
    .max(60000)
    .regex(/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/),
});
const link = z
  .url({ protocol: /^https$/ })
  .max(400)
  .optional();
const proposal = z.strictObject({
  sections: z
    .array(
      z.strictObject({
        heading: name,
        text: notes,
        enabled: z.boolean(),
      }),
    )
    .max(20),
  photos: z.array(photo).max(4),
  portfolio: z.boolean(),
  optionalServices: z.boolean(),
  contacts: z.boolean(),
  instagram: link,
  youtube: link,
  maps: link,
});
const presentation = {
  description: notes.optional(),
  duration: short.optional(),
  details: notes.optional(),
  onRequest: z.boolean().optional(),
  photo: photo.optional(),
};
const outputFields = z.strictObject({
  category: short.optional(),
  description: notes.optional(),
  editingStyle: short.optional(),
  aspectRatio: short.optional(),
  unit: name,
  quantity: qty,
  specifications: specs,
  deliveryMethod: short,
  dependencies: notes,
  notes,
  deadline: measure.optional(),
  galleryAccessDays: z.int().positive().max(3650).optional(),
  retentionDays: z.int().positive().max(3650).optional(),
});
const output = row.extend({
  ...outputFields.shape,
  timelineOverride: z.boolean().optional(),
  deliveryOverride: z.boolean().optional(),
  coverageMode: z.enum(['all', 'combined', 'selected']).optional(),
  eventIds: z.array(id).max(30).optional(),
  eventId: id.optional(),
  master: ref.optional(),
});
const line = row.extend({
  ...presentation,
  state: z.enum(['included', 'extra', 'optional']),
  quantity: qty,
  unit,
  unitPaise: paise,
  eventId: id.optional(),
  requirementId: id.optional(),
  master: ref.optional(),
  variantId: id.optional(),
  overrideReason: short.optional(),
});
const milestone = row.extend({
  mode: z.enum(['fixed', 'percentage', 'remaining']),
  value: paise,
  due: measure,
});
export const topics = [
  'Booking and payment',
  'Cancellation and refunds',
  'Rescheduling',
  'Additional coverage',
  'Travel and accommodation',
  'Delivery commitments',
  'Client dependencies',
  'Revisions',
  'Raw-data handoff',
  'Data retention',
  'Copyright and publication consent',
  'Drone and venue permissions',
  'Client approvals',
  'Optional services and exclusions',
  'Custom',
] as const;
const clause = z.strictObject({
  id,
  topic: z.enum(topics),
  text: notes.min(1),
});
const discount = z.strictObject({
  mode: z.enum(['fixed', 'percentage']),
  value: paise,
});
const tax = z.strictObject({
  treatment: z.enum(['inactive', 'pending']),
  note: short,
});
export const scopeSchema = z.strictObject({
  showDeliveryTimelines: z.boolean().optional(),
  deliveryNotes: notes.optional(),
  proposal: proposal.optional(),
  events: z.array(event).max(30),
  deliverables: z.array(output).max(60),
  basePaise: paise,
  lines: z.array(line).max(90),
  discount,
  tax,
  milestones: z.array(milestone).max(24),
  clauses: z.array(clause).max(40),
  package: ref.optional(),
  termsTemplate: ref.optional(),
  paymentTemplate: ref.optional(),
});
export const sampleScopeSchema = scopeSchema.omit({ package: true }).extend({
  events: z
    .array(
      event.omit({
        date: true,
        endDate: true,
        start: true,
        end: true,
        venue: true,
      }),
    )
    .min(1)
    .max(30),
});
export type SampleScope = z.infer<typeof sampleScopeSchema>;
export function sampleEstimateScope(scope: SampleScope): Scope {
  return {
    ...scope,
    events: scope.events.map((event) => ({
      ...event,
      date: '',
      start: '',
      end: '',
      venue: '',
    })),
  };
}

export const estimateSchema = scopeSchema.extend({
  title: name,
  change: notes,
});
// Recovery checkpoints allow incomplete form values. Commercial saves still
// run the full estimate schema and business validation.
const draftName = z.string().max(160);
const draftNotes = z.string().max(4000);
export const estimateDraftSchema = estimateSchema.extend({
  title: draftName,
  change: draftNotes,
  events: z
    .array(
      event.extend({
        name: draftName,
        date: z.union([date, z.literal('')]),
        coverage: z.array(z.enum(['Photography', 'Video', 'Drone'])).max(3),
        requirements: z.array(requirement.extend({ name: draftName })).max(30),
      }),
    )
    .max(30),
  deliverables: z
    .array(output.extend({ name: draftName, unit: draftName }))
    .max(60),
  lines: z.array(line.extend({ name: draftName })).max(90),
  milestones: z.array(milestone.extend({ name: draftName })).max(24),
  clauses: z.array(clause.extend({ text: draftNotes })).max(40),
});
export type Scope = z.infer<typeof scopeSchema>;
export type Estimate = z.infer<typeof estimateSchema>;

const catalogBase = z.strictObject({
  availability: z.enum(['available', 'coming-soon', 'disabled']).optional(),
  name,
  category: short,
  description: notes,
  archived: z.boolean(),
});
const variant = row.extend({
  duration: short.optional(),
  onRequest: z.boolean().optional(),
  unit,
  unitPaise: paise,
  specifications: notes,
});
export const serviceSchema = catalogBase.extend({
  ...presentation,
  description: notes,
  clientDescription: notes.optional(),
  kind: z.literal('service'),
  includeByDefault: z.boolean().optional(),
  hideRateUnit: z.boolean().optional(),
  displayOrder: z.int().min(0).max(9999).optional(),
  unit,
  unitPaise: paise,
  variants: z.array(variant).max(30),
});
export const catalogSchema = z.discriminatedUnion('kind', [
  catalogBase.extend({
    kind: z.literal('proposal'),
    approvedStandard: z.boolean().optional(),
    paymentTerms: defaultPaymentTermsSchema.optional(),
    proposal,
    preset: z.enum([
      'Studio default',
      'Wedding',
      'Pre-Wedding',
      'Engagement',
      'Portrait',
      'Custom',
    ]),
  }),
  serviceSchema,
  catalogBase.extend({
    kind: z.literal('equipment'),
    variants: z.array(row.extend({ specifications: notes })).max(30),
  }),
  catalogBase.extend({
    kind: z.literal('deliverable'),
    fields: z.array(z.enum(specKeys)).max(5),
    defaults: outputFields,
  }),
  catalogBase.extend({
    kind: z.literal('terms'),
    clauses: z.array(clause).max(40),
  }),
  catalogBase.extend({
    kind: z.literal('payment'),
    milestones: z.array(milestone).max(24),
  }),
  catalogBase.extend({ kind: z.literal('package'), scope: scopeSchema }),
]);
export type Catalog = z.infer<typeof catalogSchema>;
export const costKinds = [
  'Photographers',
  'Videographers',
  'Assistants',
  'Equipment and rentals',
  'Editing',
  'Albums and printing',
  'Travel and accommodation',
  'Other direct expenses',
] as const;
export const costsSchema = z
  .array(
    row.extend({ category: z.enum(costKinds), amountPaise: paise.nullable() }),
  )
  .max(100);

export function invalid(message: string): never {
  throw new WorkspaceError(422, message);
}

export function unique(ids: string[], label: string) {
  if (new Set(ids).size !== ids.length) invalid('Duplicate ' + label + '.');
}

// Products stay well within the exact integer range under the schema bounds.
function percent(amount: number, basisPoints: number) {
  return Math.floor((amount * basisPoints + 5000) / 10000);
}

export function calculateMilestones(
  totalPaise: number,
  schedule: readonly Pick<
    Scope['milestones'][number],
    'id' | 'mode' | 'value'
  >[],
) {
  const remaining = schedule.filter((item) => item.mode === 'remaining');
  if (remaining.length > 1) invalid('Use one remaining-balance milestone.');
  if (schedule.some((item) => item.mode === 'percentage' && item.value > 10000))
    invalid('A percentage milestone cannot exceed 100%.');
  const percentageTotal = schedule
    .filter((item) => item.mode === 'percentage')
    .reduce((sum, item) => sum + item.value, 0);
  if (percentageTotal > 10000) invalid('Percentage milestones exceed 100%.');
  const amounts = schedule.map((item) => ({
    id: item.id,
    amountPaise:
      item.mode === 'percentage'
        ? Math.floor((totalPaise * item.value) / 10000)
        : item.mode === 'fixed'
          ? item.value
          : 0,
  }));
  const fractional = schedule.flatMap((item, index) =>
    item.mode === 'percentage'
      ? [{ index, remainder: (totalPaise * item.value) % 10000 }]
      : [],
  );
  const percentageFloors = fractional.reduce(
    (sum, item) => sum + amounts[item.index].amountPaise,
    0,
  );
  const pennies = percent(totalPaise, percentageTotal) - percentageFloors;
  fractional.sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (const item of fractional.slice(0, pennies))
    amounts[item.index].amountPaise++;
  const residual =
    totalPaise - amounts.reduce((sum, item) => sum + item.amountPaise, 0);
  if (remaining[0] && residual >= 0) {
    amounts[
      schedule.findIndex((item) => item.id === remaining[0].id)
    ].amountPaise = residual;
  } else if (schedule.length && residual !== 0) {
    invalid('Payment milestones must reconcile to the final payable amount.');
  }
  return amounts;
}

export function calculate(
  scope: Pick<Scope, 'basePaise' | 'lines' | 'discount' | 'milestones'>,
) {
  const priced = scope.lines.map((item) => {
    const quotedPaise = item.quantity * item.unitPaise;
    if (quotedPaise > maxPaise)
      invalid('Price line exceeds the supported amount.');
    return {
      id: item.id,
      quotedPaise,
      payablePaise: item.state === 'extra' ? quotedPaise : 0,
    };
  });
  const subtotalPaise =
    scope.basePaise +
    priced.reduce((total, item) => total + item.payablePaise, 0);
  if (subtotalPaise > maxPaise)
    invalid('Estimate exceeds the supported amount.');
  if (scope.discount.mode === 'percentage' && scope.discount.value > 10000)
    invalid('Discount cannot exceed 100%.');
  const discountPaise =
    scope.discount.mode === 'fixed'
      ? scope.discount.value
      : percent(subtotalPaise, scope.discount.value);
  if (discountPaise > subtotalPaise) invalid('Discount exceeds the subtotal.');
  const totalPaise = subtotalPaise - discountPaise;
  const amounts = calculateMilestones(totalPaise, scope.milestones);
  return {
    priced,
    subtotalPaise,
    discountPaise,
    taxPaise: 0,
    totalPaise,
    amounts,
  };
}

const eventAnchors = new Set(['event-start', 'event-end']);
function dueCheck(
  due: z.infer<typeof measure>,
  eventIds: Set<string>,
  outputIds: Set<string>,
) {
  if (due.anchor === 'fixed') {
    if (!due.date || due.sourceId || due.days !== undefined)
      invalid('Enter just the fixed due date.');
    return;
  }
  if (due.date) invalid('Use an offset for relative deadlines.');
  if (eventAnchors.has(due.anchor)) {
    if (due.sourceId && !eventIds.has(due.sourceId))
      invalid('Choose an event in this estimate.');
  } else if (due.anchor === 'delivery') {
    if (due.sourceId && !outputIds.has(due.sourceId))
      invalid('Choose a deliverable in this estimate.');
  } else if (due.sourceId)
    invalid('This deadline trigger does not use a source row.');
}

export function validateScope(scope: Scope) {
  unique(
    [
      ...scope.events.flatMap((e) => [
        e.id,
        ...e.requirements.map((item) => item.id),
      ]),
      ...[
        ...scope.deliverables,
        ...scope.lines,
        ...scope.milestones,
        ...scope.clauses,
      ].map((item) => item.id),
    ],
    'row identifiers',
  );
  unique(
    scope.lines
      .filter((item) => item.state === 'extra' && item.requirementId)
      .map((item) => item.requirementId!),
    'charges for a requirement',
  );
  unique(
    scope.lines
      .filter(
        (item) => item.state === 'extra' && item.master && !item.requirementId,
      )
      .map((item) => [item.eventId, item.master!.id, item.variantId].join('/')),
    'catalogue charges in the same scope',
  );
  unique(
    scope.lines
      .filter(
        (item) => item.state === 'extra' && !item.master && !item.requirementId,
      )
      .map((item) =>
        [
          item.eventId,
          item.name.normalize('NFKC').toLowerCase(),
          item.unit,
        ].join('/'),
      ),
    'custom charges in the same scope',
  );
  const eventIds = new Set(scope.events.map((item) => item.id));
  const outputIds = new Set(scope.deliverables.map((item) => item.id));
  const requirements = new Map(
    scope.events.flatMap((e) =>
      e.requirements.map((item) => [item.id, e.id] as const),
    ),
  );
  if (crewTotal(scope.events) > maxPositions)
    invalid('An estimate can have at most 250 crew positions.');
  for (const e of scope.events) {
    unique(e.coverage, 'coverage values');
    if (
      (e.endDate && e.endDate < e.date) ||
      !!e.start !== !!e.end ||
      (e.start && (e.endDate ?? e.date) === e.date && e.end <= e.start)
    )
      invalid('Check the event start and end on ' + e.name + '.');
  }
  for (const item of [...scope.deliverables, ...scope.lines]) {
    if (item.eventId && !eventIds.has(item.eventId))
      invalid('Choose an event in this estimate.');
  }
  for (const item of scope.lines) {
    if (item.onRequest && (item.state !== 'optional' || item.unitPaise !== 0))
      invalid('Request-only services must be optional and unpriced.');
    if (
      item.requirementId &&
      (!requirements.has(item.requirementId) ||
        (item.eventId && requirements.get(item.requirementId) !== item.eventId))
    )
      invalid('The price line must reference a requirement in its event.');
    if (item.variantId && !item.master)
      invalid('A variant requires a service reference.');
  }
  for (const item of scope.deliverables) {
    if (item.coverageMode && item.eventId)
      invalid('Use one coverage selection.');
    if (item.coverageMode === 'selected') {
      if (
        !item.eventIds?.length ||
        item.eventIds.some((key) => !eventIds.has(key))
      )
        invalid('Choose booked functions for ' + item.name + '.');
      unique(item.eventIds!, 'selected functions');
    } else if (item.eventIds?.length)
      invalid('Check the deliverable coverage.');
    if (item.deadline) {
      if (item.deadline.anchor === 'delivery')
        invalid('Deliverable deadlines cannot depend on final delivery.');
      if (item.deadline.anchor === 'dependency' && !item.dependencies)
        invalid('Name the dependency first.');
      dueCheck(item.deadline, eventIds, outputIds);
    }
  }
  for (const item of scope.milestones) {
    if (item.mode === 'remaining' && item.value !== 0)
      invalid('Remaining balance is calculated automatically.');
    dueCheck(item.due, eventIds, outputIds);
  }
  return calculate(scope);
}
