import { randomUUID } from 'node:crypto';
import type { DefaultPaymentTerm } from '../server/workspaceModel.js';
import type { StudioCollections } from '../server/database.js';
import { standardTopics } from '../server/estimateDefaults.js';
import { catalogSchema } from '../server/structuredEstimate.js';
export const text = [
  'Follow the milestones in this sample. The studio confirms the booking separately.',
  'Please request a revised quote for additional coverage, travel or production work.',
  'Send any proposed date change or cancellation to the studio for review.',
  'The delivery method and schedule for each film or collection are listed with the included work.',
  'Ask the studio about original files and storage arrangements before confirming.',
  'Confirm the backup period for each collection and keep a separate copy after download.',
  'Send one list of feedback with image numbers or film timestamps. Check names before approving print.',
  'We’re three brothers who photograph and film families together. One of us follows the ceremony while another looks for quiet moments in the room. In the studio we bring those views together to tell your story.',
  'Thank you for considering Shree Capture. Tell us which moments matter most to your family.',
];
// Fictional policy for local tests only. Studio defaults are owner-configured.
export function samplePaymentTerms() {
  return [
    {
      id: randomUUID(),
      name: 'Reserve the date',
      value: 3333,
      paymentTrigger: 'booking',
    },
    {
      id: randomUUID(),
      name: 'First event',
      value: 3333,
      paymentTrigger: 'event-start',
    },
    {
      id: randomUUID(),
      name: 'Final handover',
      value: 3334,
      paymentTrigger: 'delivery',
    },
  ] as const;
}
export async function sampleDefaults(
  c: StudioCollections,
  paymentTerms: readonly DefaultPaymentTerm[] = samplePaymentTerms(),
) {
  const items = [
    {
      kind: 'proposal',
      name: 'Sample only',
      preset: 'Studio default',
      approvedStandard: true,
      paymentTerms,
      proposal: {
        contacts: true,
        optionalServices: true,
        portfolio: false,
        photos: [],
        instagram: 'https://example.test/studio',
        sections: standardTopics.map((heading, i) => ({
          heading,
          text: text[i],
          enabled: true,
        })),
      },
    },
    {
      kind: 'service',
      category: 'Albums',
      name: 'Additional album',
      unit: 'copy',
      unitPaise: 0,
      includeByDefault: true,
      displayOrder: 1,
      variants: ['Linen', 'Hardcover'].map((name, i) => ({
        name,
        id: randomUUID(),
        unit: 'copy',
        unitPaise: i ? 350000 : 280000,
        specifications: 'Sample · 20 pages',
      })),
    },
    {
      kind: 'service',
      category: 'Event coverage',
      name: 'Additional camera',
      unit: 'hour',
      unitPaise: 0,
      includeByDefault: true,
      displayOrder: 2,
      onRequest: true,
      clientDescription: 'Subject to crew availability',
      variants: [],
    },
  ];
  await c.estimateCatalog.insertMany(
    items.map((item) => {
      const id = randomUUID();
      return {
        _id: id + ':1',
        id,
        head: true,
        revision: 1,
        value: catalogSchema.parse({
          description: 'PRIVATE-RATE-NOTES',
          category: 'Studio',
          archived: false,
          ...item,
        }),
      };
    }),
  );
}
