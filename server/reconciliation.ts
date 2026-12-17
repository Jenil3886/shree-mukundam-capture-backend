import { Router } from 'express';
import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import type { StudioCollections } from './database.js';
import { canonical, checksum } from './quotationContent.js';
import { validatePdf, type QuotationRuntime } from './quotationArtifacts.js';
import { validateScope } from './structuredEstimate.js';
import { WorkspaceError } from './workspaceCommands.js';

type Approval = {
  _id: string;
  sourceHash: string;
  fingerprint: string;
  actor: string;
  reference: string;
  timestamp: Date;
};
export const approvals = (db: Db) =>
  db.collection<Approval>('historicalApprovals');
export const binding = (
  key: string,
  sourceHash: string,
  content: string,
  pdf: string,
  evidence: unknown,
) =>
  checksum(
    canonical({
      key,
      sourceHash,
      content,
      pdf,
      evidence: JSON.stringify(evidence),
    }),
  );
export function reconciliation(
  db: Db,
  c: StudioCollections,
  runtime: QuotationRuntime,
) {
  const router = Router();
  router.use((_, res, next) => {
    if (res.locals.workspaceActor?.role !== 'owner')
      throw new WorkspaceError(403, 'Owner access required.');
    next();
  });
  async function review(
    key: string,
    session?: ClientSession,
    checkedPdf?: string,
  ) {
    const opt = { session };
    const issue = await c.quoteIssues.findOne({ _id: key }, opt);
    if (!issue || issue.sourceHash)
      throw new WorkspaceError(409, 'No missing binding for this issue.');
    const source = await c.estimateVersions.findOne({ _id: key }, opt);
    const proof = await c.quoteEvidence.findOne({ _id: issue.quoteId }, opt);
    const control = await c.quoteControls.findOne({ _id: issue.quoteId }, opt);
    const pdf = await c.quoteArtifacts.findOne({ _id: key }, opt);
    const reasons: string[] = [];
    let sourceHash = '';
    try {
      if (
        !source ||
        source.quoteId !== issue.quoteId ||
        source.version !== issue.version ||
        source.number !== issue.content.number ||
        source.client.name !== issue.content.client.name ||
        canonical(validateScope(source.estimate)) !==
          canonical(source.totals) ||
        source.totals.totalPaise !== issue.content.pricing.totalPaise
      )
        throw Error();
      sourceHash = checksum(
        canonical({
          estimate: source.estimate,
          client: source.client,
          totals: source.totals,
        }),
      );
    } catch {
      reasons.push('Missing or inconsistent saved revision');
    }
    if (
      issue.state !== 'accepted' ||
      control?.accepted !== key ||
      proof?.issue !== key ||
      proof.version !== issue.version ||
      proof.checksum !== issue.checksum ||
      proof.terms !== issue.content.acknowledgement ||
      !proof.identity ||
      !proof.method ||
      !proof.actor ||
      !proof.operationId ||
      !(proof.acceptedAt instanceof Date) ||
      proof.acceptedAt < new Date(issue.content.issuedAt) ||
      proof.acceptedAt >= new Date(issue.content.expiresAt) ||
      issue.content.revision !== issue.version ||
      checksum(canonical(issue.content)) !== issue.checksum
    )
      reasons.push('Acceptance or content cannot be verified');
    try {
      if (
        !pdf?.checksum ||
        pdf.state !== 'ready' ||
        !pdf.objectVersion ||
        pdf.checksum !== proof?.pdfChecksum
      )
        throw Error();
      if (session) {
        if (
          checkedPdf !==
          checksum(
            canonical([
              pdf.key,
              pdf.objectVersion,
              pdf.checksum,
              pdf.byteCount,
            ]),
          )
        )
          throw Error();
      } else {
        const bytes = await runtime.storage.read(pdf.key, pdf.objectVersion);
        validatePdf(bytes, pdf.checksum);
        if (bytes.length !== pdf.byteCount) throw Error();
      }
    } catch {
      reasons.push('Original PDF unavailable or inconsistent');
    }
    const fingerprint = binding(
      key,
      sourceHash,
      issue.checksum,
      pdf?.checksum ?? '',
      proof,
    );
    // This manifest is supplied OFFLINE by the custodian from independently verified records.
    // Never generate or enroll a trusted digest from the same database being inspected.
    if (runtime.historicalManifest?.get(key) !== fingerprint)
      reasons.push('Independent archive attestation missing or different');
    const prior = await approvals(db).findOne({ _id: key }, opt);
    if (prior && prior.fingerprint !== fingerprint)
      reasons.push('Approved record changed');
    return {
      key,
      number: issue.content.number,
      reasons,
      approved: !!prior && !reasons.length,
      fingerprint,
      sourceHash,
      pdf: checksum(
        canonical([
          pdf?.key,
          pdf?.objectVersion,
          pdf?.checksum,
          pdf?.byteCount,
        ]),
      ),
    };
  }
  router.get('/', async (req, res) => {
    const cursor = typeof req.query.after === 'string' ? req.query.after : '';
    const rows = await c.quoteIssues
      .find(
        { sourceHash: { $exists: false }, _id: { $gt: cursor } },
        { projection: { _id: 1 } },
      )
      .sort({ _id: 1 })
      .limit(21)
      .toArray();
    const items = [];
    for (const row of rows.slice(0, 20)) {
      const { key, number, reasons, approved, fingerprint } = await review(
        row._id,
      );
      items.push({ key, number, reasons, approved, fingerprint });
    }
    res.json({ items, next: rows.length > 20 ? rows[19]._id : null });
  });
  router.post('/', async (req, res) => {
    const parsed = z
      .strictObject({
        key: z.string().regex(/^[a-f0-9-]{36}:\d+$/i),
        fingerprint: z.string().length(64),
        reference: z.string().trim().min(1).max(300),
        decision: z.enum(['approve', 'defer']),
      })
      .safeParse(req.body);
    if (!parsed.success)
      throw new WorkspaceError(422, 'Supply a review reference.');
    const { key, fingerprint, reference, decision } = parsed.data;
    const before = await review(key);
    await db.client.withSession((session) =>
      session.withTransaction(async () => {
        const current = await review(key, session, before.pdf);
        if (
          current.fingerprint !== fingerprint ||
          current.approved ||
          (decision === 'approve' && current.reasons.length)
        )
          throw new WorkspaceError(
            409,
            'Review evidence first. Conversion remains protected.',
          );
        const timestamp = new Date(),
          actor = String(res.locals.workspaceActor.email);
        if (decision === 'approve')
          await approvals(db).insertOne(
            {
              _id: key,
              sourceHash: current.sourceHash,
              fingerprint,
              actor,
              reference,
              timestamp,
            },
            { session },
          );
        await db
          .collection('historicalReviews')
          .insertOne(
            {
              key,
              actor,
              reference,
              timestamp,
              decision,
              fingerprint,
              reasons: current.reasons,
            },
            { session },
          );
        await c.workspaceAudit.insertOne(
          {
            action: 'historical.' + decision,
            target: key,
            actor,
            category: 'business',
            result: 'success',
            timestamp,
          },
          { session },
        );
      }),
    );
    res.json({ decision });
  });
  return router;
}
