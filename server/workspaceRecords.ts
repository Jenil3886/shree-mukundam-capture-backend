import { createHash } from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import { MongoServerError, type Collection } from 'mongodb';
import { z } from 'zod';
import {
  applyCommand,
  blankWorkspace,
  commandSchema,
  viewFor,
  WorkspaceError,
  type Actor,
  type CommandResult,
} from './workspaceCommands.js';
import {
  hashPassword,
  isValidEmail,
  normalizeEmail,
  passwordPolicy,
} from './password.js';
import type { StudioCollections } from './database.js';
import {
  studioBrand,
  studioContactText,
  type StudioData,
} from './workspaceModel.js';

type Replay = {
  requestId: string;
  digest: string;
  actor: string;
  result: CommandResult;
};
export type WorkspaceDocument = {
  _id: 'studio';
  revision: number;
  data: StudioData;
  replays: Replay[];
};
type Identity = Actor & { email: string };

const commandRequest = z.object({
  requestId: z.uuid(),
  revision: z.number().int().nonnegative(),
  command: commandSchema,
});
const editorRequest = z.object({
  memberId: z.uuid(),
  email: z.string().max(254).transform(normalizeEmail).refine(isValidEmail),
  password: z.string().refine(passwordPolicy),
});

export function workspaceRecords({
  workspaceData,
  workspaceAccounts,
  workspaceSessions,
}: StudioCollections) {
  const router = Router();

  async function getData(): Promise<WorkspaceDocument> {
    const found = await workspaceData.findOne({ _id: 'studio' });
    if (
      found &&
      /^Shree Mukundam(?: Capture| Studio)?$/i.test(
        found.data.settings.name.trim(),
      )
    ) {
      const migrated = await workspaceData.findOneAndUpdate(
        { _id: 'studio', revision: found.revision },
        {
          $set: {
            'data.settings.name': studioBrand.name,
            'data.settings.contacts': studioContactText,
          },
          $inc: { revision: 1 },
        },
        { returnDocument: 'after' },
      );
      return migrated ?? (await getData());
    }
    return (
      found ?? {
        _id: 'studio' as const,
        revision: 0,
        data: blankWorkspace(),
        replays: [],
      }
    );
  }

  const onlyOwner: RequestHandler = (_req, res, next) => {
    if (res.locals.workspaceActor?.role !== 'owner') {
      res
        .status(403)
        .json({ message: 'This action requires Studio Owner access.' });
      return;
    }
    next();
  };

  // One conditional update commits each command and its replay receipt together.
  async function commit(
    records: Collection<WorkspaceDocument>,
    body: z.infer<typeof commandRequest>,
    actor: Identity,
  ) {
    const before = await getData();
    const digest = createHash('sha256')
      .update(JSON.stringify(body.command))
      .digest('hex');
    const replay = before.replays.find(
      (item) => item.requestId === body.requestId,
    );
    if (replay) {
      if (replay.digest !== digest || replay.actor !== actor.email)
        throw new WorkspaceError(
          409,
          'This request ID was already used for a different action.',
        );
      return {
        revision: before.revision,
        data: viewFor(before.data, actor),
        result: replay.result,
      };
    }
    if (before.revision !== body.revision)
      throw new WorkspaceError(
        409,
        'Another change was saved. Your form input is still here. Review the updated record and try again.',
      );
    const { data, result } = applyCommand(before.data, body.command, actor);
    const entry = {
      requestId: body.requestId,
      digest,
      actor: actor.email,
      result,
    };
    let after: WorkspaceDocument | null;
    try {
      after = await records.findOneAndUpdate(
        { _id: 'studio', revision: before.revision },
        { $set: { data }, $inc: { revision: 1 }, $push: { replays: entry } },
        { upsert: before.revision === 0, returnDocument: 'after' },
      );
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== 11000)
        throw error;
      after = null;
    }
    if (!after) {
      const latest = await getData();
      const committed = latest.replays.find(
        (item) => item.requestId === body.requestId,
      );
      if (committed?.digest === digest && committed.actor === actor.email)
        return {
          revision: latest.revision,
          data: viewFor(latest.data, actor),
          result: committed.result,
        };
      throw new WorkspaceError(
        409,
        'Another change was saved. Review the updated record and try again.',
      );
    }
    return {
      revision: after.revision,
      data: viewFor(after.data, actor),
      result,
    };
  }

  router.get('/records', async (_req, res) => {
    const { data, revision } = await getData();
    res.json({
      revision,
      data: viewFor(data, res.locals.workspaceActor as Identity),
    });
  });
  router.post('/commands', async (req, res) => {
    const body = commandRequest.safeParse(req.body);
    if (!body.success) {
      const issue = body.error.issues[0];
      res.status(422).json({
        message: `Check ${issue?.path.join('.') || 'the form'}: ${issue?.message || 'invalid value'}.`,
      });
      return;
    }
    res.json(
      await commit(
        workspaceData,
        body.data,
        res.locals.workspaceActor as Identity,
      ),
    );
  });
  router.get('/documents/:id', onlyOwner, async (req, res) => {
    const { data } = await getData();
    const document = data.documents.find((d) => d.id === req.params.id);
    if (!document) {
      res.status(404).json({ message: 'Document not found.' });
      return;
    }
    res.json(document);
  });
  router.get('/editors', onlyOwner, async (_req, res) => {
    const items = await workspaceAccounts
      .find({ role: 'editor' }, { projection: { _id: 1, memberId: 1 } })
      .toArray();
    res.json(
      items.map((item) => ({ email: item._id, memberId: item.memberId })),
    );
  });
  router.post('/editors', onlyOwner, async (req, res) => {
    const parsed = editorRequest.safeParse(req.body);
    if (!parsed.success)
      throw new WorkspaceError(
        422,
        'Choose an Editor, enter a valid email and use a password of at least 12 characters (up to 256 UTF-8 bytes).',
      );
    const { email, password, memberId } = parsed.data;
    const { data } = await getData();
    if (
      !data.settings.team.some(
        (item) => item.id === memberId && item.role === 'Editor',
      )
    )
      throw new WorkspaceError(422, 'Save the team member as an Editor first.');
    const passwordHash = await hashPassword(password);
    try {
      await workspaceAccounts.insertOne({
        _id: email,
        passwordHash,
        memberId,
        role: 'editor',
        revision: 1,
        createdAt: new Date(),
      });
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000)
        throw new WorkspaceError(
          409,
          'This email or team member already has Studio access. Revoke the editor account first to replace it.',
        );
      throw error;
    }
    res.status(201).json({ email, memberId });
  });
  router.post('/editors/revoke', onlyOwner, async (req, res) => {
    const email =
      typeof req.body?.email === 'string' ? normalizeEmail(req.body.email) : '';
    if (!isValidEmail(email))
      throw new WorkspaceError(422, 'Enter a valid email.');
    await workspaceAccounts.deleteOne({ _id: email, role: 'editor' });
    // Session checks also require the account to still exist.
    await workspaceSessions.deleteMany({ email, role: 'editor' });
    res.status(204).end();
  });
  router.use(
    (
      error: unknown,
      _req: unknown,
      res: import('express').Response,
      next: import('express').NextFunction,
    ) => {
      if (!(error instanceof WorkspaceError)) {
        next(error);
        return;
      }
      res.status(error.status).json({ message: error.message });
    },
  );
  return router;
}
