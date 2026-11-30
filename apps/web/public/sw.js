/*
 * Service worker for browser push (ADR-0058). It only shows notifications and opens the app:
 * no caching, no fetch handling. The payload is generic text and a same-origin app path (with the
 * queue link's anchor, ADR-0096, or one exact plan draft, ADR-0101); any other URL is ignored and the home page opens instead.
 */
/* global self */
const APP_PATH =
  /^\/t\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\/[A-Za-z0-9_-]+)*(\?(tab=[a-z_]{1,30}|draft=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|review=undecided))?(#[a-z][a-z0-9-]{0,79})?$/;
const safePath = (v) => (typeof v === 'string' && v.length <= 300 && APP_PATH.test(v) ? v : '/');
const text = (v, max, fallback) => (typeof v === 'string' && v ? v.slice(0, max) : fallback);

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  const data = (() => {
    try {
      return (event.data && event.data.json()) || {};
    } catch {
      return {};
    }
  })();
  event.waitUntil(
    self.registration.showNotification(text(data.title, 80, 'AI Company OS'), {
      body: text(data.body, 160, 'Something is waiting for you.'),
      tag: text(data.tag, 100, 'aicos'),
      data: { path: safePath(data.url) },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const target = new URL(safePath(data.path), self.location.origin);
  if (target.origin !== self.location.origin) return;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const open = windows.find((w) => w.url === target.href);
      if (open) return open.focus();
      return self.clients.openWindow(target.href);
    })(),
  );
});
