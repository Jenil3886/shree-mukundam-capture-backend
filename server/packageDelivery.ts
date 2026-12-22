import type { ClientSession } from 'mongodb';
import type { StudioCollections } from './database.js';
import type { PackageVersion } from './samplePackageModel.js';
import { hasImportedDeliveryWindow } from './samplePackageModel.js';
import type { SampleScope, Scope } from './structuredEstimate.js';

export const drivePolicy =
  'All final photographs and videos included in the selected package will be delivered on a hard drive provided by the client. The client is responsible for providing a compatible hard drive with sufficient storage capacity.';
const drive = 'Client-provided hard drive';
export const isGallery = (name: string) =>
  /(?:face|facial)[\s-]*recognition|biometric/i.test(name);
const key = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(
      /^edited photos and videos via google drive$/,
      'edited photos and videos',
    )
    .replace(/\s+/g, ' ');
type Output = SampleScope['deliverables'][number];

function finalMedia(item: Output) {
  return (
    /video|film|reel|photograph|photos?|highlight|teaser/i.test(
      [item.name, item.unit, item.category].join(' '),
    ) && !/raw|gallery|album|print|social|instagram post/i.test(item.name)
  );
}
export function deliveryWording(outputs: Output[]) {
  const media = outputs.filter(finalMedia);
  return media.length && media.every((item) => item.deliveryMethod === drive)
    ? drivePolicy
    : undefined;
}
export function migratedHandoff(before: Output, after: Output) {
  return (
    before.name === 'Edited Photos and Videos via Google Drive' &&
    before.deliveryMethod === 'Google Drive' &&
    before.notes === 'Owner to confirm storage and sharing arrangements.' &&
    after.name === 'Edited Photos and Videos' &&
    after.deliveryMethod === drive &&
    !after.notes &&
    !after.galleryAccessDays
  );
}
export function delivery(item: Output): Output {
  if (item.deliveryOverride) return item;
  if (
    item.name === 'Edited Photos and Videos via Google Drive' &&
    item.deliveryMethod === 'Google Drive'
  ) {
    const { galleryAccessDays, ...files } = item;
    void galleryAccessDays;
    return {
      ...files,
      name: 'Edited Photos and Videos',
      deliveryMethod: drive,

      notes: item.notes
        .replace('Owner to confirm storage and sharing arrangements.', '')
        .trim(),
    };
  }
  if (
    (!item.deliveryMethod || item.deliveryMethod === 'Google Drive') &&
    finalMedia(item)
  )
    return { ...item, deliveryMethod: drive };
  return item;
}

export async function deliveryRules(
  c: StudioCollections,
  session?: ClientSession,
) {
  const rows = await c.estimateCatalog
    .find(
      { head: true, 'value.kind': { $in: ['service', 'deliverable'] } },
      { session },
    )
    .toArray();
  const byId = new Map(rows.map((row) => [row.id, row]));
  function match(item: { name: string; master?: { id: string } }) {
    const linked = item.master && byId.get(item.master.id);
    if (linked) return linked;
    const named = rows.filter(
      (row) =>
        key(row.value.name) === key(item.name) ||
        (isGallery(item.name) && isGallery(row.value.name)),
    );
    return (
      named.find(
        (row) =>
          row.value.archived ||
          (row.value.availability && row.value.availability !== 'available'),
      ) ?? (named.length === 1 ? named[0] : undefined)
    );
  }
  function unavailable(item: { name: string; master?: { id: string } }) {
    const row = match(item);
    if (row?.value.archived) return 'disabled';
    if (
      isGallery(item.name) &&
      (!row?.privacyApproval || !isGallery(row.value.name))
    )
      return row?.value.availability === 'disabled'
        ? 'disabled'
        : 'coming-soon';
    const status = row?.value.availability;
    return status && status !== 'available' ? status : undefined;
  }
  function approvedDeadline(item: Output) {
    const row = match(item);
    return row?.value.kind === 'deliverable' &&
      row.timelineApproval &&
      !unavailable(item)
      ? row.value.defaults.deadline
      : undefined;
  }
  function project(record: PackageVersion) {
    const { scope } = record.data;
    const excluded: { id: string; name: string; status: string }[] = [];
    const included = (item: {
      id: string;
      name: string;
      master?: { id: string };
    }) => {
      const status = unavailable(item);
      if (!status) return true;
      excluded.push({ id: item.id, name: item.name, status });
      return false;
    };
    const confirmed = new Set(record.data.confirmedDeliveryIds);
    const inherited: string[] = [];
    const handoffs = new Set<string>();
    const editable = scope.deliverables.map((item) => {
      const next = delivery(item);
      if (migratedHandoff(item, next)) handoffs.add(item.id);
      const deadline = approvedDeadline(item);
      if (
        !deadline ||
        item.timelineOverride ||
        confirmed.has(item.id) ||
        (item.deadline &&
          !item.master &&
          !hasImportedDeliveryWindow(item.notes))
      )
        return next;
      inherited.push(item.id);
      return { ...next, deadline };
    });
    const deliverables = editable.filter(included);
    const events = scope.events.map((event) => {
      const requirements = event.requirements.filter(included);
      const omittedDrone = event.requirements.some(
        (row) => /drone/i.test(row.name) && !requirements.includes(row),
      );
      return {
        ...event,
        requirements,
        coverage:
          omittedDrone && !requirements.some((row) => /drone/i.test(row.name))
            ? event.coverage.filter((label) => label !== 'Drone')
            : event.coverage,
      };
    });
    const lines = scope.lines.filter(
      (line) =>
        included(line) &&
        !excluded.some((item) => item.id === line.requirementId),
    );
    const removed = new Set(excluded.map((item) => item.id));
    const extra = scope.lines.reduce(
      (total, line) =>
        total +
        (!lines.includes(line) && line.state === 'extra'
          ? line.quantity * line.unitPaise
          : 0),
      0,
    );
    const effective = {
      ...record,
      publishedAt: undefined,
      issuedScope: undefined,
      serviceReviews: record.serviceReviews?.filter(
        (review) =>
          !removed.has(review.outputId) &&
          (review.sensitive || !handoffs.has(review.outputId)),
      ),
      deliveryNote: scope.deliveryNotes ?? deliveryWording(deliverables),
      data: {
        ...record.data,
        confirmedDeliveryIds: [...confirmed],
        scope: {
          ...scope,
          showDeliveryTimelines: scope.showDeliveryTimelines ?? false,
          events,
          lines,
          basePaise: scope.basePaise + extra,
          deliverables: deliverables.map((item) =>
            item.deadline?.sourceId && removed.has(item.deadline.sourceId)
              ? { ...item, deadline: undefined }
              : item,
          ),
          milestones: scope.milestones.map((row) =>
            row.due.sourceId && removed.has(row.due.sourceId)
              ? { ...row, due: { ...row.due, sourceId: undefined } }
              : row,
          ),
        },
      },
    };
    return { effective, excluded, inherited, editable };
  }
  function checkEstimate(scope: Scope, saving = false) {
    return [
      ...scope.deliverables,
      ...scope.lines,
      ...scope.events.flatMap((event) => event.requirements),
    ].find((item) => {
      // On save, let the existing revision checks handle archived master references.
      const row = match(item);
      if (
        saving &&
        item.master &&
        row?.value.archived &&
        (!row.value.availability || row.value.availability === 'available') &&
        !isGallery(item.name)
      )
        return false;
      return !!unavailable(item);
    });
  }
  return { project, unavailable, checkEstimate, approvedDeadline };
}
