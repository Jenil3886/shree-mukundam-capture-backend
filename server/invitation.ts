import { canInvite } from './permissions.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { MongoClient } from 'mongodb';
import type { StudioCollections, WorkspaceInvitation } from './database.js';
import { normalizeEmail, isValidEmail } from './password.js';
import type { WorkspaceAccessOptions } from './workspaceAccess.js';
import { errorDetails, serviceLog } from './serviceLog.js';
import { WorkspaceError } from './workspaceCommands.js';

export function studioEmail(subject: string, text: string) {
  const escape = (v: string) =>
    v
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;');
  const body = text
    .split('\n')
    .map((line) =>
      /^https?:\/\/[^\s]+#token=[\w-]+$/.test(line)
        ? '<a style="display:inline-block;padding:14px;background:#ecc68a;color:#201b16;text-decoration:none" href="' +
          escape(line) +
          '">' +
          (line.includes('reset-password')
            ? 'Reset password'
            : 'Set up password') +
          '</a>'
        : escape(line),
    )
    .join('<br>');
  return (
    '<div style="max-width:520px;margin:auto;background:#faf6ef;color:#31271e;font:16px/1.6 Arial;padding:28px"><strong style="letter-spacing:3px;color:#805318">SHREE CAPTURE</strong><h2>' +
    escape(subject) +
    '</h2>' +
    body +
    '</div>'
  );
}

export async function securityNotice(
  mail: WorkspaceAccessOptions['mail'],
  email: string,
  action: string,
) {
  if (!mail) return;
  await mail
    .send(
      email,
      'Shree Capture Studio · ' + action,
      action +
        '. If you did not expect this change, contact the Studio Owner immediately. Never share your password or setup link.',
    )
    .catch((error: unknown) =>
      serviceLog('warn', 'email.security-notice.failure', errorDetails(error)),
    );
}

type Options = WorkspaceAccessOptions & { studioOrigin?: string };
export async function issueInvitation(
  c: StudioCollections,
  client: MongoClient,
  access: Options,
  input: {
    email: string;
    role: WorkspaceInvitation['role'];
    actor: string;
    name?: string;
    memberId?: string;
    resend?: string;
    bootstrap?: boolean;
    revision?: number;
  },
) {
  const { role, actor, bootstrap, resend } = input;
  const email = normalizeEmail(input.email);
  if (!isValidEmail(email))
    throw new WorkspaceError(422, 'Enter a valid email.');
  if (!access.mail || !access.studioOrigin)
    throw new WorkspaceError(503, 'Configure Studio email delivery first.');
  const token = randomBytes(32).toString('base64url');
  const id = randomUUID();
  const pending = await client.withSession((session) =>
    session.withTransaction(
      async () => {
        await c.workspaceAccessLocks.updateOne(
          { _id: 'owner-bootstrap' },
          { $inc: { revision: 1 } },
          { session },
        );
        const now = new Date();
        const prior = await c.workspaceInvitations.findOne(
          { email, status: 'pending' },
          { session },
        );
        if (bootstrap) {
          if (await c.users.findOne({}, { session })) return;
          const first = await c.workspaceInvitations.findOne(
            { bootstrap: true },
            { session, sort: { createdAt: 1 } },
          );
          if (
            first &&
            (first.email !== email ||
              !prior?.bootstrap ||
              (prior.delivery === 'sent' && prior.expiresAt > now) ||
              (prior.attempts ?? 0) >= 3 ||
              now.getTime() - prior.createdAt.getTime() < 60000)
          )
            return;
          if (
            !first &&
            ((await c.workspaceData.findOne({}, { session })) ||
              (await c.teamMembers.findOne({}, { session })) ||
              (await c.workspaceInvitations.findOne({}, { session })))
          )
            return;
        } else {
          const admin = await c.users.findOne(
            {
              _id: actor,
              revision: input.revision,
              status: { $nin: ['suspended', 'deactivated'] },
            },
            { session },
          );
          if (!admin || !canInvite(admin.role, role, admin.inviteAdmins))
            throw new WorkspaceError(403, 'You cannot invite this role.');
          if (resend) {
            const previous = await c.workspaceInvitations.findOne(
              {
                _id: resend,
                email,
                role,
                status: { $in: ['expired', 'pending'] },
              },
              { session },
            );
            if (!previous || (prior && prior._id !== resend))
              throw new WorkspaceError(409, 'Invitation is no longer current.');
            await c.workspaceInvitations.updateOne(
              { _id: resend },
              { $set: { status: 'revoked' } },
              { session },
            );
          } else if (prior && prior.expiresAt > now)
            throw new WorkspaceError(
              409,
              'Invitation already pending. Use Resend Invitation.',
            );
        }
        if (prior)
          await c.workspaceInvitations.updateOne(
            { _id: prior._id },
            {
              $set: { status: prior.expiresAt <= now ? 'expired' : 'revoked' },
            },
            { session },
          );
        if (await c.users.findOne({ emailNormalized: email }, { session }))
          throw new WorkspaceError(
            409,
            'An account already exists for this email.',
          );
        let memberId = input.memberId;
        if (role === 'editor') {
          const matches = await c.teamMembers
            .find(
              { email },
              { session, collation: { locale: 'en', strength: 2 } },
            )
            .limit(2)
            .toArray();
          if (matches.length > 1 || matches[0]?.active === false)
            throw new WorkspaceError(
              409,
              'Resolve duplicate team emails before inviting.',
            );
          // A delegated invite cannot select a different employee or inherit a stale email mapping.
          if (memberId && matches[0]?._id !== memberId)
            throw new WorkspaceError(
              409,
              'Team email changed. Cancel and invite the new address.',
            );
          memberId = matches[0]?._id;
          if (memberId) {
            const roster = await c.workspaceData.findOne(
              { _id: 'studio' },
              { session },
            );
            if (
              !roster?.data.settings.team.some(
                (m) => m.id === memberId && !m.inactive,
              ) ||
              (await c.users.findOne({ memberId }, { session })) ||
              (await c.workspaceInvitations.findOne(
                { memberId, status: 'pending', expiresAt: { $gt: now } },
                { session },
              ))
            )
              throw new WorkspaceError(
                409,
                'Review this team member’s existing access.',
              );
          }
        }
        const doc: WorkspaceInvitation = {
          _id: id,
          tokenHash: createHash('sha256').update(token).digest('hex'),
          email,
          role,
          name: input.name || email.split('@')[0],
          invitedBy: actor,
          createdAt: now,
          expiresAt: new Date(now.getTime() + 86400000),
          status: 'pending',
          workspace: 'studio',
          purpose: 'invite',
          delivery: 'sending',
          ...(memberId && { memberId }),
          ...(bootstrap && {
            bootstrap: true,
            attempts: (prior?.attempts ?? 0) + 1,
          }),
        };
        await c.workspaceInvitations.insertOne(doc, { session });
        await c.workspaceAudit.insertOne(
          {
            action: bootstrap
              ? 'owner.initialize'
              : resend
                ? 'invitation.resend'
                : 'invitation.create',
            actor,
            target: email,
            timestamp: now,
            result: 'success',
          },
          { session },
        );
        return doc;
      },
      { writeConcern: { w: 'majority' }, readConcern: { level: 'snapshot' } },
    ),
  );
  if (!pending) return;
  const link = new URL('/studio/invitations/accept', access.studioOrigin);
  link.hash = 'token=' + token;
  const title = bootstrap
    ? 'Set up your Studio Owner account'
    : 'Invitation to Shree Capture Studio';
  const label = {
    owner: 'Owner',
    manager: 'Admin',
    editor: 'Team Member',
    'portfolio-editor': 'Portfolio Editor',
  }[role];
  let sent: boolean;
  try {
    await access.mail.send(
      email,
      title,
      'You are invited to Shree Capture Studio as ' +
        label +
        '. Choose your password to activate your account.\n\n' +
        link.href +
        '\n\nThis private link expires in 24 hours and works once. If unexpected, ignore it.',
    );
    sent = true;
  } catch {
    sent = false;
  }
  await c.workspaceInvitations.updateOne(
    { _id: id },
    { $set: { delivery: sent ? 'sent' : 'failed' } },
  );
  await c.workspaceAudit.insertOne({
    actor,
    target: email,
    timestamp: new Date(),
    action: 'invitation.delivery',
    result: sent ? 'success' : 'failure',
  });
  if (!sent && !bootstrap)
    throw new WorkspaceError(
      503,
      'Delivery failed. Use Resend Invitation to retry.',
    );
  return { id, email, role, status: 'pending', expiresAt: pending.expiresAt };
}
