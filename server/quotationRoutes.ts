import { pdfAttachment } from './documentNames.js';
import express, {
  Router,
  type ErrorRequestHandler,
  type RequestHandler,
  type Response,
} from 'express';
import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import {
  checksum,
  configurationSchema,
  issueInput,
} from './quotationContent.js';
import {
  quotationBody,
  quotationCss,
  documentHtml,
  portalCss,
  portalHtml,
  portalScript,
} from './quotationView.js';
import {
  quotationFontCss,
  type QuotationRuntime,
} from './quotationArtifacts.js';
import type { Actor, QuotationService } from './quotationService.js';
import type { StudioCollections } from './database.js';
import { WorkspaceError } from './workspaceCommands.js';
import { rateLimitRetryAfter, withinLimit } from './authRateLimit.js';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const key = z.strictObject({ quoteId: z.uuid(), version: z.int().positive() });
function parse<T extends z.ZodType>(schema: T, data: unknown): z.output<T> {
  const checked = schema.safeParse(data);
  if (!checked.success)
    throw new WorkspaceError(422, 'Check the quotation fields and try again.');
  return checked.data;
}
const setPrivate: RequestHandler = (_req, res, next) => {
  res.set({
    'Cache-Control': 'private, no-store, max-age=0',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  });
  next();
};
const publicErrors: ErrorRequestHandler = (error, _req, res, _next) => {
  if (res.headersSent) {
    _next(error);
    return;
  }
  if (error instanceof WorkspaceError)
    res.status(error.status).json({ message: error.message });
  else if (error?.status === 400 || error?.status === 413)
    res.status(error.status).json({ message: 'Invalid request.' });
  else
    res
      .status(503)
      .json({ message: 'The quotation is temporarily unavailable.' });
};
const file = (
  res: Response,
  result: { bytes: Buffer; checksum: string; filename: string },
) => {
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': pdfAttachment(result.filename),
    'X-Artifact-SHA256': result.checksum,
  });
  res.send(result.bytes);
};

export function staffQuotationRoutes(
  service: QuotationService,
  runtime: QuotationRuntime,
) {
  const router = Router();
  const actor = (res: Response) => res.locals.workspaceActor as Actor;
  router.use(setPrivate);
  router.use((_req, res, next) => {
    if (!['owner', 'manager'].includes(actor(res)?.role))
      throw new WorkspaceError(403, 'Studio quotation access is required.');
    next();
  });
  router.get('/status', (_req, res) => res.json({ enabled: true }));
  router.get('/states', async (_req, res) => res.json(await service.states()));
  router.get('/settings', async (_req, res) => {
    if (actor(res).role !== 'owner')
      throw new WorkspaceError(403, 'Studio Owner access is required.');
    res.json(await service.settings());
  });
  router.post('/settings', async (req, res) => {
    const { revision, value } = parse(
      z.strictObject({
        revision: z.int().nonnegative(),
        value: configurationSchema,
      }),
      req.body,
    );
    res.json(await service.saveSettings(actor(res), revision, value));
  });
  router.post('/preview', async (req, res) => {
    const preview = await service.preview(
      actor(res),
      parse(issueInput, req.body),
    );
    const fonts = runtime.fonts ? await quotationFontCss(runtime.fonts) : '';
    res.json({
      ...preview,
      previewHtml: documentHtml(
        preview,
        '/quotation/logo.png',
        fonts + quotationCss,
      ),
    });
  });
  router.post('/issue', async (req, res) => {
    res.json(await service.issue(actor(res), parse(issueInput, req.body)));
  });
  router.post('/share', async (req, res) => {
    const data = parse(key.extend({ readOnly: z.boolean() }), req.body);
    res.json(
      await service.share(
        actor(res),
        data.quoteId,
        data.version,
        data.readOnly,
      ),
    );
  });
  router.post('/action', async (req, res) => {
    const data = parse(
      key.extend({ action: z.enum(['retry', 'revoke', 'sent', 'repair']) }),
      req.body,
    );
    await service.staffAction(
      actor(res),
      data.quoteId,
      data.version,
      data.action,
    );
    res.json({ saved: true });
  });
  router.post('/offline', async (req, res) => {
    const data = parse(
      key.extend({
        requestId: z.uuid(),
        identity: z.string().trim().min(1).max(160),
        method: z.enum(['in-person', 'whatsapp', 'email']),
        acceptedAt: z.iso.datetime(),
        reference: z.string().trim().min(1).max(500),
        reason: z.string().trim().min(1).max(500),
        checksum: hash,
      }),
      req.body,
    );
    res.json(await service.offline(actor(res), data));
  });
  router.get('/:id/:version/pdf', async (req, res) => {
    const data = parse(key, {
      quoteId: req.params.id,
      version: Number(req.params.version),
    });
    file(res, await service.archive(actor(res), data.quoteId, data.version));
  });
  router.get('/:id', async (req, res) =>
    res.json(await service.detail(actor(res), parse(z.uuid(), req.params.id))),
  );
  return router;
}

const decisionSchema = z.strictObject({
  requestId: z.uuid(),
  message: z
    .string()
    .trim()
    .max(1200)
    .refine((value) =>
      Array.from(value).every(
        (char) => char >= ' ' || ['\t', '\r', '\n'].includes(char),
      ),
    ),
});
export function publicQuotationRoutes(
  service: QuotationService,
  c: StudioCollections,
  runtime: QuotationRuntime,
) {
  const router = Router();
  router.use(
    ['/quotation', '/api/quotation'],
    setPrivate,
    (_req, res, next) => {
      res.set(
        'Content-Security-Policy',
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      );
      next();
    },
  );
  router.get('/quotation', (_req, res) => res.type('html').send(portalHtml));
  router.get('/quotation/style.css', (_req, res) => {
    const fonts = runtime.fonts
      ? [
          ['Editorial', 'serif'],
          ['Studio', 'sans'],
          ...(runtime.fonts.gujarati ? [['Gujarati', 'gujarati']] : []),
        ]
          .map(
            ([family, key]) =>
              '@font-face{font-family:' +
              family +
              ';src:url("/quotation/font/' +
              key +
              '") format("woff2");font-display:swap}',
          )
          .join('')
      : '';
    res.type('css').send(fonts + portalCss);
  });
  router.get('/quotation/font/:kind', async (req, res) => {
    const kind = req.params.kind;
    const path =
      kind === 'serif' || kind === 'sans' || kind === 'gujarati'
        ? runtime.fonts?.[kind]
        : undefined;
    if (!path) {
      res.sendStatus(404);
      return;
    }
    res.type('font/woff2').send(await readFile(path));
  });
  router.get('/quotation/client.js', (_req, res) =>
    res.type('application/javascript').send(portalScript),
  );
  router.get('/quotation/logo.png', async (_req, res) => {
    if (!runtime.logoPath) {
      res.status(404).end();
      return;
    }
    res.type('png').send(await readFile(runtime.logoPath));
  });
  router.use(
    '/api/quotation',
    (req, res, next) => {
      if (
        req.method !== 'POST' ||
        req.get('Origin') !== runtime.origin ||
        !req.is('application/json')
      )
        throw new WorkspaceError(
          403,
          'This request must come from the quotation portal.',
        );
      const token = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(
        req.get('Authorization') ?? '',
      )?.[1];
      if (!token)
        throw new WorkspaceError(404, 'This quotation link is invalid.');
      res.locals.quoteGrant = checksum(token);
      next();
    },
    express.json({ limit: '4kb' }),
    async (req, res, next) => {
      const limited = req.path === '/challenge' || req.path === '/accept';
      const group = limited ? 'verification' : 'portal';
      if (
        !(await withinLimit(
          c.limits,
          'quotation:' + group + ':network:' + req.ip,
          limited ? 25 : 120,
        )) ||
        !(await withinLimit(
          c.limits,
          'quotation:' + group + ':grant:' + res.locals.quoteGrant,
          limited ? 10 : 50,
        ))
      ) {
        res.set('Retry-After', rateLimitRetryAfter());
        throw new WorkspaceError(
          429,
          'Too many requests. Wait before trying again.',
        );
      }
      next();
    },
  );
  router.post('/api/quotation/view', async (_req, res) => {
    const value = await service.view(res.locals.quoteGrant);
    res.json({
      ...value,
      canAccept: value.decide && !!runtime.verifier,
      ...(value.content && {
        html: quotationBody(value.content, '/quotation/logo.png', true),
      }),
    });
  });
  router.post('/api/quotation/pdf', async (_req, res) =>
    file(res, await service.publicPdf(res.locals.quoteGrant)),
  );
  router.post('/api/quotation/challenge', async (_req, res) =>
    res.json(await service.challenge(res.locals.quoteGrant)),
  );
  router.post('/api/quotation/accept', async (req, res) => {
    const data = parse(
      z.strictObject({
        requestId: z.uuid(),
        challenge: z.uuid(),
        code: z.string().regex(/^[0-9]{6}$/),
        checksum: hash,
        acknowledge: z.literal(true),
      }),
      req.body,
    );
    await service.accept(res.locals.quoteGrant, data);
    res.json({ accepted: true });
  });
  for (const [path, decision] of [
    ['revision', 'revision-requested'],
    ['decline', 'declined'],
  ] as const) {
    router.post('/api/quotation/' + path, async (req, res) => {
      const data = parse(decisionSchema, req.body);
      if (!data.message && decision === 'revision-requested')
        throw new WorkspaceError(422, 'Describe the revision you need.');
      await service.feedback(res.locals.quoteGrant, data, decision);
      res.json({ saved: true });
    });
  }
  router.use(['/api/quotation', '/quotation'], (_req, res) =>
    res.status(404).json({ message: 'Quotation endpoint not found.' }),
  );
  router.use(publicErrors);
  return router;
}
