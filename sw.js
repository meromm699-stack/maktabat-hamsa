const VER='8';
const CACHE='quran-v'+VER;
const MEDIA='quran-media-v1';
const FRESH=/(\/|index\.html|data\.json|version\.json|manifest\.json)(\?.*)?$/;
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(CACHE).then(c=>c.addAll(['./','index.html','manifest.json']).catch(()=>{})));});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE&&k!==MEDIA).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));});
self.addEventListener('fetch',e=>{
  const r=e.request;if(r.method!=='GET')return;const u=new URL(r.url);if(u.origin!==location.origin)return;
  if(r.headers.has('range'))return;
  const media=/\/assets\/(audio|img)\//.test(u.pathname);
  if(!media&&FRESH.test(u.pathname)){
    e.respondWith(fetch(r).then(x=>{const c=x.clone();caches.open(CACHE).then(k=>k.put(r,c));return x;}).catch(()=>caches.match(r)));return;
  }
  const name=media?MEDIA:CACHE;
  e.respondWith(caches.match(r).then(h=>h||fetch(r).then(x=>{if(x.ok){const c=x.clone();caches.open(name).then(k=>k.put(r,c));}return x;})));
});
