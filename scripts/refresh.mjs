#!/usr/bin/env node
/**
 * تحديث أرقام مكتبة همسة من صفحات إنستجرام العامة (الإيمبد) — من غير تسجيل دخول.
 *   node scripts/refresh.mjs                 # كل الحسابات
 *   node scripts/refresh.mjs --only a,b,c    # حسابات محددة
 *   node scripts/refresh.mjs --limit 5       # أول 5 حسابات
 *   node scripts/refresh.mjs --dry-run       # يعرض النتايج من غير ما يكتب
 *
 * المسار الشغال (متجرب 2026-12-07):
 *   1) https://www.instagram.com/<handle>/embed/  → المتابعين + البوستات + آخر كودات الريلز (وبيحدد الفيديو)
 *   2) https://www.instagram.com/reel/<code>/embed/captioned/ → عدد المشاهدات + الكابشن
 * صفحة البروفايل العادية بتحوّل لتسجيل الدخول، ومحركات البحث مش بترجّع كودات، فالاتنين اتجاهلوا.
 * أي فشل بيتمسك لوحده: الصف اللي فشل بيفضل بأرقامه القديمة وبيتعلم إنه مش محدث.
 */
import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';

const UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const DATA = path.join(process.cwd(), 'data.json');
const MAX_PER_ACCOUNT = 5;
const args = process.argv.slice(2);
const getArg = (n, d = '') => { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d; };
const only = getArg('only').split(',').map(s => s.trim()).filter(Boolean);
const limit = Number(getArg('limit', '0')) || 0;
const dry = args.includes('--dry-run');
const delayMs = Number(getArg('delay', '900')) || 900;
const today = new Date().toISOString().slice(0, 10);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(...a);

async function fetchText(url, tries = 2) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 20000);
      const r = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'ar,en;q=0.8', accept: 'text/html,application/xhtml+xml' }, redirect: 'follow', signal: ctrl.signal });
      clearTimeout(t);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) { lastErr = e; await sleep(800 * (i + 1)); }
  }
  throw lastErr;
}

const unesc = s => String(s || '').replace(/\\\\u0026/g, '&').replace(/\\u0026/g, '&').replace(/\\\\\//g, '/').replace(/\\\//g, '/');

/** متابعين + بوستات + كودات آخر المنشورات (فيديو بس) من صفحة الإيمبد العامة */
async function profileEmbed(handle) {
  const raw = await fetchText(`https://www.instagram.com/${encodeURIComponent(handle)}/embed/`);
  const html = unesc(raw);
  const fm = html.match(/followers_count\D{0,4}(\d+)/);
  const pm = html.match(/posts_count\D{0,4}(\d+)/);
  const codes = [];
  for (const part of html.split('shortcode').slice(1)) {
    const c = part.match(/\\?"\s*:\s*\\?"([A-Za-z0-9_-]{8,})/);
    if (!c) continue;
    const isVideo = /is_video\\?":true/.test(part.slice(0, 400));
    if (isVideo && !codes.includes(c[1])) codes.push(c[1]);
  }
  return { followers: fm ? Number(fm[1]) : null, posts: pm ? Number(pm[1]) : null, codes };
}

/** مشاهدات ريل واحد + كابشنه من صفحة الإيمبد العامة */
async function reelInfo(code) {
  const html = await fetchText(`https://www.instagram.com/reel/${code}/embed/captioned/`);
  const m = html.match(/video_view_count\D{0,12}(\d+)/);
  if (!m) throw new Error('مفيش رقم مشاهدات في صفحة الريل');
  let topic = '';
  const cap = html.match(/class="Caption"([\s\S]{0,3000}?)<\/div>/);
  if (cap) {
    topic = cap[1].replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/عرض كل التعليقات[\s\S]*$/, '').replace(/\s+/g, ' ').trim().slice(0, 140);
  }
  return { views: Number(m[1]), topic };
}

const fmt = v => v == null ? 'غير متاح' : v >= 1e6 ? (v / 1e6).toFixed(1).replace('.0', '') + 'M' : v >= 1e4 ? Math.floor(v / 1000) + 'K' : v >= 1e3 ? (v / 1000).toFixed(1).replace('.0', '') + 'K' : String(v);

/** بيضيف أعلى الريلز مشاهدة لحد MAX_PER_ACCOUNT، ولو الحساب مليان بيبدّل أقل ريل من غير صوت بريل أعلى منه (الريلز اللي ليها ملف صوت عمرها ما بتتشال). */
function promote(acc, top, data, today) {
  const have = new Set(data.reels.filter(r => r.handle === acc.handle).map(r => r.code));
  let added = 0;
  for (const t of top) {
    if (have.has(t.code)) continue;
    const mine = data.reels.filter(r => r.handle === acc.handle);
    if (mine.length >= MAX_PER_ACCOUNT) {
      const weak = mine.filter(r => !r.file).sort((x, y) => (x.views || 0) - (y.views || 0))[0];
      if (!weak || (weak.views || 0) >= t.views) continue;
      data.reels.splice(data.reels.indexOf(weak), 1);
      have.delete(weak.code);
    }
    data.reels.push({
      handle: acc.handle, code: t.code,
      url: 'https://www.instagram.com/reel/' + t.code + '/',
      topic: t.topic || '', views: t.views, viewsLabel: fmt(t.views),
      section: acc.section || '', kind: acc.kind || 'عادية',
      lastChecked: today, stale: false, noAudio: true,
    });
    have.add(t.code); added++;
  }
  return added;
}

/** نفس الفكرة للقرّاء: بيحدّث مشاهدات التلاوات، وبيكمّل لـ MAX_PER_ACCOUNT بأعلى الريلز مشاهدة (من غير ملف صوت). */
async function refreshReader(rd, today) {
  let touched = 0, added = 0;
  for (const a of rd.audios) {
    try { const info = await reelInfo(a.code); if (info.views !== a.views) touched++; a.views = info.views; a.viewsLabel = fmt(info.views); } catch {}
    await sleep(delayMs);
  }
  try {
    const p = await profileEmbed(rd.handle);
    if (p.followers) { rd.followers = fmt(p.followers); }
    const top = [];
    for (const c of p.codes.slice(0, 8)) { try { top.push({ code: c, ...(await reelInfo(c)) }); } catch {} await sleep(delayMs); }
    top.sort((x, y) => y.views - x.views);
    const have = new Set(rd.audios.map(a => a.code));
    for (const t of top) {
      if (have.has(t.code)) continue;
      if (rd.audios.length >= MAX_PER_ACCOUNT) {
        const weak = rd.audios.filter(a => !a.file).sort((x, y) => (x.views || 0) - (y.views || 0))[0];
        if (!weak || (weak.views || 0) >= t.views) continue;
        rd.audios.splice(rd.audios.indexOf(weak), 1); have.delete(weak.code);
      }
      rd.audios.push({ id: 'au-' + rd.handle + '-' + t.code, title: t.topic ? t.topic.slice(0, 60) : 'تلاوة', file: '', duration: null, views: t.views, viewsLabel: fmt(t.views), code: t.code, sourceUrl: 'https://www.instagram.com/reel/' + t.code + '/', noAudio: true });
      have.add(t.code); added++;
    }
    rd.audios.sort((x, y) => (y.views || 0) - (x.views || 0));
    rd.lastChecked = today; rd.stale = false;
  } catch { rd.stale = true; }
  return { touched, added };
}

async function main() {
  const raw = await readFile(DATA, 'utf8');
  let data;
  try { data = JSON.parse(raw); } catch (e) { console.error('data.json مش مقروء، مش هكتب فيه حاجة:', e.message); process.exit(1); }
  if (!Array.isArray(data.accounts) || !Array.isArray(data.reels)) { console.error('data.json ناقص accounts/reels، وقفت.'); process.exit(1); }

  let targets = data.accounts;
  if (only.length) targets = targets.filter(a => only.includes(a.handle));
  if (limit) targets = targets.slice(0, limit);
  for (const h of only.filter(h => !targets.some(a => a.handle === h))) log(`✗ ${h}: مش موجود في data.json، اتجاهل`);

  let ok = 0, failed = 0, changed = 0, addedTotal = 0;
  for (const acc of targets) {
    const mine = data.reels.filter(r => r.handle === acc.handle);
    let accOk = false, accChanged = 0, lastErr = '';

    for (const r of mine) {
      try {
        const info = await reelInfo(r.code);
        if (info.views !== r.views) { accChanged++; changed++; }
        r.views = info.views; r.viewsLabel = fmt(info.views); r.lastChecked = today; r.stale = false;
        if (!r.topic && info.topic) r.topic = info.topic;
        accOk = true;
      } catch (e) { r.stale = true; lastErr = e.message; }
      await sleep(delayMs);
    }

    try {
      const p = await profileEmbed(acc.handle);
      if (p.followers) {
        if (acc.followersCount !== p.followers) accChanged++;
        acc.followers = fmt(p.followers); acc.followersCount = p.followers;
        if (p.posts) acc.posts = p.posts;
        accOk = true;
      }
      const top = [];
      for (const c of p.codes.slice(0, 8)) {
        try { top.push({ code: c, ...(await reelInfo(c)) }); } catch {}
        await sleep(delayMs);
      }
      if (top.length) {
        top.sort((a, b) => b.views - a.views);
        const added = promote(acc, top.slice(0, MAX_PER_ACCOUNT), data, today);
        if (added) { addedTotal += added; log(`  + ${acc.handle}: اتضاف ${added} ريل`); }
        acc.discovery = 'ok';
      } else acc.discovery = 'no-results';
    } catch (e) { acc.discovery = 'failed'; lastErr = lastErr || e.message; }

    if (accOk) { acc.lastChecked = today; acc.stale = false; ok++; }
    else { acc.stale = true; failed++; }
    log(`${accOk ? '✓' : '✗'} ${acc.handle}: ${mine.length} ريل، اتغير ${accChanged}` + (accOk ? '' : ` — ${lastErr}`));
  }

  if (!only.length && !limit) {
    for (const rd of data.readers || []) {
      const r = await refreshReader(rd, today);
      addedTotal += r.added; changed += r.touched;
      log(`✓ قارئ ${rd.handle}: اتغير ${r.touched}` + (r.added ? `، اتضاف ${r.added}` : ''));
    }
  }
  data.accounts.sort((a, b) => (b.followersCount || 0) - (a.followersCount || 0));
  data.reels.sort((a, b) => (b.views || 0) - (a.views || 0));
  if (ok > 0) data.updated = today;
  const report = { date: today, accounts: targets.length, ok, failed, changedReels: changed, addedReels: addedTotal };
  data.lastRun = report;
  log('النتيجة:', JSON.stringify(report));

  if (dry) { log('dry-run: مش هكتب الملف'); return; }
  if (!ok && !addedTotal) { log('مفيش أي نجاح — مش هكتب الملف عشان البيانات القديمة تفضل زي ما هي.'); process.exitCode = 2; return; }
  const tmp = DATA + '.tmp';
  await writeFile(tmp, JSON.stringify(data, null, 1) + '\n', 'utf8');
  await rename(tmp, DATA);
  log('data.json اتحدث.');
  if (failed && !ok) process.exitCode = 2;
}

main().catch(e => { console.error('فشل غير متوقع:', e); process.exit(1); });
