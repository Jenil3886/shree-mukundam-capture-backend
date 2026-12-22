import { createHash } from 'node:crypto';
import { crewRoles, type CrewRequirement } from '../server/crew.js';
import {
  importedTaxPlaceholder,
  type PackageInput,
} from '../server/samplePackageModel.js';
import type { SampleScope } from '../server/structuredEstimate.js';

export const categoryNames = [
  'Wedding Photography',
  'Ring Ceremony',
  'Pre-Wedding',
  'Baby Shower',
  'Baby Shoot',
  'Maternity Shoot',
  'Panchmasi',
  'Kanku Pagla',
  'Newborn Baby – All Functions',
] as const;

export function stableId(key: string) {
  const bytes = createHash('sha256')
    .update('shree-capture/sample-library/v1/' + key)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

const paise = (rupees: number) => rupees * 100;
type Event = SampleScope['events'][number];
type Output = SampleScope['deliverables'][number];
type OutputSpec = Omit<Output, 'id' | 'eventId' | 'eventIds'>;

export const standardSchedule = (prefix: string): SampleScope['milestones'] => [
  {
    id: stableId(prefix + '/booking'),
    name: 'Booking advance',
    mode: 'percentage',
    value: 5000,
    due: { anchor: 'booking' },
  },
  {
    id: stableId(prefix + '/first-event'),
    name: 'First event day',
    mode: 'percentage',
    value: 3000,
    due: { anchor: 'event-start' },
  },
  {
    id: stableId(prefix + '/delivery'),
    name: 'Final delivery',
    mode: 'percentage',
    value: 2000,
    due: { anchor: 'delivery' },
  },
];
export const preWeddingSchedule = (
  prefix: string,
): SampleScope['milestones'] => [
  {
    id: stableId(prefix + '/booking'),
    name: 'Booking advance',
    mode: 'percentage',
    value: 5000,
    due: { anchor: 'booking' },
  },
  {
    id: stableId(prefix + '/delivery'),
    name: 'Final delivery',
    mode: 'percentage',
    value: 5000,
    due: { anchor: 'delivery' },
  },
];

const crew = (code: keyof typeof crewRoles, quantity = 1): CrewRequirement => ({
  code,
  label: crewRoles[code],
  quantity,
});
const genericCrew: CrewRequirement[] = [
  { code: 'custom', label: 'Photographer', quantity: 1 },
  { code: 'custom', label: 'Videographer', quantity: 1 },
];
const traditional = [
  crew('traditionalPhotographer'),
  crew('traditionalVideographer'),
];
const candid = [crew('candidPhotographer'), crew('cinematographer')];
const classicWedding = [...traditional, crew('candidPhotographer')];
const premiumWedding = [...classicWedding, crew('cinematographer')];
const luxuryWedding = [
  ...traditional,
  crew('candidPhotographer', 2),
  crew('cinematographer', 2),
];

function output(
  name: string,
  unit: string,
  fields: Partial<OutputSpec> = {},
): OutputSpec {
  return {
    name,
    unit,
    quantity: 1,
    specifications: {},
    deliveryMethod: '',
    dependencies: '',
    notes: '',
    ...fields,
  };
}
function timing(spec: OutputSpec, days: 30 | 120): OutputSpec {
  const window = days === 30 ? '25–30 days' : '90–120 days';
  const point = days === 30 ? 'after coverage' : 'for final delivery';
  return {
    ...spec,
    notes: [
      spec.notes,
      'Reference window: ' + window + ' ' + point + '. Owner to confirm.',
    ]
      .filter(Boolean)
      .join(' '),
    deadline: { anchor: 'event-end', days },
    retentionDays: 30,
  };
}
const resolution = { resolution: '4K' };
const video = (name: string, fourK = false) =>
  output(name, 'video', { specifications: fourK ? resolution : {} });
const reel = (fourK = false) => ({
  ...video('Instagram Reel', fourK),
  unit: 'reel',
});
const photos = (name = 'Selected Photo Editing', description?: string) =>
  output(name, 'collection', { ...(description && { description }) });
const raw = (name = 'All Raw Data', method = '') =>
  output(name, 'handoff', { deliveryMethod: method });
const clientDrive = 'Client-provided hard drive';
const gallery = (days: number) =>
  output('AI Face Recognition Photo Gallery', 'gallery', {
    deliveryMethod: 'Photo gallery',
    galleryAccessDays: days,
    notes:
      'Owner review required before offering face recognition or uploading client photos.',
  });
const drive = () =>
  output('Edited Photos and Videos via Google Drive', 'collection', {
    deliveryMethod: 'Google Drive',
    galleryAccessDays: 30,
    notes: 'Owner to confirm storage and sharing arrangements.',
  });

export type Plan = {
  code: string;
  category: (typeof categoryNames)[number];
  name: string;
  rupees: number;
  duration: string;
  events: Event[];
  outputs: Output[];
  exclusions?: string;
  review?: string;
  schedule?: 'standard' | 'pre-wedding';
  ringAddon?: true;
};

function event(
  code: string,
  number: number,
  name: string,
  team: CrewRequirement[],
  coverage: Event['coverage'],
  drone = false,
): Event {
  const id = stableId(code + '/event/' + number);
  return {
    id,
    name,
    coverage,
    crewRequirements: team,
    requirements: drone
      ? [
          {
            id: stableId(code + '/drone/' + number),
            name: 'DJI Mavic 2 Pro Drone',
            kind: 'equipment',
            source: 'undecided',
            quantity: 1,
            variant: '',
            specifications:
              'Owner to confirm availability, operator and venue permissions.',
          },
        ]
      : [],
  };
}
function outputs(code: string, specs: OutputSpec[], eventId?: string) {
  return specs.map((spec, i) => ({
    ...spec,
    id: stableId(code + '/output/' + (eventId ?? 'scope') + '/' + i),
    ...(eventId && { eventId }),
  }));
}

const weddingDeliverables: OutputSpec[] = [
  timing({ ...video('Wedding Teaser', true), coverageMode: 'all' }, 120),
  timing({ ...video('Cinematic Highlight', true), coverageMode: 'all' }, 120),
  timing(
    output('Full Function Video Editing', 'collection', {
      specifications: resolution,
    }),
    120,
  ),
  timing(
    output('Instagram Reels', 'collection', {
      specifications: resolution,
      notes: 'Exact reel count to confirm.',
    }),
    30,
  ),
  timing(
    output('Couple Song', 'collection', { specifications: resolution }),
    120,
  ),
  timing(photos('Selected Couple and Family Photo Editing'), 30),
  gallery(30),
  drive(),
  output('Customized Pen Drive Box', 'box'),
  raw('All Raw Photos and Videos', clientDrive),
];

const wedding: Plan[] = [
  {
    code: 'SC-WED-01',
    name: 'Classic Wedding',
    rupees: 140000,
    team: classicWedding,
    members: '4–6',
    drone: false,
  },
  {
    code: 'SC-WED-02',
    name: 'Premium Wedding',
    rupees: 190000,
    team: premiumWedding,
    members: '5–7',
    drone: false,
  },
  {
    code: 'SC-WED-03',
    name: 'Signature Wedding',
    rupees: 210000,
    team: premiumWedding,
    members: '6–8',
    drone: true,
  },
  {
    code: 'SC-WED-04',
    name: 'Luxury Wedding – Bride & Groom Both Sides',
    rupees: 320000,
    team: luxuryWedding,
    members: '9–11',
    drone: true,
  },
].map(({ code, name, rupees, team, members, drone }) => ({
  code,
  category: 'Wedding Photography',
  name,
  rupees,
  duration: '2 full days',
  events: [1, 2].map((n) =>
    event(
      code,
      n,
      'Day 0' + n,
      team,
      drone ? ['Photography', 'Video', 'Drone'] : ['Photography', 'Video'],
      drone,
    ),
  ),
  outputs: outputs(code, weddingDeliverables),
  exclusions:
    'Travel, food and accommodation for ' +
    members +
    ' team members are excluded.',
  schedule: 'standard',
}));

const ring: Plan[] = [
  {
    code: 'SC-RING-01',
    name: 'Classic Ring Ceremony',
    rupees: 25000,
    team: traditional,
    specs: [
      video('Highlight Video'),
      reel(),
      photos('Selected Couple Photo Editing'),
      raw('All Raw Data', clientDrive),
    ],
  },
  {
    code: 'SC-RING-02',
    name: 'Candid Ring Ceremony',
    rupees: 35000,
    team: candid,
    specs: [
      output('Short Film', 'film'),
      reel(),
      photos('Selected Couple Photo Editing'),
      raw(),
    ],
  },
  {
    code: 'SC-RING-03',
    name: 'Premium Ring Ceremony',
    rupees: 40000,
    team: [crew('traditionalPhotographer'), ...candid],
    specs: [
      output('Short Film', 'film'),
      reel(),
      photos('Selected Couple and Family Photo Editing'),
      raw(),
    ],
  },
  {
    code: 'SC-RING-04',
    name: 'Luxury Ring Ceremony – Both Sides',
    rupees: 65000,
    team: [...traditional, ...candid],
    specs: [
      video('Ring Ceremony Teaser', true),
      video('Full Highlight', true),
      video('Full Function Video', true),
      reel(true),
      photos('Selected Couple and Family Photo Editing'),
      raw(),
    ],
  },
].map(({ code, name, rupees, team, specs }) => ({
  code,
  category: 'Ring Ceremony',
  name,
  rupees,
  duration: '1 event day',
  events: [event(code, 1, 'Ring Ceremony', team, ['Photography', 'Video'])],
  outputs: outputs(code, [
    ...specs.map((spec) =>
      spec.unit === 'handoff'
        ? spec
        : timing(spec, ['collection', 'reel'].includes(spec.unit) ? 30 : 120),
    ),
    gallery(30),
  ]),
  schedule: 'standard',
  ringAddon: true,
}));

const preWedding: Plan[] = [
  {
    code: 'SC-PRE-01',
    name: 'Pre-Wedding Photoshoot',
    rupees: 25000,
    duration: '1 day',
    days: 1,
    count: '50–60',
    members: '3',
    film: false,
  },
  {
    code: 'SC-PRE-02',
    name: 'Pre-Wedding Photo + Video',
    rupees: 60000,
    duration: '1 day',
    days: 1,
    count: '35–40',
    members: '3–4',
    film: true,
  },
  {
    code: 'SC-PRE-03',
    name: 'Premium Pre-Wedding Photo + Video',
    rupees: 110000,
    duration: '2–3 days',
    days: 2,
    count: '50–60',
    members: '3–4',
    film: true,
  },
].map(({ code, name, rupees, duration, days, count, members, film }) => ({
  code,
  category: 'Pre-Wedding',
  name,
  rupees,
  duration,
  schedule: 'pre-wedding',
  events: Array.from({ length: days }, (_, i) =>
    event(
      code,
      i + 1,
      'Day 0' + (i + 1),
      [],
      film ? ['Photography', 'Video'] : ['Photography'],
    ),
  ),
  outputs: outputs(code, [
    ...(film
      ? [video('Coming Soon Teaser', true), video('Full Video Song', true)]
      : []),
    timing(photos('Edited Photographs', count + ' edited photographs'), 30),
    raw('All Raw Data', film ? '' : clientDrive),
  ]),
  exclusions:
    'Shooting permissions, travel and accommodation for ' +
    members +
    ' team members are excluded.',
  review:
    'Crew roles require owner confirmation.' +
    (days === 2 ? ' Add Day 03 if agreed with the client.' : ''),
}));

function single(
  code: string,
  category: Plan['category'],
  name: string,
  rupees: number,
  team: CrewRequirement[],
  specs: OutputSpec[],
  schedule?: Plan['schedule'],
  review?: string,
): Plan {
  return {
    code,
    category,
    name,
    rupees,
    duration: '1 day',
    schedule,
    review,
    events: [event(code, 1, category, team, ['Photography', 'Video'])],
    outputs: outputs(code, specs),
  };
}

const newbornCode = 'SC-NB-01';
const newbornEvents = [
  'Panchmasi',
  'Baby Shower',
  'Baby Birth',
  'Welcome Baby Home',
  'Chhathi',
  'Ladva',
].map((name, i) =>
  event(newbornCode, i + 1, name, traditional, ['Photography', 'Video']),
);
const newborn: Plan = {
  code: newbornCode,
  category: 'Newborn Baby – All Functions',
  name: 'Complete Newborn Celebration',
  rupees: 100000,
  duration: '6 independent functions',
  schedule: 'standard',
  events: newbornEvents,
  outputs: newbornEvents.flatMap((entry) =>
    outputs(
      newbornCode,
      [
        timing(reel(), 30),
        timing(photos(), 30),
        gallery(30),
        raw('All Raw Photos', clientDrive),
        ...(entry.name === 'Baby Shower'
          ? [timing(video('Cinematic Highlight'), 120)]
          : []),
      ].map((spec) =>
        spec.deadline
          ? { ...spec, deadline: { ...spec.deadline, sourceId: entry.id } }
          : spec,
      ),
      entry.id,
    ),
  ),
  review:
    'Schedule each function independently. Confirm the first event for the 30% milestone when dates are known.',
};

export const plans: Plan[] = [
  ...wedding,
  ...ring,
  ...preWedding,
  single(
    'SC-BS-01',
    'Baby Shower',
    'Baby Shower',
    30000,
    candid,
    [
      video('Cinematic Highlight', true),
      reel(true),
      photos(),
      output('Instagram Story and Post', 'set'),
      gallery(60),
      raw('All Raw Photos', clientDrive),
    ],
    undefined,
    'Payment schedule requires owner configuration. Confirm publication consent for Instagram content.',
  ),
  single(
    'SC-BABY-01',
    'Baby Shoot',
    'Baby Shoot',
    25000,
    genericCrew,
    [
      timing(video('Song Video'), 120),
      timing(reel(), 30),
      timing(photos(), 30),
      gallery(30),
      raw('All Raw Photos', clientDrive),
    ],
    undefined,
    'Payment schedule requires owner configuration.',
  ),
  single(
    'SC-MAT-01',
    'Maternity Shoot',
    'Maternity Shoot',
    20000,
    candid,
    [
      timing(reel(), 30),
      timing(video('Couple Song'), 120),
      timing(photos(), 30),
      raw('All Raw Data', clientDrive),
    ],
    'standard',
  ),
  single(
    'SC-PANCH-01',
    'Panchmasi',
    'Panchmasi Ceremony',
    10000,
    genericCrew,
    [
      timing(reel(true), 30),
      timing(photos('Couple Photo Editing'), 30),
      gallery(30),
      drive(),
      raw('All Raw Photos and Videos', clientDrive),
    ],
    'standard',
  ),
  single(
    'SC-KP-01',
    'Kanku Pagla',
    'Kanku Pagla Ceremony',
    10000,
    traditional,
    [
      video('Full Function Video'),
      reel(),
      photos('Selected Couple Photo Editing'),
      raw(),
      gallery(30),
    ],
    undefined,
    'Traditional Videographer is an inferred source correction. Confirm the crew role and payment schedule.',
  ),
  newborn,
];

export function makePackage(
  plan: Plan,
  categoryId: string,
  order: number,
  paymentTemplate: SampleScope['paymentTemplate'],
  ringAddon: SampleScope['lines'][number],
): PackageInput {
  const schedule =
    plan.schedule === 'standard'
      ? standardSchedule(plan.code)
      : plan.schedule === 'pre-wedding'
        ? preWeddingSchedule(plan.code)
        : [];
  const flagged =
    plan.events.some((entry) => entry.coverage.includes('Drone')) ||
    plan.outputs.some((item) => item.name.startsWith('AI Face'));
  return {
    name: plan.name,
    categoryId,
    order,
    visibility: 'private',
    showPrice: true,
    whatsapp: '',
    description: [
      plan.code + ' · Internal sample awaiting owner approval.',
      plan.review,
      plan.schedule === 'standard' &&
        'The first-event installment uses 30% of the total package price. Owner approval required.',
      flagged && 'Confirm unverified capabilities before client-facing use.',
    ]
      .filter(Boolean)
      .join(' '),
    duration: plan.duration,
    coverageDays: plan.events.length,
    exclusions: plan.exclusions ?? '',
    scope: {
      events: plan.events,
      deliverables: plan.outputs,
      basePaise: paise(plan.rupees),
      lines: plan.ringAddon
        ? [{ ...ringAddon, id: stableId(plan.code + '/same-day-kanku') }]
        : [],
      discount: { mode: 'fixed', value: 0 },
      tax: {
        treatment: 'pending',
        note: importedTaxPlaceholder,
      },
      milestones: schedule,
      ...(paymentTemplate && { paymentTemplate }),
      clauses: [],
    },
  };
}

// Aliases match the existing Studio rate-card entries without renaming or repricing them.
export const addOns = [
  ['FPV Drone', 25000, 'item', 'Drone Services'],
  [
    'DJI Mavic 3 Pro Drone',
    15000,
    'item',
    'Drone Services',
    'DJI Mavic 3 Pro Cine',
  ],
  [
    'Blackmagic 4K Mixer and Wi-Fi (2)',
    15000,
    'item',
    'Additional Services',
    'Blackmagic 4K Mixer & Wi-Fi',
  ],
  [
    'Entry Plasma TV (5)',
    10000,
    'item',
    'Additional Services',
    'Entry Plasma TV (5 units)',
  ],
  [
    'Magic Mirror DSLR Booth with Prints (4 hours)',
    25000,
    'item',
    'Additional Services',
    'Magic Mirror DSLR Booth with Print (4 hours)',
  ],
  [
    'Same-Day Cinematic Highlight and Photo Editing',
    20000,
    'item',
    'Additional Services',
    'Same-day Cinematic Highlight + Photo Editing',
  ],
  [
    'Additional Album Page (16 × 24 inches)',
    600,
    'page',
    'Additional Services',
    'Additional Album Page (16 × 24)',
  ],
  [
    '360 Selfie Booth',
    12000,
    'item',
    'Additional Services',
    '360° Selfie Booth',
  ],
  [
    'YouTube Live Streaming',
    20000,
    'day',
    'Additional Services',
    'YouTube Live Streaming (1 day)',
  ],
  [
    'All Function Photo Color Correction',
    10000,
    'item',
    'Additional Services',
    'All Function Photos – Colour Correction',
  ],
  ['8 × 12 ft', 15000, 'item', 'Outdoor LED Screen – P4.8'],
  ['10 × 16 ft', 21000, 'item', 'Outdoor LED Screen – P4.8'],
  ['10 × 18 ft', 23000, 'item', 'Outdoor LED Screen – P4.8'],
  ['10 × 20 ft', 25000, 'item', 'Outdoor LED Screen – P4.8'],
  ['12 × 20 ft', 26500, 'item', 'Outdoor LED Screen – P4.8'],
  ['12 × 24 ft', 31000, 'item', 'Outdoor LED Screen – P4.8'],
  ['14 × 24 ft', 33500, 'item', 'Outdoor LED Screen – P4.8'],
  ['16 × 30 ft', 43500, 'item', 'Outdoor LED Screen – P4.8'],
  ['LED Truss Hanging', 0, 'item', 'Outdoor LED Screen – P4.8'],
  ['Same-day Kanku Pagla', 5000, 'event', 'Ring Ceremony'],
] as const;
