import { z } from 'zod';
import type { Estimate } from './structuredEstimate.js';
import { eventBounds, type Shoot } from './workspaceModel.js';

const label = z.string().trim().max(160);
const minutes = z.int().min(0).max(10080);
const stamp = z.iso.datetime({ local: true }).refine((v) => !v.endsWith('Z'));
export const assetSchema = z
  .strictObject({
    _id: z.uuid(),
    name: label.min(1),
    variant: label,
    serial: label,
    capacity: z.int().positive().max(10000),
    condition: z.enum(['Ready', 'Maintenance', 'Unavailable']),
    prep: minutes,
    transport: minutes,
    downtime: z
      .array(
        z
          .strictObject({ start: stamp, end: stamp })
          .refine((p) => p.start < p.end),
      )
      .max(100),
  })
  .refine((x) => !x.serial || x.capacity === 1);
export type Asset = z.infer<typeof assetSchema>;
export type Reservation = {
  id: string;
  event: string;
  name: string;
  variant: string;
  quantity: number;
  source: string;
  asset?: string;
  start: number;
  end: number;
  state:
    | 'Reserved'
    | 'Supplier confirmed'
    | 'Pending'
    | 'Prepared'
    | 'Returned'
    | 'Released';
  proof?: string;
};
export const localTime = (value: string) => Date.parse(value + '+05:30');
const key = (s: string) => s.trim().toLowerCase();
export const holds = (r: Reservation) =>
  !!r.asset && ['Reserved', 'Prepared'].includes(r.state);
export function free(
  asset: Asset,
  start: number,
  end: number,
  rows: Reservation[],
) {
  if (
    asset.condition !== 'Ready' ||
    asset.downtime.some(
      (t) => localTime(t.start) < end && localTime(t.end) > start,
    )
  )
    return 0;
  const edges = rows
    .filter(
      (r) =>
        holds(r) && r.asset === asset._id && r.start < end && r.end > start,
    )
    .flatMap((r) => [
      [r.start, r.quantity],
      [r.end, -r.quantity],
    ]);
  let peak = 0,
    n = 0;
  for (const [, delta] of edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]))
    peak = Math.max(peak, (n += delta));
  return asset.capacity - peak;
}
export function availability(
  events: Shoot[],
  requirements: Estimate['events'],
  assets: Asset[],
  existing: Reservation[],
  proof: Record<string, string>,
) {
  const plan: Reservation[] = [];
  for (const e of requirements) {
    const event = events.find((x) => x.id === e.id)!;
    const bounds = eventBounds(event);
    const start = localTime(bounds.start),
      end = localTime(bounds.end);
    for (const item of e.requirements.filter((x) => x.kind === 'equipment')) {
      const { id, name, variant, quantity, source } = item;
      const base = {
        event: e.id,
        id,
        name,
        variant,
        quantity,
        source,
        start,
        end,
      };
      let remaining = quantity;
      if (source === 'studio') {
        for (const a of assets.filter(
          (a) => key(a.name) === key(name) && key(a.variant) === key(variant),
        )) {
          const from = start - (a.prep + a.transport) * 60000,
            to = end + a.transport * 60000;
          const count = Math.min(
            remaining,
            free(a, from, to, [...existing, ...plan]),
          );
          if (count > 0) {
            plan.push({
              ...base,
              quantity: count,
              start: from,
              end: to,
              asset: a._id,
              state: 'Reserved',
            });
            remaining -= count;
          }
          if (!remaining) break;
        }
      } else if (proof[id]) {
        plan.push({ ...base, state: 'Supplier confirmed', proof: proof[id] });
        remaining = 0;
      }
      if (remaining)
        plan.push({ ...base, quantity: remaining, state: 'Pending' });
    }
  }
  return plan;
}
