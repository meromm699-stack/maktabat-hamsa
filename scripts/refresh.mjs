#!/usr/bin/env node
/**
 * تحديث أرقام مكتبة همسة من صفحات إنستجرام العامة.
 * الاستخدام:
 *   node scripts/refresh.mjs                # كل الحسابات
 *   node scripts/refresh.mjs --only a,b,c   # حسابات محددة
 *   node scripts/refresh.mjs --limit 5      # أول 5 حسابات
 *   node scripts/refresh.mjs --dry-run      # يعرض النتايج من غير ما يكتب الملف
 * المبدأ: أي فشل بيتمسك لوحده. الصف اللي فشل بيفضل بأرقامه القديمة وبيتعلم إنه مش محدث.
 */
import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';

// إنستجرام بيرجّع صفحة الإيمبد كاملة (ومعاها عدد المشاهدات) لوكيلات الزحف،
// وبيرجّع صفحة تسجيل دخول لمتصفح عادي من سيرفر. فبنستخدم وكيل الزحف.
const UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const BING = 'https://www.bing.com/search?q=';
const DATA = path.join(process.cwd(), 'data.json');
const args = process.argv.slice(2);
const getArg = (n, d = '') => { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d; };
const only = getArg('only').split(',').map(s => s.trim()).filter(Boolean);
const limit = Number(getArg('limit', '0')) || 0;
const maxReels = Number(getArg('max-reels', '6')) || 6;
const dry = args.includes('--dry-run');
const noDiscovery = args.includes('--no-discovery');   // تخطي البحث عن ريلز جديدة (أسرع)
const delayMs = Number(getArg('delay', '1200')) || 1200;
const today = new Date().toISOString().slice(0, 10);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(...a);

async function fetchText(url, tries = 2) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 20000);
      const r = await fetch(url, {
        headers: { 'user-agent': UA, 'accept-language': 'ar,en;q=0.8', accept: 'text/html,application/xhtml+xml' },
        redirect: 'follow', signal: ctrl.signal
      });
      clearTimeout(t);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) { lastErr = e; await sleep(800 * (i + 1)); }
  }
  throw lastErr;
}

/** مشاهدات ريل واحد من صفحة الإيمبد العامة */
async function reelViews(code) {
  const html = await fetchText(`https://www.instagram.com/reel/${code}/embed/captioned/`);
  const m = html.match(/video_view_count\D{0,10}(\d+)/);
  if (!m) throw new Error('مفيش رقم مشاهدات في صفحة الريل');
  return Number(m[1]);
}

/** متابعة الحساب (اختياري) + كودات ريلز حديثة */
async function profileInfo(handle) {
  const html = await fetchText(`https://www.instagram.com/${handle}/`);
  let followers = null;
  const fm = html.match(/([\d.,]+)\s*(K|M|مليون|ألف)?\s*Followers/i) || html.match(/"edge_followed_by":\{"count":(\d+)\}/);
  if (fm) followers = fm[1] + (fm[2] ? fm[2] : '');
  const codes = [...new Set([...html.matchAll(/"shortcode":"([A-Za-z0-9_-]{8,})"/g)].map(m => m[1]))];
  return { followers, codes: codes.slice(0, maxReels) };
}

/** لو الصفحة مقفولة: فهرس DuckDuckGo */
async function discoverFromIndex(handle) {
  const q = encodeURIComponent('site:instagram.com/reel ' + handle);
  const sources = ['https://html.duckduckgo.com/html/?q=' + q, BING + q];
  for (const url of sources) {
    try {
      const html = await fetchText(url, 1);
      const codes = [...new Set([...html.matchAll(/instagram\.com(?:%2F|\/)reel(?:%2F|\/)([A-Za-z0-9_-]{8,})/g)].map(m => m[1]))];
      if (codes.length) return codes.slice(0, maxReels);
    } catch {}
  }
  return [];
}

const fmt = v => v == null ? 'غير متاح' : v >= 1e6 ? (v / 1e6).toFixed(1).replace('.0', '') + 'M' : v >= 1e3 ? Math.round(v / 1e3) + 'K' : String(v);

async function main() {
  const raw = await readFile(DATA, 'utf8');
  let data;
  try { data = JSON.parse(raw); } catch (e) { console.error('data.json مش مقروء، مش هكتب فيه حاجة:', e.message); process.exit(1); }
  if (!Array.isArray(data.accounts) || !Array.isArray(data.reels)) { console.error('data.json ناقص accounts/reels، وقفت.'); process.exit(1); }

  let targets = data.accounts;
  if (only.length) targets = targets.filter(a => only.includes(a.handle));
  if (limit) targets = targets.slice(0, limit);
  const missing = only.filter(h => !targets.some(a => a.handle === h));
  for (const h of missing) log(`✗ ${h}: مش موجود في data.json، اتجاهل`);

  let ok = 0, failed = 0, changed = 0;
  for (const acc of targets) {
    const mine = data.reels.filter(r => r.handle === acc.handle);
    let accOk = false, accChanged = 0, lastErr = '';
    for (const r of mine) {
      try {
        const v = await reelViews(r.code);
        if (v !== r.views) { accChanged++; changed++; }
        r.views = v; r.viewsLabel = fmt(v); r.lastChecked = today; r.stale = false;
        accOk = true;
      } catch (e) {
        r.stale = true; lastErr = e.message;   // الأرقام القديمة بتفضل زي ما هي
      }
      await sleep(delayMs);
    }
    // اكتشاف أعلى الريلز الحالية (اختياري، مش بيلمس القايمة المعتمدة)
    if (noDiscovery) { acc.discovery = 'skipped'; }
    else try {
      let codes = [];
      try { const p = await profileInfo(acc.handle); codes = p.codes; if (p.followers && !acc.followers) acc.followers = p.followers; }
      catch { codes = await discoverFromIndex(acc.handle); }
      const top = [];
      for (const c of codes.slice(0, maxReels)) {
        try { top.push({ code: c, views: await reelViews(c) }); } catch {}
        await sleep(delayMs);
      }
      if (top.length) { top.sort((a, b) => b.views - a.views); acc.topNow = top.slice(0, 3).map(t => ({ code: t.code, url: 'https://www.instagram.com/reel/' + t.code + '/', views: t.views, viewsLabel: fmt(t.views) })); acc.discovery = 'ok'; accOk = true; }
      else acc.discovery = 'no-results';
    } catch { acc.discovery = 'failed'; /* الاكتشاف فشل: الأرقام اتحدثت فوق على أي حال */ }

    if (accOk) { acc.lastChecked = today; acc.stale = false; ok++; }
    else { acc.stale = true; failed++; }
    log(`${accOk ? '✓' : '✗'} ${acc.handle}: ${mine.length} ريل، اتغير ${accChanged}` + (accOk ? '' : ` — ${lastErr}`));
  }

  if (ok > 0) data.updated = today;
  const report = { date: today, accounts: targets.length, ok, failed, changedReels: changed, ...(missing.length ? { missing } : {}) };
  data.lastRun = report;
  log('النتيجة:', JSON.stringify(report));

  if (dry) { log('dry-run: مش هكتب الملف'); return; }
  const tmp = DATA + '.tmp';
  await writeFile(tmp, JSON.stringify(data, null, 1) + '\n', 'utf8');
  await rename(tmp, DATA);       // كتابة آمنة: الملف القديم بيتستبدل مرة واحدة
  log('data.json اتحدث.');
  if (failed && !ok) process.exitCode = 2;   // فشل كامل، الـworkflow يبان أحمر
}

main().catch(e => { console.error('فشل غير متوقع:', e); process.exit(1); });
