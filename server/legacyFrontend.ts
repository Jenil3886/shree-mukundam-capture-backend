import type { Express } from 'express';
export function retireLegacyWorker(
  app: Express,
  studioOrigin: string | undefined,
) {
  if (!studioOrigin) return;
  app.get('/studio/app/sw.js', (_req, res) => {
    res.set({
      'Cache-Control': 'no-store',
      'Content-Type': 'text/javascript; charset=utf-8',
    });
    res.send(
      'self.addEventListener("install",()=>self.skipWaiting());self.addEventListener("activate",event=>event.waitUntil((async()=>{for(const key of await caches.keys())if(key.startsWith("shree-studio-static-"))await caches.delete(key);await self.registration.unregister();})()));',
    );
  });
}
