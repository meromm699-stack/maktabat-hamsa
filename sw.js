const VER='101';
const CACHE='quran-v'+VER;
const MEDIA='quran-media-v1';
const IMG='quran-img-v'+VER;
const FRESH=/(\/|index\.html|data\.json|version\.json|manifest\.json)(\?.*)?$/;
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(CACHE).then(c=>c.addAll(['./','index.html','manifest.json']).catch(()=>{})));});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE&&k!==MEDIA&&k!==IMG).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));});

function rangeFrom(blob,req){
  const size=blob.size, r=req.headers.get('range')||'';
  const m=/bytes=(\d*)-(\d*)/.exec(r);
  if(!m) return new Response(blob,{status:200,headers:{'content-type':'audio/mpeg','content-length':String(size),'accept-ranges':'bytes'}});
  let start,end;
  if(m[1]==='' && m[2]!==''){ start=Math.max(0,size-parseInt(m[2],10)); end=size-1; }
  else { start=parseInt(m[1],10)||0; end=m[2]===''?size-1:Math.min(parseInt(m[2],10),size-1); }
  if(start>end||start>=size) return new Response('',{status:416,headers:{'content-range':'bytes */'+size}});
  const chunk=blob.slice(start,end+1);
  return new Response(chunk,{status:206,statusText:'Partial Content',headers:{
    'content-type':'audio/mpeg','content-range':'bytes '+start+'-'+end+'/'+size,
    'content-length':String(chunk.size),'accept-ranges':'bytes'}});
}

self.addEventListener('fetch',e=>{
  const r=e.request;
  if(r.method!=='GET') return;
  const u=new URL(r.url);
  if(u.origin!==location.origin) return;
  const media=/\/assets\/(audio|img)\//.test(u.pathname);
  const isImg=/\/assets\/img\//.test(u.pathname);

  // أي طلب فيه range (الصوت): الكاش الأول، وبعدها النت
  if(r.headers.has('range')){
    e.respondWith((async()=>{
      const hit=await caches.match(r.url,{ignoreVary:true});
      if(hit) return rangeFrom(await hit.blob(),r);
      return fetch(r);
    })());
    return;
  }

  if(!media&&FRESH.test(u.pathname)){
    e.respondWith(fetch(r).then(x=>{const c=x.clone();caches.open(CACHE).then(k=>k.put(r,c));return x;}).catch(()=>caches.match(r).then(h=>h||caches.match('index.html'))));
    return;
  }
  const name=isImg?IMG:(media?MEDIA:CACHE);
  e.respondWith(caches.match(r).then(h=>h||fetch(r).then(x=>{if(x.ok){const c=x.clone();caches.open(name).then(k=>k.put(r,c));}return x;})));
});
