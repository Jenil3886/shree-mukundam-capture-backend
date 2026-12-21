import { z } from 'zod';
export const crewRoles = {
  candidPhotographer: 'Candid Photographer',
  traditionalPhotographer: 'Traditional Photographer',
  cinematographer: 'Cinematographer',
  traditionalVideographer: 'Traditional Videographer',
  droneOperator: 'Drone Operator',
  photographyAssistant: 'Photography Assistant',
} as const;

export type CrewRequirement = {
  code: keyof typeof crewRoles | 'custom';
  label: string;
  quantity: number;
};

export const roleLabel = (value: string) => value.trim().replace(/\s+/gu, ' ');
export const roleKey = (value: string) =>
  roleLabel(value).normalize('NFKC').toLowerCase();
export const maxPositions = 250;
export const maxQuantity = 99;
export function crewTotal(events: { crewRequirements?: CrewRequirement[] }[]) {
  return events.reduce(
    (count, event) =>
      count +
      (event.crewRequirements ?? []).reduce(
        (sum, row) => sum + row.quantity,
        0,
      ),
    0,
  );
}

const quantity = z.int().min(1).max(maxQuantity);
const presetNames = new Set(Object.values(crewRoles).map(roleKey));
const requirement = z
  .discriminatedUnion('code', [
    z.strictObject({
      code: z.enum(Object.keys(crewRoles) as (keyof typeof crewRoles)[]),
      label: z.string().optional(),
      quantity,
    }),
    z.strictObject({
      code: z.literal('custom'),
      label: z
        .string()
        .regex(/^[^\r\n\u2028\u2029]*$/, 'Use a single line.')
        .transform(roleLabel)
        .pipe(z.string().min(1).max(64))
        .refine(
          (name) => !presetNames.has(roleKey(name)),
          'Select the existing crew role instead.',
        ),
      quantity,
    }),
  ])
  .transform((row): CrewRequirement =>
    row.code === 'custom' ? row : { ...row, label: crewRoles[row.code] },
  );

export const crewRequirements = z
  .array(requirement)
  .max(maxPositions)
  .refine(
    (rows) =>
      new Set(rows.map((row) => roleKey(row.label))).size === rows.length,
    'Choose each crew role only once per event.',
  );
