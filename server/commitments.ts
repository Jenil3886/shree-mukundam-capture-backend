import type { Estimate } from './structuredEstimate.js';
import type { Booking } from './workspaceModel.js';
import type { EditingJob } from './editing.js';

export type Rule = Estimate['milestones'][number]['due'];
export type Workflow = {
  source: Estimate['deliverables'][number];
  stages: string[];
  current: string;
  trigger?: string;
  override?: string;
};
export const studioDay = (now: Date) =>
  now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
export function dueDate(rule: Rule, b: Booking, trigger?: string) {
  if (rule.anchor === 'fixed') return rule.date!;
  const events = b.events.filter(
    (e) => !rule.sourceId || (e.sourceId ?? e.id) === rule.sourceId,
  );
  const outputs = b.deliverables.filter(
    (o) => !rule.sourceId || o.id === rule.sourceId,
  );
  const date =
    rule.anchor === 'acceptance'
      ? b.acceptedOn
      : rule.anchor === 'booking'
        ? b.date
        : rule.anchor === 'event-start'
          ? events.map((e) => e.date).sort()[0]
          : rule.anchor === 'event-end' && events.every((e) => e.completed)
            ? events
                .map((e) => e.completed!)
                .sort()
                .at(-1)
            : rule.anchor === 'delivery' && outputs.every((o) => o.delivered)
              ? outputs
                  .map((o) => o.delivered!)
                  .sort()
                  .at(-1)
              : trigger;
  return date
    ? new Date(Date.parse(date) + (rule.days ?? 0) * 86400000)
        .toISOString()
        .slice(0, 10)
    : '';
}
export function syncDates(b: Booking, j: EditingJob) {
  if (!b.acceptedOn) return;
  for (const o of j.outputs) {
    const w = o.workflow;
    if (!w) continue;
    const d = b.deliverables.find((x) => x.id === o.id)!;
    if (
      o.batches.length &&
      o.batches.every((x) => x.delivery) &&
      o.batches.reduce((a, x) => a + x.quantity, 0) === o.quantity
    ) {
      d.delivered = o.batches
        .map((x) => x.delivery!.delivered)
        .sort()
        .at(-1);
      d.stage = 'Delivered';
      w.current = 'Delivered';
    }
    const rule = w.source.deadline!;
    if (
      rule.anchor === 'approval' &&
      !w.trigger &&
      o.batches.every((x) => x.approval) &&
      o.batches.reduce((a, x) => a + x.quantity, 0) === o.quantity
    )
      w.trigger = o.batches
        .map((x) => x.approval!.approvedOn)
        .sort()
        .at(-1);
    d.due = o.due = w.override || dueDate(rule, b, w.trigger);
  }
  for (const m of b.milestones)
    if (m.rule) m.due = dueDate(m.rule, b, m.trigger);
}
