import { createHash } from 'node:crypto';
import { Router } from 'express';
import { MongoServerError } from 'mongodb';
import { z } from 'zod';
import { rateLimitRetryAfter, withinLimit } from './authRateLimit.js';
import type { StudioCollections } from './database.js';
import { blankWorkspace } from './workspaceCommands.js';
import { today, uid } from './workspaceModel.js';

const text = (max: number) => z.string().trim().max(max);
const input = z.object({
  requestId: z.uuid(),
  name: text(100).min(1),
  phone: text(30)
    .regex(/^\+?[\d\s()-]{7,29}$/)
    .refine((value) => (value.match(/\d/g)?.length ?? 0) >= 7),
  // Keep the wire and CRM field name used by existing website clients.
  category: text(150),
  city: text(100).min(1),
  date: z.iso.date().or(z.literal('')),
  story: text(150).optional(),
  requirements: text(600),
});

export function websiteEnquiries(
  { workspaceData, limits, pilotWriter }: StudioCollections,
  portfolioOrigin: string,
) {
  const router = Router();
  router.post('/', async (req, res) => {
    if (req.get('Origin') !== portfolioOrigin || !req.is('application/json')) {
      res
        .status(403)
        .json({ message: 'Submit your enquiry from the public portfolio.' });
      return;
    }
    const parsed = input.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({
        message:
          'Check your name, phone number, location and enquiry details, then try again.',
      });
      return;
    }
    if (!(await withinLimit(limits, `website-enquiry:${req.ip}`, 20))) {
      res.set('Retry-After', rateLimitRetryAfter()).status(429).json({
        message:
          'Too many submissions. Please wait a few minutes and try again.',
      });
      return;
    }
    const { requestId, name, phone, ...shoot } = parsed.data;
    const actor = 'website';
    const digest = createHash('sha256')
      .update(JSON.stringify(parsed.data))
      .digest('hex');
    const clientId = uid();
    const id = uid();
    const client = { id: clientId, name, phone, couple: '', address: '' };
    const enquiry = {
      id,
      clientId,
      source: 'Website',
      followup: today(),
      shoot,
      request: [
        shoot.category,
        shoot.city,
        shoot.date,
        shoot.story,
        shoot.requirements,
      ]
        .filter(Boolean)
        .join(' · '),
    };
    if (pilotWriter) {
      const result = await pilotWriter.intake(
        pilotWriter.epoch,
        requestId,
        digest,
        client,
        enquiry,
      );
      res.status(result.replayed ? 200 : 201).json({ submitted: true });
      return;
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      const before = await workspaceData.findOne({ _id: 'studio' });
      const replay = before?.replays.find(
        (item) => item.requestId === requestId,
      );
      if (replay) {
        if (replay.actor !== actor || replay.digest !== digest) {
          res.status(409).json({
            message:
              'This submission was already used with different details. Reload the form to submit a new enquiry.',
          });
          return;
        }
        res.json({ submitted: true });
        return;
      }
      const data = before?.data ?? blankWorkspace();
      data.clients.push(client);
      data.leads.push(enquiry);
      try {
        const saved = await workspaceData.updateOne(
          { _id: 'studio', revision: before?.revision ?? 0 },
          {
            $set: { data },
            $inc: { revision: 1 },
            $push: {
              replays: { actor, digest, requestId, result: { id, clientId } },
            },
          },
          { upsert: !before },
        );
        if (saved.matchedCount || saved.upsertedCount) {
          res.status(201).json({ submitted: true });
          return;
        }
      } catch (error) {
        if (!(error instanceof MongoServerError) || error.code !== 11000)
          throw error;
      }
    }
    res.status(503).json({
      message: 'Your enquiry could not be confirmed. Please try again.',
    });
  });
  return router;
}
