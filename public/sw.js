/*
 * Chess Realms service worker: makes the game and its arenas work offline.
 *
 *  - Arena files (/realms/…) are cache-first: once downloaded (in the background, or with "Download all arenas"
 *    in Settings) they load instantly and at full quality, even with no connection.
 *  - The app's own build files (/assets/…, fonts, icons) are content-hashed, so they are cache-first too.
 *  - The page itself is network-first, falling back to the cached copy offline, so updates still arrive.
 * Online play (PeerJS) and anything on other origins pass straight through.
 */
// Both are filled in by the build (see offlineManifest in vite.config.ts).
const VERSION = 'dev-build';
const BUILD_FILES = [/* build files */];
const APP_CACHE = `cr-app-${VERSION}`;
const ARENA_CACHE = 'cr-arenas-v1'; // kept across app updates: arena files never change name

self.addEventListener('install', event => {
  event.waitUntil(
    caches
      .open(APP_CACHE)
      .then(c => c.addAll(['/', '/manifest.webmanifest', ...BUILD_FILES]))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches
      .keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('cr-app-') && k !== APP_CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request, { ignoreSearch: true, ignoreVary: true });
  if (hit) return hit;
  const response = await fetch(request);
  if (response.ok && response.status === 200) cache.put(request, response.clone()).catch(() => undefined);
  return response;
}

/** Other sizes of the same picture, so a quality change while offline still finds a stored file. */
function otherSizes(path) {
  const alts = [];
  if (/_(2k|4k|8k)\.jpg$/.test(path)) for (const k of ['4k', '8k', '2k']) alts.push(path.replace(/_(2k|4k|8k)\.jpg$/, `_${k}.jpg`));
  if (/_512\./.test(path)) alts.push(path.replace('_512.hdr', '_1k.hdr').replace('_512.jpg', '.jpg'));
  else alts.push(path.replace('_1k.hdr', '_512.hdr').replace(/\/(diff|nor|rough)\.jpg$/, '/$1_512.jpg'));
  return alts.filter(a => a !== path);
}

async function arenaFile(request) {
  try {
    return await cacheFirst(request, ARENA_CACHE);
  } catch (err) {
    const cache = await caches.open(ARENA_CACHE);
    for (const alt of otherSizes(new URL(request.url).pathname)) {
      const hit = await cache.match(alt, { ignoreVary: true });
      if (hit) return hit;
    }
    throw err;
  }
}

async function networkFirst(request) {
  const cache = await caches.open(APP_CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) cache.put('/', response.clone()).catch(() => undefined);
    return response;
  } catch {
    return (await cache.match('/', { ignoreVary: true })) || Response.error();
  }
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request));
    return;
  }
  if (url.pathname.startsWith('/realms/') && !url.pathname.startsWith('/realms/thumbs/')) {
    event.respondWith(arenaFile(request));
    return;
  }
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/realms/thumbs/') || url.pathname === '/manifest.webmanifest' || /\.(woff2?|png|svg|ico)$/.test(url.pathname)) {
    event.respondWith(cacheFirst(request, APP_CACHE));
  }
});
