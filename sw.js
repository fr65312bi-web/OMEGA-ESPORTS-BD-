// OMEGA ESPORTS BDservice worker: offline fallback + push notification display.
// Pages are fetched network-first so a new deploy is never hidden behind an old cached copy.
const CACHE = 'omega-v5';
const CORE = ['./app','manifest.json','logo.png','icon-192.png','icon-512.png'];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE).then((c) => c.addAll(CORE)).then(() => self.skipWaiting()).catch(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;          // Firebase, CDNs and fonts go straight to the network
    if (url.pathname.endsWith('/admin.html') || url.pathname === '/admin') return;         // never cache the admin panel
    if (url.pathname.startsWith('/api/')) return;              // payment calls always go to the server
    if (/\.apk$/i.test(url.pathname) || url.pathname.startsWith('/.well-known/')) return;   // downloads and app-link files are never cached

    if (req.mode === 'navigate') {
        event.respondWith(
            fetch(req)
                .then((res) => {
                    const copy = res.clone();
                    caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
                    return res;
                })
                .catch(() => caches.match(req).then((r) => r || caches.match('./app')))
        );
        return;
    }

    event.respondWith(
        caches.match(req).then((cached) => {
            const fresh = fetch(req)
                .then((res) => {
                    if (res && res.ok) {
                        const copy = res.clone();
                        caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
                    }
                    return res;
                })
                .catch(() => cached);
            return cached || fresh;
        })
    );
});

// Push notifications (payload: { title, body, icon, url })
self.addEventListener('push', (event) => {
    let data = {};
    try {
        const j = event.data ? event.data.json() : {};
        data = Object.assign({}, j, j.data || {}, j.notification || {});
    } catch (e) { data = { body: event.data ? event.data.text() : '' }; }
    const title = data.title || 'OMEGA ESPORTS BD';
    event.waitUntil(
        self.registration.showNotification(title, {
            body: data.body || '',
            icon: data.icon || 'icon-192.png',
            badge: 'icon-192.png',
            data: { url: data.url || '/' }
        })
    );
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const target = (event.notification.data && event.notification.data.url) || '/';
    event.waitUntil(
        clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
            for (const c of list) { if ('focus' in c) return c.focus(); }
            return clients.openWindow(target);
        })
    );
});
