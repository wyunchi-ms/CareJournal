import { createHash } from 'node:crypto'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from 'vite'

const outDir = 'dist-browser'
process.env.VITE_CAREJOURNAL_BROWSER = '1'
await build({ build: { outDir } })

const assets = (await readdir(join(outDir, 'assets'))).map((name) => `assets/${name}`).sort()
const paths = ['index.html']
const hash = createHash('sha256')
hash.update(await readFile(join(outDir, 'index.html')))
for (const path of assets) {
  hash.update(path)
  if ((await stat(join(outDir, path))).size <= 3 * 1024 * 1024) paths.push(path)
}
const version = hash.digest('hex').slice(0, 24)

await writeFile(join(outDir, 'sw.js'), `
const scope = new URL(self.registration.scope);
const prefix = 'carejournal-shell:' + scope.pathname + ':';
const cacheName = prefix + '${version}';
const index = new URL('index.html', scope).href;
const shell = new Set(${JSON.stringify(paths)}.map(path => new URL(path, scope).href));
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(cacheName)
      .then(cache => cache.addAll([...shell].map(url => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(prefix) && key !== cacheName) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (request.mode === 'navigate' && url.origin === scope.origin && (url.pathname === scope.pathname || url.href === index)) {
    event.respondWith(fetch(new Request(request, { cache: 'no-cache' })).catch(async () => (await (await caches.open(cacheName)).match(index)) || Response.error()));
  } else if (shell.has(url.href)) {
    event.respondWith(caches.open(cacheName).then(async cache => (await cache.match(request)) || fetch(request)));
  } else if (url.origin === scope.origin && ['assets/', 'ohif/'].some(dir => url.pathname.startsWith(scope.pathname + dir))) {
    event.respondWith((async () => {
      const cache = await caches.open(cacheName);
      const cached = await cache.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok && response.status === 200) await cache.put(request, response.clone()).catch(() => undefined);
      return response;
    })());
  }
});
`)
