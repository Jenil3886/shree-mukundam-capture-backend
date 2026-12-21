import { Router } from 'express';
import { MongoServerError, type ClientSession } from 'mongodb';
import { z } from 'zod';
import type { StudioCollections } from './database.js';
import { WorkspaceError } from './workspaceCommands.js';

const clean = (value: string) => value.trim().replace(/\s+/gu, ' ');
const key = (value: string) => clean(value).toLowerCase();
const input = z.strictObject({
  kind: z.enum(['role', 'skill']),
  label: z
    .string()
    .max(256)
    .transform(clean)
    .pipe(
      z
        .string()
        .min(1)
        .max(64)
        .regex(/^[^\p{Cc}]+$/u),
    ),
});
type Entry = z.infer<typeof input>;
export type CatalogueRecord = Entry & { _id: string; archived: boolean };
type Option = Entry & {
  profession?: string;
  archived?: boolean;
  custom?: boolean;
};
const id = (item: Entry) => item.kind + ':' + key(item.label);
const defaults: Option[] = [
  ...[
    'Owner',
    'Co-owner',
    'Manager',
    'Team Lead',
    'Employee',
    'Assistant',
    'Intern',
  ].map((label) => ({ kind: 'role' as const, label })),
  ...['Photography', 'Studio Management', 'Lighting'].map((label) => ({
    kind: 'skill' as const,
    label,
  })),
  ...Object.entries({
    'Traditional Photographer': 'Traditional Photography',
    'Candid Photographer': 'Candid Photography',
    'Traditional Videographer': 'Traditional Videography',
    Cinematographer: 'Cinematography',
    'Drone Operator': 'Drone Operation',
    'Photo Editor': 'Photo Editing',
    'Video Editor': 'Video Editing',
    'Album Designer': 'Album Designing',
    Assistant: 'Assistant',
    'Photography Assistant': 'Photography Assistant',
  }).map(([profession, label]) => ({
    kind: 'skill' as const,
    profession,
    label,
  })),
];
const aliases = new Map(
  defaults
    .filter((o) => o.profession)
    .map((o) => [key(o.profession!), o.label]),
);
export function skillLabel(value: string) {
  return aliases.get(key(value)) ?? value;
}

type Stores = Pick<StudioCollections, 'memberCatalogue' | 'teamMembers'>;
export function catalogueRoutes({ memberCatalogue, teamMembers }: Stores) {
  const router = Router();
  async function options() {
    const items = new Map(defaults.map((o) => [id(o), o]));
    for (const { _id, ...entry } of await memberCatalogue.find().toArray())
      items.set(_id, { ...entry, custom: true });
    // Existing tags stay in their original storage lanes. Expose them for reuse without rewriting profiles.
    for await (const p of teamMembers.find(
      {},
      { projection: { roles: 1, skills: 1 } },
    )) {
      for (const tag of [...p.roles, ...p.skills]) {
        const item: Option = {
          kind: 'skill',
          label: clean(skillLabel(tag)),
          profession: p.roles.includes(tag) ? tag : undefined,
        };
        if (!items.has(id(item))) items.set(id(item), item);
      }
    }
    return items;
  }
  router.get('/', async (_req, res) => {
    res.json([...(await options()).values()]);
  });
  router.post('/', async (req, res) => {
    const data = input.safeParse(req.body);
    if (!data.success)
      throw new WorkspaceError(422, 'Enter a name of up to 64 characters.');
    const entry = data.data;
    const duplicate = new WorkspaceError(
      409,
      'This option already exists. Search the catalogue or restore it.',
    );
    if (
      (entry.kind === 'skill' && aliases.has(key(entry.label))) ||
      (await options()).has(id(entry))
    )
      throw duplicate;
    try {
      await memberCatalogue.insertOne({
        _id: id(entry),
        ...entry,
        archived: false,
      });
    } catch (e) {
      if (e instanceof MongoServerError && e.code === 11000) throw duplicate;
      throw e;
    }
    res.status(201).json({ ...entry, custom: true, archived: false });
  });
  router.put('/', async (req, res) => {
    const data = input.extend({ archived: z.boolean() }).safeParse(req.body);
    if (!data.success)
      throw new WorkspaceError(422, 'Invalid catalogue entry.');
    const result = await memberCatalogue.updateOne(
      { _id: id(data.data) },
      { $set: { archived: data.data.archived } },
    );
    if (!result.matchedCount)
      throw new WorkspaceError(404, 'Custom entry not found.');
    res.status(204).end();
  });
  return router;
}

type Fields = Pick<
  import('./teamMembers.js').Profile,
  'studioRole' | 'roles' | 'skills'
>;
export async function validateCatalogue(
  store: Stores['memberCatalogue'],
  session: ClientSession,
  fields: Fields,
  old?: Fields,
) {
  const role = fields.studioRole ?? old?.studioRole ?? '';
  fields.studioRole = role;
  if (
    role &&
    role !== old?.studioRole &&
    !defaults.some((o) => o.kind === 'role' && o.label === role) &&
    !(await store.findOne(
      { _id: id({ kind: 'role', label: role }), label: role, archived: false },
      { session },
    ))
  )
    throw new WorkspaceError(422, 'Choose an available studio role.');
  const added = ['roles', 'skills'] as const;
  const ids = added.flatMap((field) =>
    fields[field]
      .filter((tag) => !old?.[field].includes(tag))
      .map((label) => id({ kind: 'skill', label })),
  );
  if (
    ids.length &&
    (await store.findOne({ _id: { $in: ids }, archived: true }, { session }))
  )
    throw new WorkspaceError(
      422,
      'Restore archived skills before assigning them.',
    );
}
