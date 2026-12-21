import { serviceSchema } from './structuredEstimate.js';

export const rateCardNotice =
  'These services are optional and are not included in the quoted package unless specifically mentioned. Please contact our team to add any of these services.';

const groups: [string, [string, number | null, 'page'?][]][] = [
  [
    'Outdoor LED Screen – P4.8',
    [
      ['8 × 12 ft', 15000],
      ['10 × 16 ft', 21000],
      ['10 × 18 ft', 23000],
      ['10 × 20 ft', 25000],
      ['12 × 20 ft', 26500],
      ['12 × 24 ft', 31000],
      ['14 × 24 ft', 33500],
      ['16 × 30 ft', 43500],
      ['LED Truss Hanging', null],
    ],
  ],
  [
    'Drone Services',
    [
      ['FPV Drone', 25000],
      ['DJI Mavic 3 Pro Cine', 15000],
    ],
  ],
  [
    'Additional Services',
    [
      ['Blackmagic 4K Mixer & Wi-Fi', 15000],
      ['Entry Plasma TV (5 units)', 10000],
      ['Magic Mirror DSLR Booth with Print (4 hours)', 25000],
      ['360° Selfie Booth', 12000],
      ['YouTube Live Streaming (1 day)', 20000],
    ],
  ],
  [
    'Additional Services',
    [
      ['Same-day Cinematic Highlight + Photo Editing', 20000],
      ['Additional Album Page (16 × 24)', 600, 'page'],
      ['All Function Photos – Colour Correction', 10000],
    ],
  ],
];

const legacyGroups = [
  'Outdoor LED Screen - P4.8',
  'Drone & Aerial Coverage',
  'Live Production & Event Enhancements',
  'Editing & Album Enhancements',
];
const legacyNames: Record<number, string> = {
  8: 'LED truss hanging setup, 12 × 13 ft height',
  11: 'Blackmagic 4K Mixer & Wi-Fi (2)',
  14: '360° Selfie Booth with Same-day Reels',
  15: 'Full-function YouTube Live Streaming (1 day)',
  17: 'Additional Album Page, 16 × 24 inches',
  18: 'All-function Photo Colour Correction',
};
export function previousStarterLabel(index: number, name: string) {
  return {
    name: legacyNames[index] ?? name,
    category: legacyGroups[index < 9 ? 0 : index < 11 ? 1 : index < 16 ? 2 : 3],
  };
}

// Stable IDs make installation additive and preserve subsequent edits and archives.
export const approvedRateCard = groups
  .flatMap(([category, rows]) =>
    rows.map(([name, price, rateUnit]) => ({
      category,
      name,
      price,
      rateUnit,
    })),
  )
  .map(({ category, name, price, rateUnit }, index) => {
    const id = 'ff5b678e-339a-4301-bd51-' + String(index + 1).padStart(12, '0');
    return {
      _id: id + ':1',
      id,
      head: true,
      revision: 1,
      value: serviceSchema.parse({
        name,
        category,
        kind: 'service' as const,
        archived: false,
        description: '',
        includeByDefault: true,
        displayOrder: (index + 1) * 10,
        unit: rateUnit ?? 'item',
        hideRateUnit: !rateUnit,
        ...(price === null && {
          clientDescription: 'Additional charges as applicable',
        }),
        unitPaise: (price ?? 0) * 100,
        onRequest: price === null,
        variants: [],
      }),
    };
  });
