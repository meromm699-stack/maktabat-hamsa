// نسخة التطبيق: غيّري الرقم مع كل تحديث (وغيّريه كمان في version.json وفي meta app-version)
const VER = '2';
const CACHE = 'quran-v' + VER;
const MEDIA = 'quran-media-v1'; // تلاوات: بتتحفظ ومش بتتمسح مع التحديث
const CORE = ['./', './index.html', './manifest.json', './assets/icons/favicon.svg', './assets/icons/icon-192.png', './assets/icons/icon-512.png', './assets/icons/icon-maskable-512.png'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.allSettled(CORE.map(u => c.add(new Request(u, { cache: 'reload' }))))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && k !== MEDIA).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
const fresh = ['/index.html', '/data.json', '/version.json', '/manifest.json', '/sw.js'];
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const isFresh = req.mode === 'navigate' || url.pathname.endsWith('/') || fresh.some(p => url.pathname.endsWith(p));
  if (isFresh) {
    // الأحدث من النت الأول، ولو مفيش نت يفتح من الحفظ
    e.respondWith(fetch(req, { cache: 'no-cache' }).then(res => {
      if (res && res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {}); }
      return res;
    }).catch(() => caches.match(req).then(h => h || caches.match('./index.html'))));
    return;
  }
  const isAudio = url.pathname.includes('/assets/audio/');
  e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
    if (res && res.status === 200) { const copy = res.clone(); caches.open(isAudio ? MEDIA : CACHE).then(c => c.put(req, copy)).catch(() => {}); }
    return res;
  }).catch(() => caches.match('./index.html'))));
});
