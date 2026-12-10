import type { DeliverableSelection } from './workspaceModel.js';

export const deliverableOptions = [
  'Highlight Film',
  'Full Video',
  'Short Video',
  'Reels',
  'Edited Photos',
  'Photo Album',
] as const;
export function deliverableSummary(item: DeliverableSelection): string {
  if (item.kind === 'Custom') return item.name?.trim() || '';
  if (item.kind === 'Edited Photos')
    return [item.photoCount?.trim(), item.kind].filter(Boolean).join(' ');
  const title = `${item.quantity?.trim() || '1'} ${item.kind}`;
  return [
    title,
    item.kind === 'Photo Album'
      ? item.size?.trim()
      : item.duration?.trim()
        ? `${item.duration.trim()}${item.kind === 'Reels' ? ' each' : ''}`
        : '',
    item.kind === 'Photo Album' && item.pages?.trim()
      ? `${item.pages.trim()} pages`
      : '',
  ]
    .filter(Boolean)
    .join(' · ');
}
export function deliverableSummaries(items: DeliverableSelection[]): string[] {
  return items.map(deliverableSummary).filter(Boolean);
}
