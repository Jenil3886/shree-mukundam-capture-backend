import { isGallery } from './packageDelivery.js';
import { rateCardNotice } from './approvedRateCard.js';
import type { ClientSession } from 'mongodb';
import type { StudioCollections } from './database.js';
import type { QuoteConfiguration } from './quotationContent.js';
import { validDefaultPaymentTerms } from './estimatePayments.js';
import { WorkspaceError } from './workspaceCommands.js';
import type { Catalog } from './structuredEstimate.js';

export const standardTopics = [
  'Booking and payment',
  'Additional charges',
  'Cancellation and rescheduling',
  'Photo and video delivery',
  'Raw data and storage',
  'Backup retention',
  'Final approval and revisions',
  'About Shree Capture',
  'Thank you',
];
const coveredTopics: Record<string, string[]> = {
  'Booking and payment': ['Booking and payment'],
  'Additional charges': ['Additional coverage'],
  'Cancellation and rescheduling': ['Cancellation and refunds', 'Rescheduling'],
  'Photo and video delivery': ['Delivery commitments'],
  'Raw data and storage': ['Raw-data handoff'],
  'Backup retention': ['Data retention'],
  'Final approval and revisions': ['Client approvals', 'Revisions'],
};
export function covers(topic: string) {
  return Object.values(coveredTopics).some((names) => names.includes(topic));
}

export function standardServiceRates(value?: Catalog) {
  if (
    value?.kind !== 'service' ||
    (isGallery(value.name) && value.availability !== 'available') ||
    (value.availability && value.availability !== 'available') ||
    value.archived ||
    !value.includeByDefault
  )
    return [];
  return (value.variants.length ? value.variants : [undefined]).map(
    (variant) => {
      const source = variant ?? value;
      return {
        category: value.category || 'Other services',
        name: variant ? value.name + ' · ' + variant.name : value.name,
        details: [
          value.clientDescription,
          value.details,
          variant?.specifications,
          variant?.duration || value.duration,
        ]
          .filter(Boolean)
          .join(' · '),
        unit: !variant && value.hideRateUnit ? '' : source.unit,
        price: source.onRequest ? null : source.unitPaise,
      };
    },
  );
}
export async function estimateDefaults(
  c: StudioCollections,
  session?: ClientSession,
) {
  const rows = await c.estimateCatalog
    .find(
      {
        head: true,
        'value.archived': false,
        $or: [
          { 'value.kind': 'proposal', 'value.preset': 'Studio default' },
          { 'value.kind': 'service', 'value.includeByDefault': true },
        ],
      },
      { session },
    )
    .sort({ 'value.displayOrder': 1, 'value.name': 1, id: 1 })
    .toArray();
  const presets = rows.filter((r) => r.value.kind === 'proposal');
  const record = presets[0]?.value;
  const proposal = record?.kind === 'proposal' ? record.proposal : undefined;
  const paymentTerms =
    record?.kind === 'proposal' ? record.paymentTerms : undefined;
  const paymentReady = validDefaultPaymentTerms(paymentTerms);
  const missing: string[] = [];
  if (!paymentReady) missing.push('Default payment milestones');
  if (
    presets.length !== 1 ||
    record?.kind !== 'proposal' ||
    !record.approvedStandard ||
    !paymentReady
  )
    missing.push('Owner approval of one Studio default');
  const sections = standardTopics.map((heading) => {
    const text =
      proposal?.sections
        .find((s) => s.heading === heading && s.enabled)
        ?.text.trim() ?? '';
    if (!text) missing.push(heading);
    // Legacy standard templates included a second schedule. Keep the
    // approved general conditions and render the schedule from the revision.
    return {
      heading,
      text:
        heading === 'Booking and payment'
          ? text
              .split(/\r?\n/)
              .filter(
                (line) =>
                  !/\d+(?:\.\d+)?\s*%.*(?:payment|advance|payable|final delivery|remaining)/i.test(
                    line,
                  ) &&
                  !/(?:payment|advance|payable|final delivery|remaining).*\d+(?:\.\d+)?\s*%/i.test(
                    line,
                  ),
              )
              .join('\n')
              .trim() ||
            (text
              ? 'Payment is due according to the milestones in this quotation.'
              : '')
          : text,
    };
  });
  const rates = rows.flatMap(({ value, privacyApproval }) =>
    isGallery(value.name) && !privacyApproval
      ? []
      : standardServiceRates(value),
  );
  for (const rate of rates)
    if (rate.price === 0)
      missing.push('Price or price on request for ' + rate.name);
  if (!rates.length) missing.push('Additional services rate card');
  const standard = {
    rates,
    sections,
    notice: rateCardNotice,
    instagram: proposal?.instagram ?? '',
    youtube: proposal?.youtube ?? '',
    maps: proposal?.maps ?? '',
  };
  const requirements = [
    ...sections.map(({ heading, text }) => ({ id: heading, complete: !!text })),
    { id: 'payment-terms', complete: paymentReady },
    {
      id: 'rate-card',
      complete: rates.length > 0 && !rates.some((rate) => rate.price === 0),
    },
    {
      id: 'owner-approval',
      complete: !missing.includes('Owner approval of one Studio default'),
    },
  ];
  const approvedPaymentTerms =
    presets.length === 1 &&
    record?.kind === 'proposal' &&
    record.approvedStandard &&
    paymentReady
      ? paymentTerms
      : undefined;
  return { standard, missing, requirements, approvedPaymentTerms };
}
export type Standard = Awaited<ReturnType<typeof estimateDefaults>>['standard'];
export async function requireDefaults(
  c: StudioCollections,
  session?: ClientSession,
) {
  const { standard, missing } = await estimateDefaults(c, session);
  if (missing.length)
    throw new WorkspaceError(
      422,
      'Complete Settings → Documents → Estimate Defaults before issuing. Missing: ' +
        missing.join(', ') +
        '.',
    );
  return standard;
}
export function contactLinks(s: Standard, c?: QuoteConfiguration) {
  return [
    ['Instagram', s.instagram],
    ['YouTube', s.youtube],
    ['Google Maps', s.maps],
    [c?.phone, c?.phone && 'tel:' + c.phone],
    [c?.email, c?.email && 'mailto:' + c.email],
    ['WhatsApp', c?.whatsapp && 'https://wa.me/' + c.whatsapp],
    ['Studio website', c?.website],
  ].flatMap(([label, href]) => (label && href ? [{ label, href }] : []));
}
