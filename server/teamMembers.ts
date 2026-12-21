import {
  catalogueRoutes,
  validateCatalogue,
  skillLabel,
} from './memberCatalogue.js';
import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { MongoServerError, type MongoClient } from 'mongodb';
import sharp from 'sharp';
import { z } from 'zod';
import type { StudioCollections } from './database.js';
import { blankWorkspace, WorkspaceError } from './workspaceCommands.js';
import type { Settings, StudioData } from './workspaceModel.js';
import { hasPermission } from './permissions.js';

type Legacy = Settings['team'][number];
const kinds = ['Internal', 'Freelancer', 'External collaborator'] as const;
const date = z.iso.date();
const tags = z
  .array(z.string().trim().min(1).max(64))
  .max(30)
  .transform((values) => [...new Set(values)]);
const details = z.strictObject({
  name: z.string().trim().min(1).max(300),
  type: z.enum(kinds),
  phone: z
    .string()
    .trim()
    .max(32)
    .regex(/^[+0-9() .-]*$/),
  email: z.union([z.email().max(254), z.literal('')]),
  joined: z.union([date, z.literal('')]),
  studioRole: z.string().max(64).optional(),
  roles: tags,
  skills: tags,
  notes: z.string().trim().max(2000),
  active: z.boolean(),
  unavailable: z
    .array(
      z.strictObject({ from: date, to: date }).refine((x) => x.from <= x.to),
    )
    .max(100),
});
export type Profile = z.infer<typeof details> & {
  _id: string;
  revision: number;
  photo?: string;
};
const write = details.extend({
  revision: z.int().nonnegative(),
  photo: z.string().max(400000).optional(),
  editorSlot: z.boolean().optional(),
});
const query = z.strictObject({
  q: z.string().trim().max(100).optional(),
  role: z.string().max(64).optional(),
  type: z.enum(kinds).optional(),
  status: z.enum(['active', 'inactive']).optional(),
  date: date.optional(),
  availability: z.enum(['Available', 'Unavailable', 'Booked']).optional(),
  page: z
    .string()
    .regex(/^[1-9]\d{0,5}$/)
    .default('1')
    .transform(Number),
  size: z.enum(['10', '25', '50']).default('25').transform(Number),
});
const today = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(
    new Date(),
  );
const key = (s: string) => s.trim().toLowerCase();
export function fromRoster(m: Legacy): Profile {
  return {
    _id: m.id,
    name: m.name,
    revision: 0,
    type: m.role === 'Freelancer' ? 'Freelancer' : 'Internal',
    active: !m.inactive,
    roles: [],
    skills: [],
    email: '',
    phone: '',
    joined: '',
    notes: '',
    unavailable: [],
  };
}
export function migrationPlan(team: Legacy[], existing: string[]) {
  const pending: Profile[] = [],
    review: string[] = [];
  for (const m of team) {
    if (
      !m.id ||
      !m.name.trim() ||
      team.some(
        (n) => n !== m && (n.id === m.id || key(n.name) === key(m.name)),
      )
    ) {
      review.push(m.id);
      continue;
    }
    if (!existing.includes(m.id)) pending.push(fromRoster(m));
  }
  return { pending, review };
}
type Work = {
  reserved?: boolean;
  assignmentId?: string;
  id: string;
  title: string;
  kind: string;
  date: string;
  end: string;
  description: string;
  closed: boolean;
};
function workFor(data: StudioData, member: Legacy) {
  const work: Work[] = [];
  if (
    data.settings.team.filter((m) => key(m.name) === key(member.name))
      .length !== 1
  )
    return work;
  function shoot(s: StudioData['shoots'][number], status = 'Confirmed') {
    if (s.crew.includes(member.name))
      work.push({
        id: s.id,
        title: s.name,
        kind: 'Shoot',
        date: s.date,
        end: s.endDate || s.date,
        description: [status, s.start && s.start + ' – ' + s.end, s.venue]
          .filter(Boolean)
          .join(' · '),
        closed: status !== 'Confirmed',
      });
  }
  for (const s of data.shoots) shoot(s);
  for (const b of data.bookings) {
    for (const s of b.events) shoot(s, b.status);
    for (const d of b.deliverables)
      if (d.owner === member.name)
        work.push({
          id: b.id + '/' + d.id,
          title: d.name,
          kind: 'Delivery',
          date: d.due,
          end: d.due,
          description: b.status === 'Cancelled' ? 'Cancelled' : d.stage,
          closed: b.status !== 'Confirmed' || d.stage === 'Delivered',
        });
  }
  return work.sort((a, b) => a.date.localeCompare(b.date));
}
export async function thumbnail(value: string) {
  if (!value) return '';
  try {
    const match =
      /^data:image\/(webp|png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
    if (!match || value.includes('\n')) throw Error();
    const img = sharp(Buffer.from(match[2], 'base64'), {
      limitInputPixels: 4000000,
    });
    const meta = await img.metadata();
    if (
      meta.format !== match[1] ||
      !meta.width ||
      !meta.height ||
      meta.width > 4096 ||
      meta.height > 4096 ||
      (meta.pages ?? 1) > 1
    )
      throw Error();
    const bytes = await img
      .rotate()
      .resize(144, 144)
      .webp({ quality: 82 })
      .toBuffer();
    return 'data:image/webp;base64,' + bytes.toString('base64');
  } catch {
    throw new WorkspaceError(422, 'Choose a valid JPEG, PNG or WebP photo.');
  }
}

export function memberRoutes(
  {
    memberCatalogue,
    teamMembers,
    workspaceData,
    users,
    workspaceAudit,
    workAssignments,
  }: StudioCollections,
  client: MongoClient,
  verify: (email: string, password: unknown) => Promise<unknown>,
) {
  const router = Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (
      !hasPermission(
        res.locals.workspaceActor.role,
        req.method === 'GET' ? 'members.read' : 'members.write',
      )
    )
      throw new WorkspaceError(
        403,
        'You do not have access to this member action.',
      );
    next();
  });
  router.use('/catalogue', catalogueRoutes({ memberCatalogue, teamMembers }));
  router.get('/', async (req, res) => {
    const parsed = query.safeParse(req.query);
    if (!parsed.success)
      throw new WorkspaceError(422, 'Invalid directory filters.');
    const {
      page,
      size,
      q,
      role,
      type,
      status,
      availability,
      date: day = today(),
    } = parsed.data;
    const data =
      (
        await workspaceData.findOne(
          { _id: 'studio' },
          {
            projection: {
              'data.settings.team': 1,
              'data.shoots': 1,
              'data.bookings': 1,
            },
          },
        )
      )?.data ?? blankWorkspace();
    // The existing settings roster is bounded to 100. Load thumbnails only for the requested page.
    const profiles = new Map(
      (
        await teamMembers
          .find({}, { projection: { photo: 0, notes: 0 } })
          .toArray()
      ).map((p) => [p._id, p]),
    );
    const reservedIds = new Set(
      await workAssignments.distinct('memberId', {
        status: { $in: ['Confirmed', 'In progress', 'Submitted'] },
        intervals: {
          $elemMatch: {
            report: { $lt: day + 'T24:00' },
            end: { $gt: day + 'T00:00' },
          },
        },
      }),
    );
    const roles = new Set<string>();
    const rows = data.settings.team
      .map((m) => {
        const p = profiles.get(m.id) ?? fromRoster(m);
        [...p.roles, ...p.skills].forEach((r) => roles.add(r));
        const booked =
          reservedIds.has(m.id) ||
          workFor(data, m).some(
            (w) =>
              w.kind === 'Shoot' &&
              !w.closed &&
              w.date &&
              w.date <= day &&
              day <= w.end,
          );
        const ambiguous =
          data.settings.team.filter((n) => key(n.name) === key(m.name)).length >
          1;
        const state = ambiguous
          ? 'Review identity'
          : !p.active
            ? 'Inactive'
            : p.unavailable.some((r) => r.from <= day && day <= r.to)
              ? 'Unavailable'
              : booked
                ? 'Booked'
                : 'Available';
        return {
          id: m.id,
          name: p.name,
          rosterName: m.name,
          type: p.type,
          studioRole: p.studioRole,
          skillLabels: [...new Set([...p.roles, ...p.skills].map(skillLabel))],
          roles: p.roles,
          skills: p.skills,
          phone: p.phone,
          email: p.email,
          active: p.active,
          availability: state,
        };
      })
      .filter(
        (p) =>
          (!q ||
            [
              p.name,
              p.rosterName,
              p.phone,
              p.email,
              ...p.roles,
              ...p.skillLabels,
              p.studioRole || '',
              ...p.skills,
            ].some((v) => key(v).includes(key(q)))) &&
          (!type || p.type === type) &&
          (!role ||
            p.roles.includes(role) ||
            p.skills.includes(role) ||
            p.skillLabels.includes(role)) &&
          (!status || p.active === (status === 'active')) &&
          (!availability || availability === p.availability),
      )
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    const items = rows.slice((page - 1) * size, page * size);
    const photos = new Map(
      (
        await teamMembers
          .find(
            { _id: { $in: items.map((i) => i.id) } },
            { projection: { photo: 1 } },
          )
          .toArray()
      ).map((p) => [p._id, p.photo]),
    );
    res.json({
      items: items.map((p) => ({ ...p, photo: photos.get(p.id) })),
      total: rows.length,
      roles: [...roles].sort(),
      date: day,
    });
  });
  router.get('/:id', async (req, res) => {
    const data = (await workspaceData.findOne({ _id: 'studio' }))?.data;
    const m = data?.settings.team.find((x) => x.id === req.params.id);
    if (!data || !m) throw new WorkspaceError(404, 'Team member not found.');
    const p = (await teamMembers.findOne({ _id: m.id })) ?? fromRoster(m);
    const owner = res.locals.workspaceActor.role === 'owner';
    const account = owner
      ? await users.findOne(
          { memberId: m.id },
          { projection: { emailNormalized: 1, role: 1 } },
        )
      : null;
    const day = today();
    const work = workFor(data, m);
    for (const a of await workAssignments
      .find({ memberId: m.id }, { projection: { history: 0, notes: 0 } })
      .toArray()) {
      if (a.editing)
        work.push({
          id: a._id,
          assignmentId: a._id,
          title: a.project + ' · ' + a.editing.name,
          kind: 'Editing',
          date: a.editing.due,
          end: a.editing.due,
          description:
            a.status +
            ' · ' +
            a.editing.accepted +
            ' / ' +
            a.editing.quantity +
            ' ' +
            a.editing.unit,
          closed: ['Completed', 'Cancelled', 'Replaced'].includes(a.status),
        });
      for (const i of a.intervals)
        work.push({
          id: a._id + '/' + i.eventId,
          assignmentId: a._id,
          reserved: ['Confirmed', 'In progress', 'Submitted'].includes(
            a.status,
          ),
          title: a.project + ' · ' + i.name,
          kind: 'Crew',
          date: i.report.slice(0, 10),
          end: i.allDay
            ? i.end.slice(0, 10)
            : new Date(Date.parse(i.end + ':00Z') - 1)
                .toISOString()
                .slice(0, 10),
          description: [
            a.role,
            a.accepted?.includes(i.eventId) ? 'Completed' : a.status,
            !i.allDay && 'Report ' + i.report.slice(11),
            i.venue,
          ]
            .filter(Boolean)
            .join(' · '),
          closed: ['Completed', 'Replaced', 'Cancelled'].includes(a.status),
        });
    }
    work.sort((a, b) => a.date.localeCompare(b.date));

    res.json({
      id: m.id,
      name: p.name,
      studioRole: p.studioRole,
      skillLabels: [...new Set([...p.roles, ...p.skills].map(skillLabel))],
      roles: p.roles,
      skills: p.skills,
      type: p.type,
      active: p.active,
      joined: p.joined,
      phone: p.phone,
      email: p.email,
      photo: p.photo,
      unavailable: p.unavailable,
      rosterName: m.name,
      work,
      day,
      ambiguous:
        data.settings.team.filter((x) => key(x.name) === key(m.name)).length >
        1,
      ...(owner && {
        revision: p.revision,
        notes: p.notes,
        editorSlot: m.role === 'Editor',
        canEnableEditor: m.role === 'Freelancer',
        account: account && {
          email: account.emailNormalized,
          role: account.role,
        },
      }),
    });
  });
  router.post('/', async (req, res) => {
    const parsed = write.safeParse(req.body);
    if (!parsed.success)
      throw new WorkspaceError(
        422,
        'Check member details, contact information and date ranges.',
      );
    const { revision, photo, editorSlot, ...fields } = parsed.data;
    if (revision) throw new WorkspaceError(409, 'Invalid new member revision.');
    const image = photo ? await thumbnail(photo) : '';
    const id = randomUUID();
    await client.withSession((session) =>
      session.withTransaction(async () => {
        const record = await workspaceData.findOne(
          { _id: 'studio' },
          { session },
        );
        const data = record?.data ?? blankWorkspace();
        const team = data.settings.team;
        if (team.length >= 100)
          throw new WorkspaceError(
            422,
            'The legacy roster supports up to 100 people.',
          );
        const used = [
          ...team.map((x) => x.name),
          ...data.shoots.flatMap((s) => s.crew),
          ...data.bookings.flatMap((b) => [
            ...b.events.flatMap((s) => s.crew),
            ...b.deliverables.map((d) => d.owner),
          ]),
        ];
        const name = used.some((v) => key(v) === key(fields.name))
          ? fields.name.slice(0, 280) + ' · ' + id.slice(0, 8)
          : fields.name;
        team.push({
          id,
          name,
          role: editorSlot ? 'Editor' : 'Freelancer',
          inactive: !fields.active,
          manualOnly: true,
        });
        if (record)
          await workspaceData.updateOne(
            { _id: 'studio' },
            { $set: { 'data.settings.team': team }, $inc: { revision: 1 } },
            { session },
          );
        else
          await workspaceData.insertOne(
            { _id: 'studio', data, revision: 1, replays: [] },
            { session },
          );
        await validateCatalogue(memberCatalogue, session, fields);
        await teamMembers.insertOne(
          { ...fields, _id: id, photo: image, revision: 1 },
          { session },
        );
      }),
    );
    res.status(201).json({ id });
  });
  router.put('/:id', async (req, res) => {
    const parsed = write.safeParse(req.body);
    if (!parsed.success)
      throw new WorkspaceError(
        422,
        'Check the contact details, dates and professional roles.',
      );
    const id = req.params.id;
    const { revision, photo, editorSlot, ...fields } = parsed.data;
    const image = photo === undefined ? undefined : await thumbnail(photo);
    await client.withSession((session) =>
      session.withTransaction(async () => {
        const data = (
          await workspaceData.findOne({ _id: 'studio' }, { session })
        )?.data;
        const m = data?.settings.team.find((x) => x.id === id);
        if (!m || !data) throw new WorkspaceError(404, 'Member not found.');
        const old =
          (await teamMembers.findOne({ _id: id }, { session })) ??
          fromRoster(m);
        if (old.revision !== revision)
          throw new WorkspaceError(
            409,
            'Member changed. Reopen the profile before saving.',
          );
        await validateCatalogue(memberCatalogue, session, fields, old);
        if (editorSlot && m.role !== 'Editor') {
          if (
            m.role !== 'Freelancer' ||
            data.settings.team.filter((x) => key(x.name) === key(m.name))
              .length !== 1
          )
            throw new WorkspaceError(
              422,
              'This historical roster entry cannot be converted to an Editor.',
            );
          m.role = 'Editor';
        }
        const reservations = await workAssignments
          .find(
            {
              memberId: id,
              status: { $in: ['Confirmed', 'In progress', 'Submitted'] },
            },
            { session },
          )
          .toArray();
        if (!fields.active && reservations.some((a) => a.editing))
          throw new WorkspaceError(409, 'Reassign active editing work first.');
        for (const a of reservations)
          for (const i of a.intervals) {
            if (i.end <= today() + 'T00:00') continue;
            if (
              !fields.active ||
              fields.unavailable.some(
                (b) => i.report < b.to + 'T24:00' && b.from + 'T00:00' < i.end,
              )
            )
              throw new WorkspaceError(
                409,
                'Reassign or cancel ' +
                  i.name +
                  ' before changing availability.',
              );
          }
        m.inactive = !fields.active;
        await workspaceData.updateOne(
          { _id: 'studio' },
          {
            $set: { 'data.settings.team': data.settings.team },
            $inc: { revision: 1 },
          },
          { session },
        );
        await teamMembers.replaceOne(
          { _id: id },
          { ...fields, revision: revision + 1, photo: image ?? old.photo },
          { upsert: true, session },
        );
      }),
    );
    res.json({ id });
  });
  // Editor access is managed exclusively by the existing Team & Access flow.
  router.post('/:id/account', async (req, res) => {
    const id = req.params.id;
    const input = z
      .strictObject({
        email: z.email(),
        link: z.boolean(),
        currentPassword: z.string().max(512),
      })
      .safeParse(req.body);
    if (!input.success)
      throw new WorkspaceError(422, 'Select an existing account.');
    const { email, link, currentPassword } = input.data;
    const actor = res.locals.workspaceActor.email;
    await verify(actor, currentPassword);
    try {
      await client.withSession((session) =>
        session.withTransaction(async () => {
          const account = await users.findOne(
            { emailNormalized: email },
            { session },
          );
          const member = await workspaceData.findOne(
            { _id: 'studio', 'data.settings.team.id': id },
            { session },
          );
          if (
            !member ||
            !account ||
            account.role === 'editor' ||
            (link ? !!account.memberId : account.memberId !== id)
          )
            throw new WorkspaceError(
              409,
              'Check the account link. Editor access is managed in Team & Access.',
            );
          await users.updateOne(
            { _id: account._id },
            link ? { $set: { memberId: id } } : { $unset: { memberId: '' } },
            { session },
          );
          await workspaceAudit.insertOne(
            {
              action: 'member.assignment.change',
              actor,
              target: email,
              result: 'success',
              timestamp: new Date(),
            },
            { session },
          );
        }),
      );
    } catch (e) {
      if (e instanceof MongoServerError && e.code === 11000)
        throw new WorkspaceError(
          409,
          'This member already has a linked account.',
        );
      throw e;
    }
    res.status(204).end();
  });
  return router;
}
