import { z } from 'zod';
import type { Filter } from 'mongodb';
import type { StudioCollections, WorkspaceAuditEvent } from './database.js';

const labels = new Map([
  ['packages.export', ['Packages exported', 'Package export failed']],
  ['packages.import', ['Packages imported', 'Package import failed']],
  [
    'backup.policy',
    ['Backup protection updated', 'Backup protection update failed'],
  ],
  [
    'backup.delete-override',
    ['Backup protection overridden', 'Backup protection override failed'],
  ],
  ['backup.verify', ['Backup verified', 'Backup verification failed']],
  ['backup.download-start', ['Backup download started', 'Download blocked']],
  ['backup.download', ['Backup downloaded', 'Backup download failed']],
  [
    'backup.delete-start',
    ['Backup deletion requested', 'Backup deletion blocked'],
  ],
  ['backup.delete', ['Backup deleted', 'Backup deletion failed']],
  ['auth.password-change', ['Password changed', 'Password change failed']],
  [
    'auth.reset-request',
    ['Password reset email sent', 'Password reset email failed'],
  ],
  [
    'owner.initialize',
    ['Owner invitation prepared', 'Owner initialization failed'],
  ],
  [
    'ownership.transfer',
    ['Ownership transferred', 'Ownership transfer failed'],
  ],
  [
    'invitation.delivery',
    ['Invitation delivered to email provider', 'Invitation email failed'],
  ],
  ['member.deactivate', ['Account deactivated', 'Deactivation failed']],
  ['auth.login', ['Signed in', 'Failed login attempt']],
  ['auth.logout', ['Signed out', 'Sign-out failed']],
  ['auth.owner-setup', ['Owner account set up', 'Owner setup failed']],
  ['auth.password-reset', ['Password reset', 'Password reset failed']],
  ['session.revoke', ['Session revoked', 'Session revocation failed']],
  [
    'session.revoke-all',
    ['All sessions revoked', 'Bulk session revocation failed'],
  ],
  ['invitation.create', ['Team invitation created', 'Invitation failed']],
  ['invitation.resend', ['Team invitation resent', 'Invitation resend failed']],
  ['invitation.revoke', ['Invitation revoked', 'Invitation revocation failed']],
  [
    'invitation.accept',
    ['Invitation accepted', 'Invitation acceptance failed'],
  ],
  ['member.role.change', ['Member role changed', 'Role change failed']],
  [
    'member.assignment.change',
    ['Editor assignment changed', 'Assignment change failed'],
  ],
  ['member.suspend', ['Member suspended', 'Suspension failed']],
  ['member.reactivate', ['Member reactivated', 'Reactivation failed']],
]);
function label(action: string, result: string) {
  return labels.get(action)?.[result === 'failure' ? 1 : 0] ?? 'Other activity';
}

export const activityQuery = z
  .object({
    page: z
      .string()
      .regex(/^[1-9]\d{0,7}$/)
      .default('1')
      .transform(Number),
    size: z.enum(['10', '25', '50']).default('25').transform(Number),
    q: z.string().trim().max(100).optional(),
    action: z.string().max(120).optional(),
    status: z.enum(['success', 'failure']).optional(),
    from: z.iso.datetime().optional(),
    until: z.iso.datetime().optional(),
  })
  .strict()
  .refine(
    ({ from, until }) =>
      !from || !until || Date.parse(from) < Date.parse(until),
  );

type AuditFilter = Filter<WorkspaceAuditEvent>;
export async function activityPage(
  {
    workspaceAudit,
    users,
  }: Pick<StudioCollections, 'workspaceAudit' | 'users'>,
  { page, size, q, action, status, from, until }: z.infer<typeof activityQuery>,
) {
  const filter: AuditFilter = { category: { $ne: 'business' } };
  if (status) filter.result = status;
  if (action) filter.action = action;
  if (from || until)
    filter.timestamp = {
      ...(from && { $gte: new Date(from) }),
      ...(until && { $lt: new Date(until) }),
    };
  if (q) {
    const literal = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const matches = await users
      .find({ name: literal }, { projection: { _id: 1 } })
      .toArray();
    const emails = matches.map((user) => user._id);
    const named: AuditFilter[] = [];
    for (const key of labels.keys()) {
      for (const result of ['success', 'failure'] as const) {
        if (literal.test(label(key, result)))
          named.push({ action: key, result });
      }
    }
    filter.$or = [
      { actor: literal },
      { target: literal },
      { actor: { $in: emails } },
      { target: { $in: emails } },
      { action: literal },
      ...named,
    ];
  }
  const [data] = await workspaceAudit
    .aggregate<{
      items: WorkspaceAuditEvent[];
      counts: { _id: string; count: number }[];
    }>([
      { $match: filter },
      { $sort: { timestamp: -1, _id: -1 } },
      {
        $facet: {
          items: [
            { $skip: (page - 1) * size },
            { $limit: size },
            {
              $project: {
                _id: 0,
                actor: 1,
                target: 1,
                action: 1,
                result: 1,
                timestamp: 1,
              },
            },
          ],
          counts: [{ $group: { _id: '$result', count: { $sum: 1 } } }],
        },
      },
    ])
    .toArray();
  const addresses = new Set<string>();
  for (const { actor, target } of data.items) {
    if (actor) addresses.add(actor);
    if (target) addresses.add(target);
  }
  const accounts = await users
    .find({ _id: { $in: [...addresses] } }, { projection: { name: 1 } })
    .toArray();
  const names = new Map(accounts.map((user) => [user._id, user.name]));
  const count = (result: string) =>
    data.counts.find((row) => row._id === result)?.count ?? 0;
  return {
    total: data.counts.reduce((sum, row) => sum + row.count, 0),
    success: count('success'),
    failure: count('failure'),
    types: [...labels].map(([value, [title]]) => ({
      value,
      title: value === 'auth.login' ? 'Sign-in attempts' : title,
    })),
    items: data.items.map((event) => ({
      ...event,
      label: label(event.action, event.result),
      actorName: event.actor ? names.get(event.actor) : undefined,
      targetName: event.target ? names.get(event.target) : undefined,
    })),
  };
}
