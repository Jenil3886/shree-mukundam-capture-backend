import type { DeliverableSelection } from './workspaceModel.js';

export const deliverableOptions = [
  'Highlight Film',
  'Full Video',
  'Short Video',
  'Wedding Cinematic Film',
  'Raw Data',
  'Reels',
  'Edited Photos',
  'Photo Album',
] as const;

export function deliverableSummary(item: DeliverableSelection): string {
  if (item.kind === 'Raw Data') return item.kind;
  if (item.kind === 'Custom')
    return item.name?.trim().replace(/^row data$/i, 'Raw Data') || '';
  if (item.kind === 'Edited Photos')
    return [item.photoCount?.trim(), item.kind].filter(Boolean).join(' ');
  const title = `${item.quantity?.trim() || '1'} ${item.kind}`;
  if (item.kind !== 'Photo Album')
    return [
      title,
      item.specificationsConfirmed && item.duration?.trim(),
      item.specificationsConfirmed && item.resolution,
      item.specificationsConfirmed && item.functionCoverage?.trim(),
    ]
      .filter(Boolean)
      .join(' · ');
  return [
    title,
    item.size?.trim(),
    item.pages?.trim() ? `${item.pages.trim()} pages` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

export function deliverableSummaries(items: DeliverableSelection[]): string[] {
  return items.map(deliverableSummary).filter(Boolean);
}

// Some older records only have summary lines. Recognize the former video
// format on import, leaving arbitrary descriptions and historical text alone.
export function legacyQuotationLine(line: string) {
  return line.replace(
    /^(\d+ (?:Highlight Film|Full Video|Short Video|Reels)) · (?:Based on event coverage|(?:(?:Approx\.|From|Up to) )?[\d.]+(?:\s*[-–]\s*[\d.]+)?(?:\s*(?:seconds?|minutes?|hours?|secs?|mins?|hrs?))?(?: each)?)$/i,
    '$1',
  );
}

// Only use on copies for new estimates and revisions. Old versions and
// issued documents retain the originally agreed duration.
export function quotationSelection(
  item: DeliverableSelection,
): DeliverableSelection {
  const selection = { ...item };
  if (!selection.specificationsConfirmed) delete selection.duration;
  return selection;
}
