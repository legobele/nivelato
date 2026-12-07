// MANUAL-BUMP CONVENTION: bump CACHE (e.g. v6 -> v7) every time URLS or any
// precached file changes. A version bump is required for the update to take
// effect — activate() deletes every cache whose name !== CACHE, so without a
// new name the old precache survives and the changed list never installs.
const CACHE = 'nivelato-v90';
// App shell: every file that must exist for the app to work offline.
// (Keep this list in sync with the repo — a missing file used to make
// addAll() reject and silently skip the ENTIRE precache.)
const URLS = [
  './index.html',
  './login.html',
  './photo.html',
  './settings.html',
  './sso.html',
  './blocked.html',
  './geo-blocked.html',
  './privacy.html',
  './offline.html',
  './users.html',
  './flow.html',
  './company/users.html',
  './niv-dark.css',
  './qgc-theme.css',
  './modules/sidebar.html',
  './modules/topbar.html',
  './modules/shell-bridge.js',
  './niv-settings.js',
  './niv-envmark.js',
  './niv-user.js',
  './niv-drag.js',
  './wizard.js',
  './nav-referrer.js',
  './auth-guard.js',
  './firebase-config.js',
  './permissions.js',
  './account-selector.js',
  './niv-switcher.js',
  './niv-switcher-core.js',
  './sso-handoff.js',
  './session-bridge.js',
  './session-bridge-core.js',
  './app.css',
  './niv-fast.js',
  './login-app.js',
  './niv-minimal.css?v=3',
  './assets/fonts/inter-latin.woff2',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './icon-192-maskable.png',
  './icon-512-maskable.png'
];

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(
    caches.open(CACHE).then(c =>
      // allSettled: one missing file must never nuke the whole precache
      Promise.allSettled(URLS.map(u => c.add(new Request(u, { cache: 'reload' }))))
    )
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => clients.claim())
  );
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return; // cross-origin: let the browser handle it

  // Chrome modules are never SW-mediated: a module frame must show
  // exactly what the server returns for /modules/* — never a cached
  // copy, never a substituted document. (Incident 2026-10-12: on a
  // host whose routes do not serve the module paths, navigation
  // handling surfaced whole wrong pages in the sidebar frame,
  // varying across loads.)
  if (url.pathname.startsWith('/modules/')) return;

  const accept = e.request.headers.get('accept') || '';
  const isNav = e.request.mode === 'navigate' || accept.includes('text/html');

  if (isNav) {
    // NETWORK-FIRST for navigations: always try for the newest app shell.
    // This kills the "deployed but the phone still runs old code" incident
    // class — the failure mode behind the stale-photo.html incident.
    e.respondWith(
      fetch(e.request).then(res => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, copy)).catch(() => {});
        }
        return res;
      }).catch(() => {
        // Subframes never receive a substituted document: an iframe
        // whose page cannot load gets its own exact cached copy or an
        // honest 503, never another screen of the app.
        if (e.request.destination === 'iframe') {
          return caches.match(e.request).then(cached =>
            cached || new Response('offline', { status: 503 }));
        }
        // Offline: cached copy, else the offline notice page (never a white
        // page, and never the wrong screen — e.g. don't land a settings
        // navigation on the index shell while offline).
        return caches.match(e.request).then(cached =>
          cached || caches.match('./offline.html').then(page =>
            page || new Response('offline', { status: 503 })
          )
        );
      })
    );
    return;
  }

  // stale-while-revalidate for subresources (js/css/png): instant + refresh
  e.respondWith(
    caches.match(e.request).then(cached => {
      const fresh = fetch(e.request).then(res => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, copy)).catch(() => {});
        }
        return res;
      }).catch(() => cached || new Response('offline', { status: 503 }));
      return cached || fresh;
    })
  );
});
