import type { Estimate } from './structuredEstimate.js';
import type { QuoteConfiguration } from './quotationContent.js';
import { WorkspaceError } from './workspaceCommands.js';

export function checkContacts(
  c: QuoteConfiguration,
  production = process.env.NODE_ENV === 'production',
) {
  if (
    production &&
    ([c.phone, c.whatsapp].some((x) =>
      /(\d)\1{6}|123456789|987654321/.test(x),
    ) ||
      [c.email, c.website, c.studioName, c.legalName ?? ''].some((x) =>
        /example\.|\.test\b|localhost|placeholder|dummy|\.invalid\b|fixture|sample|synthetic|test@|demo@/i.test(
          x,
        ),
      ))
  )
    throw new WorkspaceError(
      422,
      'Replace synthetic studio contacts before production use.',
    );
}
export function commercialReview(d: Estimate) {
  const checks: {
    severity: 'error' | 'warning';
    field: string;
    message: string;
  }[] = [];
  const flag = (
    field: string,
    message: string,
    severity: 'error' | 'warning' = 'error',
  ) => checks.push({ field, message, severity });
  for (const e of d.events) {
    if (!e.start || !e.end)
      flag(
        e.name,
        'Event timing is pending. Scheduling will be blocked.',
        'warning',
      );
    for (const type of ['Video', 'Drone'] as const) {
      const pattern =
        type === 'Video' ? /video|cinemat|film/i : /drone|aerial/i;
      if (
        e.coverage.includes(type) &&
        !e.crewRequirements.some((r) => pattern.test(r.label)) &&
        !e.requirements.some(
          (r) =>
            r.kind === 'service' &&
            ['vendor', 'client', 'rental'].includes(r.source) &&
            pattern.test(r.name),
        )
      )
        flag(e.name, type + ' needs crew or external fulfilment.', 'warning');
    }
    for (const r of e.requirements) {
      const v = [r.name, r.variant, r.specifications].join(' ');
      if (
        r.kind === 'equipment' &&
        /\d\s*[x×]\s*\d/i.test(v) &&
        !/(?:feet|foot|ft|inches|inch|mm|cm|metres?|meters?|px|pixels?|\bm\b|["′″'])/i.test(
          v,
        )
      )
        flag(r.name, 'Specify dimension units.');
    }
  }
  for (const o of d.deliverables) {
    const s = o.specifications;
    if (
      /album/i.test(o.name + ' ' + o.unit) &&
      (!/digital/i.test(o.name) || s.pages)
    ) {
      if (
        /gallery|download|email|digital|cloud|online/i.test(o.deliveryMethod) &&
        !/courier|pickup|collection|physical|ship/i.test(o.deliveryMethod)
      )
        flag(o.name, 'A physical album needs physical delivery.');
      if (s.copies && s.copies !== 1)
        flag(
          o.name,
          'Use quantity for total albums and clarify copies.',
          'warning',
        );
      if (s.duration)
        flag(o.name, 'Check album duration specification.', 'warning');
    }
    if (/video|film|reel/i.test(o.name) && s.pages)
      flag(o.name, 'Check page count for video.', 'warning');
    if (
      o.dependencies &&
      !['approval', 'selections', 'dependency'].includes(
        o.deadline?.anchor ?? '',
      )
    )
      flag(o.name, 'Verify the deadline against client input.', 'warning');
    if (
      o.deadline?.anchor === 'fixed' &&
      o.deadline.date! <
        d.events
          .filter((e) => !o.eventId || o.eventId === e.id)
          .map((e) => e.endDate || e.date)
          .sort()
          .at(-1)!
    )
      flag(o.name, 'Deadline precedes coverage completion.', 'warning');
  }
  for (const m of d.milestones)
    if (
      m.due.anchor === 'booking' &&
      (/advance|deposit|prepay/i.test(m.name) || (m.due.days ?? 0) < 0)
    )
      flag(
        m.name,
        'Use quotation acceptance for an advance required before confirmation.',
      );
  return checks;
}
