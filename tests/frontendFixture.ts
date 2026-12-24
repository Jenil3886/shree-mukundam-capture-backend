import express, { type Express, type Request } from 'express';
import { join } from 'node:path';

export interface HostedFrontends {
  studio: string;
  portfolio: string;
}

function isPageNavigation(req: Request) {
  return (
    req.method === 'GET' &&
    req.get('Accept')?.includes('text/html') &&
    !req.path.split('/').some((part) => part.startsWith('.')) &&
    !/\.[^/]+$/.test(req.path)
  );
}

export function mountHostedFrontends(app: Express, assets: HostedFrontends) {
  app.get('/robots.txt', (_req, res) => {
    res.type('text/plain').send('User-agent: *\nDisallow: /\n');
  });
  const studio = express.Router();
  const portfolio = express.Router();
  for (const [router, directory] of [
    [studio, assets.studio],
    [portfolio, assets.portfolio],
  ] as const) {
    router.use((_req, res, next) => {
      res.set('X-Robots-Tag', 'noindex, nofollow');
      res.set('X-Content-Type-Options', 'nosniff');
      next();
    });
    router.use(
      express.static(directory, {
        index: false,
        redirect: false,
        setHeaders(res, path) {
          if (
            path.endsWith('.html') ||
            path === join(directory, 'build-info.json')
          )
            res.setHeader('Cache-Control', 'no-store');
          else if (
            /^assets\/[^/]+-[\w-]{8}\.[\w]+$/.test(
              path.slice(directory.length + 1),
            )
          )
            res.setHeader(
              'Cache-Control',
              'public, max-age=31536000, immutable',
            );
        },
      }),
    );
    router.use((req, res, next) => {
      if (!isPageNavigation(req)) return next();
      res.set('Cache-Control', 'no-store');
      res.sendFile(join(directory, 'index.html'), (error) => {
        if (error) next(error);
      });
    });
  }

  // The portfolio data and CSS also refer to existing root-relative assets.
  app.use(
    '/images',
    express.static(join(assets.portfolio, 'images'), {
      index: false,
      redirect: false,
    }),
  );
  app.use(
    '/brand',
    express.static(join(assets.studio, 'brand'), {
      index: false,
      redirect: false,
    }),
  );
  app.use(
    '/brand',
    express.static(join(assets.portfolio, 'brand'), {
      index: false,
      redirect: false,
    }),
  );
  app.use(['/images', '/brand'], (_req, res) => {
    res.sendStatus(404);
  });
  app.use('/portfolio', portfolio, (_req, res) => {
    res.sendStatus(404);
  });
  app.use(studio);
}

// Test-only composition. The production API never serves a frontend bundle.
import { createApp as createApi } from '../server/app.js';
export async function createApp(
  options: Parameters<typeof createApi>[0] & {
    hostedFrontends?: HostedFrontends;
  },
) {
  const { hostedFrontends, ...apiOptions } = options;
  const api = await createApi(apiOptions);
  if (!hostedFrontends) return api;
  const app = express();
  app.locals = api.locals;
  app.use((req, res, next) =>
    /^\/(?:api|quotation|healthz|readyz|livez)(?:[/?]|$)/.test(req.url)
      ? api(req, res, next)
      : next(),
  );
  mountHostedFrontends(app, hostedFrontends);
  app.once('shutdown', () => api.emit('shutdown'));
  return app;
}
