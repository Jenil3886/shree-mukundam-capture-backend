import { sampleEstimateScope, validateScope } from './structuredEstimate.js';
import {
  packageInheritsTax,
  hasImportedDeliveryWindow,
  type Contact,
  type PackageQuotationDefaults,
  type PackageVersion,
} from './samplePackageModel.js';
import { estimatePaymentTriggers } from './workspaceModel.js';

export const sampleTemplate = 'photography-quotation-4';
export const legacySampleTemplate = 'sample-quotation-3';
export const sampleDisclosure =
  'Packages can be customised. Coverage and pricing can be confirmed once we discuss your plans.';
export const money = (paise: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
  }).format(paise / 100);

export function publicPackage(
  record: Pick<PackageVersion, 'data' | 'version' | 'publishedAt'>,
  category: string,
  staff = false,
) {
  const { data } = record;
  const { scope } = data;
  const totals = validateScope(sampleEstimateScope(scope));
  const priced = data.showPrice || staff;
  const label = (id?: string) =>
    scope.events.find((event) => event.id === id)?.name;
  const deadline = (due?: (typeof scope.milestones)[number]['due']) => {
    if (!due) return '';
    if (due.date) return due.date;
    const anchor = {
      'event-start': 'start of coverage',
      'event-end': 'end of coverage',
      delivery: 'delivery',
      selections: 'client selections',
      approval: 'approval',
      dependency: 'completion of the dependency',
      acceptance: 'quotation acceptance',
      booking: 'booking',
      fixed: '',
    }[due.anchor];
    const source =
      label(due.sourceId) ??
      scope.deliverables.find((item) => item.id === due.sourceId)?.name;
    const trigger = source ? anchor + ' (' + source + ')' : anchor;
    return due.days
      ? Math.abs(due.days) +
          ' days ' +
          (due.days > 0 ? 'after ' : 'before ') +
          trigger
      : 'At ' + trigger;
  };
  return {
    name: data.name,
    category,
    version: record.version,
    description: data.description,
    duration: data.duration,
    coverageDays: data.coverageDays,
    cover: data.cover,
    exclusions: data.exclusions,
    tax: { treatment: scope.tax.treatment, note: scope.tax.note },
    price: priced
      ? {
          basePaise: scope.basePaise,
          discountPaise: totals.discountPaise,
          totalPaise: totals.totalPaise,
        }
      : undefined,
    coverage: scope.events.map((event) => ({
      name: event.name,
      coverage: event.coverage,
      team: event.crewRequirements.map(({ label, quantity }) => ({
        label,
        quantity,
      })),
      equipment: event.requirements.map(
        ({ name, quantity, variant, specifications }) => ({
          name,
          quantity,
          variant,
          specifications,
        }),
      ),
    })),
    deliverables: scope.deliverables.map((item) => ({
      name: item.name,
      quantity: item.quantity,
      unit: item.unit,
      description: item.description,
      method: item.deliveryMethod,
      // Legacy published snapshots predate the visibility flag.
      deadline:
        (scope.showDeliveryTimelines ?? !!record.publishedAt)
          ? deadline(item.deadline)
          : '',
      coverage: (item.eventIds ?? [item.eventId]).map(label).filter(Boolean),
      details: [
        item.specifications.duration,
        item.specifications.resolution,
        item.specifications.dimensions,
        item.specifications.pages && item.specifications.pages + ' pages',
        item.specifications.copies && item.specifications.copies + ' copies',
        item.aspectRatio,
        item.editingStyle,
        item.dependencies,
        item.galleryAccessDays &&
          'Gallery access for ' + item.galleryAccessDays + ' days',
      ].filter(Boolean),
    })),
    services: scope.lines.map((item, index) => ({
      name: item.name,
      state: item.state,
      quantity: item.quantity,
      unit: item.unit,
      amountPaise:
        priced && !item.onRequest && item.state !== 'included'
          ? totals.priced[index].quotedPaise
          : undefined,
      unitPaise:
        priced && !item.onRequest && item.state !== 'included'
          ? item.unitPaise
          : undefined,
      onRequest: item.onRequest,
      coverage: label(item.eventId),
      description: [item.description, item.duration, item.details]
        .filter(Boolean)
        .join(' · '),
    })),
    payments: scope.milestones.map((item, index) => ({
      name: item.name,
      due: deadline(item.due),
      percent: item.mode === 'percentage' ? item.value / 100 : undefined,
      amountPaise: priced ? totals.amounts[index].amountPaise : undefined,
    })),
    terms: scope.clauses.map(({ topic, text }) => ({ topic, text })),
    sections:
      scope.proposal?.sections
        .filter((item) => item.enabled)
        .map(({ heading, text }) => ({ heading, text })) ?? [],
  };
}
export type PublicPackage = ReturnType<typeof publicPackage>;

const reviewNote =
  /\b(?:owner (?:review|approval|to confirm|confirmation)|awaiting (?:owner )?approval|requires? (?:owner |studio )?configuration|confirm (?:unverified|publication consent|the crew role and payment schedule)|unverified capabilities|tax treatment|first-event installment|internal sample|configuration warning)\b/i;
const localUrl =
  /(?:https?:\/\/)?(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])(?::\d+)?(?:\/[^\s<]*)?/gi;
const conflictingPayment =
  /\d+(?:\.\d+)?\s*%.*(?:booking|advance|payment|balance|payable|delivery|installment)|(?:booking|advance|payment|balance|payable|delivery|installment).*\d+(?:\.\d+)?\s*%/i;

function clientText(value = '') {
  return value
    .replace(localUrl, '')
    .split(/\r?\n/)
    .map((line) =>
      line
        .split(/(?<=[.!?])\s+/)
        .filter(
          (sentence) =>
            !reviewNote.test(sentence) &&
            !conflictingPayment.test(sentence) &&
            !/^\s*(?:reference window:|exact reel count to confirm|add day 03|schedule each function independently|confirm the first event|traditional videographer is an inferred|version \d+\b)/i.test(
              sentence,
            ),
        )
        .join(' ')
        .trim(),
    )
    .filter(Boolean)
    .join('\n');
}

function descriptionText(value: string) {
  return clientText(value.replace(/^\s*SC-[A-Z]+-\d+\s*(?:[·–—-]\s*)?/i, ''));
}

export function publicUrl(value = '') {
  const url = URL.parse(value);
  return url?.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !/^(?:\d|\[)|(?:^|\.)(?:localhost|local|internal)$/i.test(url.hostname)
    ? url.href
    : '';
}

export function faceRecognition(
  item: PackageVersion['data']['scope']['deliverables'][number],
) {
  return /facial recognition|face[\s-]*recognition|biometric/i.test(
    [item.name, item.description, item.notes, item.deliveryMethod].join(' '),
  );
}

export function packageQuotationReview(
  record: Pick<PackageVersion, 'data' | 'serviceReviews' | 'publishedAt'>,
) {
  const { scope, description } = record.data;
  const provisional = (item: {
    name: string;
    notes?: string;
    description?: string;
    details?: string;
    specifications?: unknown;
  }) =>
    [
      item.name,
      item.notes
        ?.split(/\r?\n/)
        .filter((line) => !hasImportedDeliveryWindow(line))
        .join('\n'),
      item.description,
      item.details,
      item.specifications,
    ].some((text) => typeof text === 'string' && reviewNote.test(text));
  const inferredVideographer = /traditional videographer is an inferred/i.test(
    description,
  );
  const socialConsent = /confirm publication consent/i.test(description);
  const serviceReviews = new Map(
    record.serviceReviews?.map((item) => [item.outputId, item]),
  );
  const withheldOutputs = scope.deliverables.filter(
    (item) =>
      !serviceReviews.get(item.id)?.confirmed &&
      (serviceReviews.has(item.id) ||
        (!record.publishedAt && faceRecognition(item)) ||
        provisional(item) ||
        (socialConsent &&
          /Instagram Story|Instagram Post|Instagram Story and Post/i.test(
            item.name,
          ))),
  );
  const withheldRequirements = scope.events.flatMap((event) =>
    event.requirements.filter(
      (item) => provisional(item) || item.source === 'undecided',
    ),
  );
  const withheldRequirementsIds = new Set(
    withheldRequirements.map(({ id }) => id),
  );
  const withheldServices = scope.lines.filter(
    (item) =>
      provisional(item) ||
      (item.requirementId && withheldRequirementsIds.has(item.requirementId)),
  );
  const issues = [
    ...new Set(
      [...withheldOutputs, ...withheldRequirements, ...withheldServices].map(
        ({ name }) => name + ' needs confirmation.',
      ),
    ),
  ];
  const confirmed = new Set(record.data.confirmedDeliveryIds);
  const pendingDeliveryOutputs = scope.deliverables.filter(
    ({ id, notes, deadline }) =>
      !confirmed.has(id) &&
      (scope.showDeliveryTimelines === undefined && record.publishedAt
        ? hasImportedDeliveryWindow(notes)
        : !!scope.showDeliveryTimelines && !!deadline),
  );
  if (pendingDeliveryOutputs.length)
    issues.push('Confirm the client-facing delivery timelines.');
  if (
    scope.events.some(
      (event) =>
        event.coverage.includes('Drone') &&
        !event.requirements.some(
          (entry) =>
            /drone/i.test(entry.name) && !withheldRequirements.includes(entry),
        ),
    )
  ) {
    issues.push('Confirm drone coverage and equipment before offering it.');
  }
  if (inferredVideographer)
    issues.push(
      'Confirm the proposed Traditional Videographer role for Kanku Pagla.',
    );
  if (!packageInheritsTax(record.data) && scope.tax.treatment === 'pending')
    issues.push('Resolve the package tax review before publishing.');
  return {
    issues,
    inferredVideographer,
    withheldOutputs,
    pendingDeliveryOutputs,
    withheldRequirements,
    withheldServices,
  };
}

export function packageEstimateScope(record: PackageVersion) {
  const scope = sampleEstimateScope(record.data.scope);
  const review = packageQuotationReview(record);
  const heldOutputs = new Set(review.withheldOutputs.map(({ id }) => id));
  const heldRequirements = new Set(
    review.withheldRequirements.map(({ id }) => id),
  );
  const heldServices = new Set(review.withheldServices.map(({ id }) => id));
  const removeHeldDependency = <T extends { sourceId?: string }>(value: T) =>
    value.sourceId && heldOutputs.has(value.sourceId)
      ? { ...value, sourceId: undefined }
      : value;
  return {
    ...scope,
    // A new estimate carries the operational dates, with its own visibility choice.
    showDeliveryTimelines: false,
    // A draft keeps the package price even when unverified items are omitted from its scope.
    basePaise:
      scope.basePaise +
      scope.lines.reduce(
        (sum, line) =>
          heldServices.has(line.id) && line.state === 'extra'
            ? sum + line.quantity * line.unitPaise
            : sum,
        0,
      ),
    events: scope.events.map((event) => {
      const requirements = event.requirements.filter(
        ({ id }) => !heldRequirements.has(id),
      );
      return {
        ...event,
        requirements,
        coverage: event.coverage.filter(
          (item) =>
            item !== 'Drone' ||
            requirements.some(({ name }) => /drone/i.test(name)),
        ),
        crewRequirements: event.crewRequirements.filter(
          ({ label }) =>
            !review.inferredVideographer ||
            label !== 'Traditional Videographer',
        ),
      };
    }),
    deliverables: scope.deliverables
      .filter(({ id }) => !heldOutputs.has(id))
      .map((item) => {
        return {
          ...item,
          description: item.description
            ? clientText(item.description)
            : undefined,
          notes: '',
          dependencies: clientText(item.dependencies),
          deadline: !item.deadline
            ? undefined
            : removeHeldDependency(item.deadline),
        };
      }),
    lines: scope.lines.filter(({ id }) => !heldServices.has(id)),
    milestones: scope.milestones.map((item) => ({
      ...item,
      due: removeHeldDependency(item.due),
    })),
    clauses: scope.clauses
      .map((item) => ({ ...item, text: clientText(item.text) }))
      .filter(({ text }) => text),
    proposal: scope.proposal && {
      ...scope.proposal,
      sections: scope.proposal.sections.map((item) => ({
        ...item,
        text: clientText(item.text),
      })),
    },
  };
}

export function quotationPackage(
  record: PackageVersion,
  category: string,
  staff = false,
) {
  if (record.publishedAt && record.issuedScope) {
    record = {
      ...record,
      serviceReviews: record.issuedReviews,
      data: {
        ...record.data,
        scope: record.issuedScope,
        confirmedDeliveryIds: record.issuedDeliveryIds,
      },
    };
  }
  const review = packageQuotationReview(record);
  const scope = record.data.scope;
  const item = publicPackage(record, category, staff);
  const packageCode = record.data.description.match(
    /^\s*(SC-[A-Z]+-\d+)\s*(?:[·–—-]|$)/i,
  )?.[1];
  const reference = packageCode
    ? packageCode + ' / ' + record.packageId.slice(0, 8).toUpperCase()
    : record.packageId
      ? 'SC-' + record.packageId.toUpperCase()
      : '';
  return {
    ...item,
    reference,
    deliveryNote: clientText(record.deliveryNote ?? scope.deliveryNotes),
    description: descriptionText(record.data.clientNotes ?? item.description),
    tax: packageInheritsTax(record.data)
      ? { treatment: 'inactive' as const, note: '' }
      : item.tax,
    payments: record.data.customPayment ? item.payments : [],
    coverage: item.coverage.map((entry, index) => {
      const event = scope.events[index];
      const equipment = entry.equipment.filter(
        (_row, row) =>
          !review.withheldRequirements.includes(event.requirements[row]),
      );
      return {
        ...entry,
        equipment,
        team: entry.team.filter(
          ({ label }) =>
            !(
              review.inferredVideographer &&
              label === 'Traditional Videographer'
            ),
        ),
        coverage: entry.coverage.filter(
          (kind) =>
            kind !== 'Drone' ||
            equipment.some((row) => /drone/i.test(row.name)),
        ),
      };
    }),
    deliverables: item.deliverables.flatMap((entry, index) => {
      const original = scope.deliverables[index];
      if (review.withheldOutputs.includes(original)) return [];
      return [
        review.pendingDeliveryOutputs.includes(original)
          ? { ...entry, deadline: '' }
          : entry,
      ];
    }),
    services: item.services.filter(
      (_line, index) => !review.withheldServices.includes(scope.lines[index]),
    ),
  };
}

type QuotationPackage = ReturnType<typeof quotationPackage>;

export function publicPackageTitle(
  value: string,
  fallback = 'Photography package',
) {
  return (
    descriptionText(value)
      .replace(/(?:\s*\(copy(?:\s+\d+)?\))+\s*$/i, '')
      .trim() || fallback
  );
}

export function publicPackagePage(record: PackageVersion, category: string) {
  const item = quotationPackage(record, category);
  const defaults = record.quotationDefaults;
  const payments = item.payments.length
    ? item.payments.map(({ name, due, percent, amountPaise }) => ({
        name: clientText(name),
        due: clientText(due),
        percent,
        ...(percent === undefined && { amountPaise }),
      }))
    : (defaults?.payments ?? []).map((entry) => ({
        name: clientText(entry.name),
        due: estimatePaymentTriggers[entry.paymentTrigger],
        percent: entry.value / 100,
      }));
  return {
    name: publicPackageTitle(item.name),
    deliveryNote: item.deliveryNote,
    description: descriptionText(record.data.clientNotes ?? ''),
    duration: clientText(item.duration),
    coverageDays: item.coverageDays,
    price: item.price?.totalPaise,
    coverage: item.coverage.map(({ name, coverage, team }) => ({
      name: clientText(name),
      coverage: coverage.map(clientText).filter(Boolean),
      team: team.flatMap(({ label, quantity }) => {
        const name = clientText(label);
        return name ? [{ label: name, quantity }] : [];
      }),
    })),
    deliverables: item.deliverables.flatMap((entry) => {
      const name = clientText(entry.name);
      return name
        ? [
            {
              name,
              quantity: entry.quantity,
              unit: clientText(entry.unit),
              description: clientText(entry.description),
              method: clientText(entry.method),
              ...(entry.deadline && { deadline: clientText(entry.deadline) }),
              details: entry.details
                .filter((value): value is string => typeof value === 'string')
                .map((value) =>
                  clientText(value).replace(/^1 copies$/, '1 copy'),
                )
                .filter(Boolean),
              coverage: entry.coverage.map(clientText).filter(Boolean),
            },
          ]
        : [];
    }),
    coverAlt: item.cover ? clientText(item.cover.alt) : undefined,
    exclusions: clientText(item.exclusions),
    payments,
    paymentNote: clientText(
      defaults?.standard.sections.find(
        ({ heading }) => heading === 'Booking and payment',
      )?.text,
    ),
    terms: item.terms.flatMap(({ topic, text }) => {
      const note = clientText(text);
      return note ? [{ title: clientText(topic), text: note }] : [];
    }),
    whatsapp: record.contact?.whatsapp,
  };
}

const esc = (value: string | number) =>
  String(value).replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[char]!,
  );
const details = (values: (string | undefined | false)[]) =>
  values
    .map((value) => value && clientText(value))
    .filter(Boolean)
    .map((value) => esc(value as string))
    .join(' · ');
const paragraph = (text?: string) => {
  const cleaned = clientText(text).replace(/\*\*/g, '');
  return cleaned ? '<p class="copy">' + esc(cleaned) + '</p>' : '';
};
const section = (title: string, content: string) =>
  content
    ? '<section><h2>' + esc(title) + '</h2>' + content + '</section>'
    : '';
const row = (label: string, info: string, amount = '') =>
  '<div class="quote-row"><div><strong>' +
  esc(clientText(label)) +
  '</strong>' +
  (info ? '<span class="detail">' + info + '</span>' : '') +
  '</div>' +
  (amount ? '<span class="amount">' + esc(amount) + '</span>' : '') +
  '</div>';

const quotationDesign = `
:root{background:#f5f0e8;color:#262019;font-family:Studio,Gujarati,Arial,sans-serif;font-size:10.5pt;line-height:1.45}
body{margin:0}*{box-sizing:border-box}a{color:#664718;text-underline-offset:.19em}
.quote-sheet{box-sizing:border-box;background:#fffdf9;max-width:210mm;margin:16px auto;padding:13mm 15mm;overflow-wrap:anywhere}
.quote-sheet + .quote-sheet{break-before:page}.brand{display:flex;align-items:center;justify-content:space-between;gap:8mm;padding-bottom:4mm;border-bottom:1px solid #b99b70}
.brand img{display:block;width:41mm;height:auto;max-width:46%}.reference{text-align:right;color:#5d4b32}.reference span{display:block}
.kicker{font-size:8pt;letter-spacing:.11em;text-transform:uppercase;color:#76562e;font-weight:700}
.ref-code{font-size:9pt;color:#5b5145;margin-top:.3em}
.hero{padding:5mm 0 3mm}.hero h1,.quote-sheet h2{font-family:Editorial,Gujarati,Georgia,serif;font-weight:600;line-height:1.12;margin:0;color:#2a2015}
.hero h1{font-size:27pt;margin:.13em 0 .22em}.hero-meta{margin:0;color:#5e5448}.cover{width:100%;height:43mm;object-fit:cover;margin:2mm 0 0}
.quote-sheet h2{font-size:18pt;margin:0 0 2.4mm}.quote-sheet h3{font-size:10pt;margin:2mm 0 .7mm;color:#63471e}
.quote-sheet section{margin-top:4mm}.copy{white-space:pre-line;margin:1mm 0 2mm}.detail{display:block;font-size:.92em;color:#595045}
.event-card{padding:2mm 3mm;border-left:2px solid #b99b70;background:#faf6ef;margin:0 0 1.5mm;break-inside:avoid}
.event-card h3{margin:0 0 .5mm}.event-card p{margin:0}.quote-row{display:flex;gap:4mm;justify-content:space-between;align-items:baseline;border-bottom:1px solid #e4dacb;padding:1.15mm 0;break-inside:avoid}
.quote-row>div{min-width:0}.quote-row .amount{font-weight:700;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.total-box{background:#f3ebdd;border-block:1px solid #b99b70;padding:2.8mm 3mm;display:flex;gap:3mm;justify-content:space-between;align-items:baseline;flex-wrap:wrap}
.total-box strong{font-family:Editorial,Gujarati,Georgia,serif;font-size:21pt;color:#3a2a17;line-height:1.05}
.price-block{margin-top:4mm;break-inside:avoid}.price-block .copy{font-size:.94em;margin:1.7mm 0 0}
.supplement{break-before:page}.supplement .brand{margin-bottom:4mm}
.policy{margin-bottom:2.4mm}.installments{margin:1mm 0 2mm;padding-inline-start:5mm}.installments li{margin:.7mm 0}
.quote-footer{border-top:1px solid #b99b70;margin-top:4mm;padding-top:2mm;break-inside:avoid}.links{display:flex;flex-wrap:wrap;gap:1mm 4mm;font-size:.93em}
.watermark{display:none}
@media(max-width:560px){.quote-sheet{padding:5mm;margin:0}.hero h1{font-size:22pt}.quote-row{gap:2mm}.supplement{margin-top:4mm}}
@page{size:A4;margin:13mm 15mm 15mm;@bottom-left{content:"SHREE CAPTURE";font:8pt Georgia;color:#77644a}@bottom-right{content:"Page " counter(page) " of " counter(pages);font:8pt Arial;color:#77644a}}
@media print{
 :root{background:#fff;print-color-adjust:exact;-webkit-print-color-adjust:exact}
 .quote-sheet{background:#fff;padding:0;margin:0;max-width:none}
 .watermark{display:block;position:fixed;left:21%;width:58%;top:50%;transform:translateY(-50%);opacity:.055;z-index:2;pointer-events:none}
 .quote-sheet h2,.quote-sheet h3,.brand{break-after:avoid}.copy{orphans:2;widows:2}
 .supplement{font-size:9.7pt;line-height:1.36}
 .supplement .quote-row{padding:.95mm 0}
 .supplement .policy{margin-bottom:1.55mm}
 .supplement .copy{margin:0 0 1.2mm}
 .supplement .policy h3{margin:1.55mm 0 .5mm}
 .supplement .quote-footer{margin-top:2.5mm}
 .supplement .installments{margin:1mm 0}
 .supplement .installments li{margin:.45mm 0}
}
`;

function brand(
  contact: Contact,
  logo: string,
  reference: string,
  secondary = false,
) {
  return (
    '<header class="brand"><img alt="' +
    esc(contact.name) +
    '" src="' +
    esc(logo) +
    '"><div class="reference"><span class="kicker">' +
    (secondary ? 'Quotation details' : 'Photography Quotation') +
    '</span><span class="ref-code">' +
    esc(reference) +
    '</span></div></header>'
  );
}

function packagePage(item: QuotationPackage, contact: Contact, logo: string) {
  const team = new Map<
    string,
    { names: string[]; coverage: string[]; members: string }
  >();
  for (const entry of item.coverage) {
    const members = details([
      ...entry.team.map((person) => person.quantity + ' × ' + person.label),
      ...entry.equipment.map((equipment) =>
        [
          equipment.quantity + ' × ' + equipment.name,
          equipment.variant,
          equipment.specifications,
        ]
          .filter(Boolean)
          .join(' · '),
      ),
    ]);
    const key = JSON.stringify([entry.coverage, members]);
    const group = team.get(key) ?? {
      names: [],
      coverage: entry.coverage,
      members,
    };
    group.names.push(clientText(entry.name));
    team.set(key, group);
  }
  const events = [...team.values()]
    .map(
      (entry) =>
        '<article class="event-card"><h3>' +
        esc(entry.names.filter(Boolean).join(' / ')) +
        '</h3>' +
        (entry.coverage.length
          ? '<p>' + details(entry.coverage) + '</p>'
          : '') +
        (entry.members ? '<p class="detail">' + entry.members + '</p>' : '') +
        '</article>',
    )
    .join('');
  const outputs = item.deliverables
    .map((entry) =>
      row(
        entry.name,
        details([
          entry.quantity + ' ' + entry.unit,
          entry.description,
          ...entry.coverage,
          entry.method,
          entry.deadline,
          ...entry.details.filter(
            (value): value is string => typeof value === 'string',
          ),
        ]),
      ),
    )
    .join('');
  const charges = item.services.filter((entry) => entry.state !== 'optional');
  const price = item.price;
  return (
    brand(contact, logo, item.reference) +
    '<header class="hero"><div class="kicker">' +
    esc(clientText(item.category)) +
    '</div><h1>' +
    esc(clientText(item.name)) +
    '</h1><p class="hero-meta">' +
    details([
      item.duration ||
        item.coverageDays +
          (item.coverageDays === 1 ? ' coverage day' : ' coverage days'),
    ]) +
    '</p></header>' +
    paragraph(item.description) +
    (item.cover
      ? '<img class="cover" src="' +
        esc(item.cover.jpeg) +
        '" alt="' +
        esc(clientText(item.cover.alt)) +
        '">'
      : '') +
    section('Coverage and team', events) +
    section('Final deliverables', outputs) +
    (item.deliveryNote ? paragraph(item.deliveryNote) : '') +
    (charges.length
      ? section(
          'Package inclusions',
          charges
            .map((line) =>
              row(
                line.name,
                details([
                  line.quantity + ' ' + line.unit,
                  line.coverage,
                  line.description,
                ]),
                line.state === 'included'
                  ? 'Included'
                  : line.amountPaise === undefined
                    ? ''
                    : money(line.amountPaise),
              ),
            )
            .join(''),
        )
      : '') +
    section('Travel and exclusions', paragraph(item.exclusions)) +
    '<section class="price-block">' +
    (price && charges.some((line) => line.state === 'extra')
      ? row('Base package', '', money(price.basePaise))
      : '') +
    (price?.discountPaise
      ? row('Discount', '', '−' + money(price.discountPaise))
      : '') +
    '<div class="total-box"><span class="kicker">Total Package Price</span><strong>' +
    (price ? esc(money(price.totalPaise)) : 'Available on request') +
    '</strong></div>' +
    paragraph(item.tax.treatment !== 'pending' ? contact.taxStatement : '') +
    paragraph(sampleDisclosure) +
    '</section>'
  );
}

function ratePages(
  item: QuotationPackage,
  defaults?: PackageQuotationDefaults,
) {
  const groups = new Map<string, string[]>();
  if (item.price) {
    for (const rate of defaults?.standard.rates ?? []) {
      const group = groups.get(rate.category) ?? [];
      group.push(
        row(
          rate.name,
          details([rate.details]),
          rate.price == null
            ? 'On request'
            : money(rate.price) +
                (rate.unit ? ' / ' + clientText(rate.unit) : ''),
        ),
      );
      groups.set(rate.category, group);
    }
  }
  const options = item.services
    .filter((line) => line.state === 'optional')
    .map((line) =>
      row(
        line.name,
        details([line.coverage, line.description]),
        line.unitPaise === undefined
          ? 'On request'
          : money(line.unitPaise) + ' / ' + clientText(line.unit),
      ),
    );
  const rates = [...groups]
    .map(
      ([heading, rows]) =>
        '<h3>' + esc(clientText(heading)) + '</h3>' + rows.join(''),
    )
    .join('');
  return section(
    'Additional Services & Pricing',
    paragraph(
      'Optional services are subject to availability and are priced separately when selected.',
    ) +
      rates +
      (options.length ? '<h3>Package options</h3>' + options.join('') : ''),
  );
}

function policies(item: QuotationPackage, defaults?: PackageQuotationDefaults) {
  const payments = defaults?.payments ?? [];
  const installments = item.payments.length
    ? '<ul class="installments">' +
      item.payments
        .map(
          (entry) =>
            '<li>' +
            esc(clientText(entry.name)) +
            (entry.percent !== undefined
              ? ' · ' + esc(entry.percent) + '%'
              : entry.amountPaise !== undefined
                ? ' · ' + esc(money(entry.amountPaise))
                : '') +
            (entry.due ? ' · ' + esc(clientText(entry.due)) : '') +
            '</li>',
        )
        .join('') +
      '</ul>' +
      paragraph('Payment arrangements can be adjusted by mutual agreement.')
    : payments.length
      ? '<ul class="installments">' +
        payments
          .map(
            (entry) =>
              '<li><strong>' +
              entry.value / 100 +
              '%</strong> ' +
              esc(estimatePaymentTriggers[entry.paymentTrigger].toLowerCase()) +
              '</li>',
          )
          .join('') +
        '</ul>' +
        paragraph('Payment arrangements can be adjusted by mutual agreement.')
      : '';
  const standard = (defaults?.standard.sections ?? [])
    .filter(
      ({ heading }) => !['About Shree Capture', 'Thank you'].includes(heading),
    )
    .map(({ heading, text }) => {
      const content =
        paragraph(text) +
        (heading === 'Booking and payment' ? installments : '');
      return content
        ? '<div class="policy"><h3>' +
            esc(heading) +
            '</h3>' +
            content +
            '</div>'
        : '';
    })
    .join('');
  const specific = item.terms
    .filter((term) => term.topic !== 'Booking and payment')
    .map((term) =>
      paragraph(term.text)
        ? '<div class="policy"><h3>' +
          esc(term.topic) +
          '</h3>' +
          paragraph(term.text) +
          '</div>'
        : '',
    )
    .join('');
  return section('Terms & Conditions', standard + specific);
}

function closing(contact: Contact, defaults?: PackageQuotationDefaults) {
  const standard = defaults?.standard;
  const about = standard?.sections.find(
    ({ heading }) => heading === 'About Shree Capture',
  );
  const thanks = standard?.sections.find(
    ({ heading }) => heading === 'Thank you',
  );
  const website = publicUrl(contact.website);
  const phone = /^\+?\d{7,16}$/.test(contact.phone) ? contact.phone : '';
  const whatsapp = /^\d{7,16}$/.test(contact.whatsapp)
    ? 'https://wa.me/' + contact.whatsapp
    : '';
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.email)
    ? contact.email
    : '';
  const links = [
    [phone && 'tel:' + phone, phone],
    [email && 'mailto:' + email, email],
    [whatsapp, 'WhatsApp'],
    [website, 'Website'],
    [publicUrl(standard?.instagram), 'Instagram'],
    [publicUrl(standard?.youtube), 'YouTube'],
    [publicUrl(standard?.maps), 'Google Maps'],
  ]
    .filter(([href]) => href)
    .map(
      ([href, label]) => '<a href="' + esc(href) + '">' + esc(label) + '</a>',
    )
    .join('');
  return (
    section('About Shree Capture', paragraph(about?.text)) +
    '<footer class="quote-footer"><strong>Thank you for considering Shree Capture</strong>' +
    paragraph(thanks?.text) +
    (links ? '<div class="links">' + links + '</div>' : '') +
    '</footer>'
  );
}

export function sampleDocument(
  title: string,
  options: {
    item: QuotationPackage;
    contact: Contact;
    defaults?: PackageQuotationDefaults;
  }[],
  logo: string,
  fonts: string,
  studioPreview = false,
) {
  return (
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
    esc(clientText(title)) +
    '</title><style>' +
    fonts +
    quotationDesign +
    (studioPreview
      ? '@page { @bottom-center { content: "Studio preview"; color: #766048; font-size: 8pt; } }'
      : '') +
    '</style><body><img class="watermark" alt="" src="' +
    esc(logo) +
    '">' +
    options
      .map(
        ({ item, contact, defaults }) =>
          '<main class="quote-sheet">' +
          packagePage(item, contact, logo) +
          '<div class="supplement">' +
          brand(contact, logo, item.reference, true) +
          ratePages(item, defaults) +
          policies(item, defaults) +
          item.sections
            .filter(
              ({ heading }) =>
                !/payment|terms|additional services/i.test(heading),
            )
            .map(({ heading, text }) =>
              section(clientText(heading), paragraph(text)),
            )
            .join('') +
          closing(contact, defaults) +
          '</div></main>',
      )
      .join('') +
    '</body></html>'
  );
}
