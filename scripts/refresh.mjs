#!/usr/bin/env node
/**
 * تحديث أرقام مكتبة همسة من صفحات إنستجرام العامة (الإيمبد) — من غير تسجيل دخول.
 *   node scripts/refresh.mjs                 # كل الحسابات
 *   node scripts/refresh.mjs --only a,b,c    # حسابات محددة
 *   node scripts/refresh.mjs --limit 5       # أول 5 حسابات
 *   node scripts/refresh.mjs --dry-run       # يعرض النتايج من غير ما يكتب
 *
 * قاعدة الاختيار: سقف ثابت CAP = ٥ ريل لكل حساب (ونفس الحاجة لقسم القُرّاء).
 *   1) أحدث ريل في الحساب داخل المكتبة دايمًا — بالكود اللي وقته أحدث، مش بالمشاهدات.
 *   2) باقي الأماكن بتتملي بأعلى مشاهدات من الباقيين.
 *   3) اللي يخرج هو أقلهم مشاهدة، وبيتشال معاه ملف صوته (عشان الريبو ما يكبرش).
 * في قسم القُرّاء بس: التلاوة اللي ليها ملف صوت متحمّل ليه مكانه الأول، ومايتشالش غير لو مفيش مكان خالص.
 * يعني مفيش سقف بيتعدى ومفيش ريل جديد بيضيع. مش محتاج --newest خلاص.
 *
 * المسار الشغال (متجرب 2026-12-07):
 *   1) https://www.instagram.com/<handle>/embed/  → المتابعين + البوستات + آخر الريلز بكودها ووقت نشرها (وبيحدد الفيديو)
 *   2) https://www.instagram.com/reel/<code>/embed/captioned/ → عدد المشاهدات + الكابشن
 * صفحة البروفايل العادية بتحوّل لتسجيل الدخول، ومحركات البحث مش بترجّع كودات، فالاتنين اتجاهلوا.
 * أي فشل بيتمسك لوحده: الصف اللي فشل بيفضل بأرقامه القديمة وبيتعلم إنه مش محدث.
 */
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const DATA = path.join(process.cwd(), 'data.json');
const AUDIO_DIR = path.join(process.cwd(), 'assets', 'audio');
const CAP = 5; // سقف كل حساب: ٥ ريل بالظبط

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

/**
 * متابعين + بوستات + آخر الريلز بكودها ووقت نشرها من صفحة الإيمبد العامة.
 * بيرجع items مرتبة من الأحدث للأقدم: [{ code, takenAt }]
 * وقت النشر (taken_at_timestamp) هو اللي بيحدد «أحدث ريل»، مش ترتيب الصفحة.
 */
async function profileEmbed(handle) {
  const raw = await fetchText(`https://www.instagram.com/${encodeURIComponent(handle)}/embed/`);
  const fm = raw.match(/followers_count\\?"?\s*:\s*(\d+)/);
  const pm = raw.match(/posts_count\\?"?\s*:\s*(\d+)/);
  const items = [];
  const parts = raw.split('shortcode_media').slice(1);
  for (const part of parts) {
    const c = part.match(/shortcode\\*"\s*:\s*\\*"([A-Za-z0-9_-]{8,})/);
    if (!c) continue;
    if (!/is_video\\*"\s*:\s*true/.test(part.slice(0, 600))) continue;
    if (items.some(i => i.code === c[1])) continue;
    const ts = part.match(/taken_at_timestamp\\*"\s*:\s*(\d{9,})/);
    items.push({ code: c[1], takenAt: ts ? new Date(Number(ts[1]) * 1000).toISOString().slice(0, 10) : '' });
  }
  const hasTs = items.every(i => i.takenAt);
  if (hasTs) items.sort((a, b) => b.takenAt.localeCompare(a.takenAt));
  return { followers: fm ? Number(fm[1]) : null, posts: pm ? Number(pm[1]) : null, items };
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

/**
 * القاعدة كلها في مكان واحد: بترجع Set بكودات اللي هيفضلوا (قد CAP بالظبط أو أقل لو المرشحين أقل).
 *   candidates: [{ code, views, takenAt, inLibrary, protected }]
 *   1) المحمي (تلاوة ليها ملف صوت متحمّل في قسم القُرّاء) ليه مكانه الأول — مايتشالش غير لو مفيش مكان خالص.
 *   2) أحدث ريل في الحساب بيدخل بعد كده مهما كانت مشاهداته (ولو مفيش مكان، أقل محمي مشاهدة بيخرج).
 *   3) الباقي بيتقفل بأعلى مشاهدات من اللي فاضل.
 * يعني السقف ثابت، وأحدث ريل داخل، واللي يخرج أقلهم مشاهدة.
 */
export function pickTop(candidates, newestCode, cap = CAP, keepAllProtected = false) {
  const byCode = new Map();
  for (const c of candidates) {
    if (!c || !c.code) continue;
    const prev = byCode.get(c.code);
    byCode.set(c.code, prev ? {
      code: c.code,
      views: c.views ?? prev.views ?? null,
      takenAt: c.takenAt || prev.takenAt || '',
      inLibrary: !!(c.inLibrary || prev.inLibrary),
      protected: !!(c.protected || prev.protected),
    } : { code: c.code, views: c.views ?? null, takenAt: c.takenAt || '', inLibrary: !!c.inLibrary, protected: !!c.protected });
  }
  const byViews = (a, b) => (b.views ?? -1) - (a.views ?? -1)
    || Number(b.inLibrary) - Number(a.inLibrary)
    || String(b.takenAt).localeCompare(String(a.takenAt));
  const all = [...byCode.values()];
  const keep = new Set();

  for (const c of all.filter(x => x.protected).sort(byViews)) {
    if (keep.size >= cap && !keepAllProtected) break;
    keep.add(c.code);
  }
  if (newestCode && byCode.has(newestCode) && !keep.has(newestCode)) {
    if (keep.size >= cap && keepAllProtected) {
      // الحسابات: ريل ليه ملف صوت عمره ما بيتشال، فلو مفيش مكان الأحدث مش بيدخل
    } else {
    if (keep.size >= cap) {
      const victim = [...keep].map(code => byCode.get(code)).filter(x => x.protected).sort(byViews).pop();
      if (victim) keep.delete(victim.code);
    }
    keep.add(newestCode);
    }
  }
  for (const c of all.filter(x => !x.protected).sort(byViews)) {
    if (keep.size >= cap) break;
    keep.add(c.code);
  }
  return keep;
}

async function dropAudio(file) {
  if (!file || dry) return; // في --dry-run مش بنلمس أي ملف
  await unlink(path.join(AUDIO_DIR, file)).catch(() => {});
}

/**
 * بتطبّق القاعدة على حساب: بتشيل اللي خارج السقف (ومعاه صوته)، وبتضيف اللي داخل،
 * وبتكتب وقت النشر للموجود لو عرفناه. بترجع { added, removed, newestIn }.
 */
async function applySelection(acc, discovered, newestCode, data, today) {
  const mine = data.reels.filter(r => r.handle === acc.handle);
  const known = new Set(mine.map(r => r.code));
  const candidates = [
    ...mine.map(r => ({ code: r.code, views: r.views, takenAt: r.takenAt || '', inLibrary: true, protected: !!r.file })),
    ...discovered.map(d => ({ code: d.code, views: d.views, takenAt: d.takenAt || '', inLibrary: known.has(d.code) })),
  ];
  const keep = pickTop(candidates, newestCode, CAP, true);

  let removed = 0, added = 0;
  for (const r of [...mine]) {
    if (keep.has(r.code)) continue;
    data.reels.splice(data.reels.indexOf(r), 1);
    await dropAudio(r.file);
    removed++;
  }
  const have = new Set(data.reels.filter(r => r.handle === acc.handle).map(r => r.code));
  for (const c of candidates) {
    if (!keep.has(c.code) || have.has(c.code)) continue;
    const d = discovered.find(x => x.code === c.code) || {};
    data.reels.push({
      handle: acc.handle, code: c.code,
      url: 'https://www.instagram.com/reel/' + c.code + '/',
      topic: d.topic || '', views: c.views ?? 0, viewsLabel: fmt(c.views),
      section: acc.section || '', kind: acc.kind || 'عادية',
      takenAt: c.takenAt || '', lastChecked: today, stale: false, noAudio: true,
    });
    have.add(c.code); added++;
  }
  for (const r of data.reels) {
    if (r.handle !== acc.handle || r.takenAt) continue;
    const d = discovered.find(x => x.code === r.code);
    if (d && d.takenAt) r.takenAt = d.takenAt;
  }
  return { added, removed, newestIn: !!newestCode && keep.has(newestCode) };
}

/** نفس القاعدة على قارئ: بيكمّل لـ CAP بأحدث ريل + أعلى مشاهدات، والتلاوات اللي ليها ملف صوت بتتشال آخر حاجة. */
async function refreshReader(rd, today) {
  let touched = 0, added = 0, removed = 0, newestIn = true;
  for (const a of rd.audios) {
    try { const info = await reelInfo(a.code); if (info.views !== a.views) touched++; a.views = info.views; a.viewsLabel = fmt(info.views); } catch {}
    await sleep(delayMs);
  }
  try {
    const p = await profileEmbed(rd.handle);
    if (p.followers) rd.followers = fmt(p.followers);
    const items = p.items.slice(0, 8);
    const discovered = [];
    for (const it of items) {
      try { discovered.push({ ...it, ...(await reelInfo(it.code)) }); } catch { discovered.push({ ...it, views: null, topic: '' }); }
      await sleep(delayMs);
    }
    const newestCode = items[0] ? items[0].code : null;
    const known = new Set(rd.audios.map(a => a.code));
    const candidates = [
      ...rd.audios.map(a => ({ code: a.code, views: a.views, takenAt: a.takenAt || '', inLibrary: true, protected: !a.noAudio && !!a.file })),
      ...discovered.map(d => ({ code: d.code, views: d.views, takenAt: d.takenAt || '', inLibrary: known.has(d.code) })),
    ];
    const keep = pickTop(candidates, newestCode);
    for (const a of [...rd.audios]) {
      if (keep.has(a.code)) continue;
      rd.audios.splice(rd.audios.indexOf(a), 1);
      await dropAudio(a.file);
      removed++;
    }
    const have = new Set(rd.audios.map(a => a.code));
    for (const c of candidates) {
      if (!keep.has(c.code) || have.has(c.code)) continue;
      const d = discovered.find(x => x.code === c.code) || {};
      rd.audios.push({ id: 'au-' + rd.handle + '-' + c.code, title: d.topic ? d.topic.slice(0, 60) : 'تلاوة', file: '', duration: null, views: c.views ?? 0, viewsLabel: fmt(c.views), code: c.code, sourceUrl: 'https://www.instagram.com/reel/' + c.code + '/', noAudio: true, takenAt: c.takenAt || '' });
      have.add(c.code); added++;
    }
    for (const a of rd.audios) {
      if (a.takenAt) continue;
      const d = discovered.find(x => x.code === a.code);
      if (d && d.takenAt) a.takenAt = d.takenAt;
    }
    newestIn = !newestCode || keep.has(newestCode);
    rd.audios.sort((x, y) => (y.views || 0) - (x.views || 0));
    rd.lastChecked = today; rd.stale = false;
  } catch { rd.stale = true; }
  return { touched, added, removed, newestIn };
}

async function main() {
  const raw = await readFile(DATA, 'utf8');
  let data;
  try { data = JSON.parse(raw); } catch (e) { console.error('data.json مش مقروء، مش هكتب فيه حاجة:', e.message); process.exit(1); }
  if (!Array.isArray(data.accounts) || !Array.isArray(data.reels)) { console.error('data.json ناقص accounts/reels، وقفت.'); process.exit(1); }
  if (getArg('newest')) log('‏--newest مابقاش له لازمة: أحدث ريل بقى داخل دايمًا والسقف ٥، فاتجاهل.');
  log(`السقف: ${CAP} ريل لكل حساب (أحدث ريل داخل دايمًا + أعلى مشاهدات للباقي)`);

  let targets = data.accounts;
  if (only.length) targets = targets.filter(a => only.includes(a.handle));
  if (limit) targets = targets.slice(0, limit);
  for (const h of only.filter(h => !targets.some(a => a.handle === h))) log(`✗ ${h}: مش موجود في data.json، اتجاهل`);

  let ok = 0, failed = 0, changed = 0, addedTotal = 0, removedTotal = 0, overCap = 0;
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
      const items = p.items.slice(0, 8);
      const discovered = [];
      for (const it of items) {
        try { discovered.push({ ...it, ...(await reelInfo(it.code)) }); } catch { discovered.push({ ...it, views: null, topic: '' }); }
        await sleep(delayMs);
      }
      if (discovered.length) {
        const newestCode = items[0].code;
        const r = await applySelection(acc, discovered, newestCode, data, today);
        addedTotal += r.added; removedTotal += r.removed;
        const now = data.reels.filter(x => x.handle === acc.handle && !x.file).length;
        if (now > CAP) overCap++;
        if (r.added || r.removed) {
          log(`  ↻ ${acc.handle}: +${r.added} / -${r.removed} (بقى ${now}، أحدث ريل ${r.newestIn ? 'داخل' : 'مش داخل'} ${newestCode})`);
        }
        acc.discovery = 'ok';
      } else acc.discovery = 'no-results';
    } catch (e) { acc.discovery = 'failed'; lastErr = lastErr || e.message; }

    if (accOk) { acc.lastChecked = today; acc.stale = false; ok++; }
    else { acc.stale = true; failed++; }
    const count = data.reels.filter(r => r.handle === acc.handle).length;
    log(`${accOk ? '✓' : '✗'} ${acc.handle}: ${count} ريل، اتغير ${accChanged}` + (accOk ? '' : ` — ${lastErr}`));
  }

  if (!only.length && !limit) {
    for (const rd of data.readers || []) {
      const r = await refreshReader(rd, today);
      addedTotal += r.added; removedTotal += r.removed; changed += r.touched;
      log(`✓ قارئ ${rd.handle}: اتغير ${r.touched}، +${r.added} / -${r.removed}` + (r.newestIn ? '' : ' (أحدث ريل مش داخل: الأماكن كلها محتوى بملف صوت)'));
    }
  }
  data.accounts.sort((a, b) => (b.followersCount || 0) - (a.followersCount || 0));
  data.reels.sort((a, b) => (b.views || 0) - (a.views || 0));
  if (ok > 0) data.updated = today;
  const report = { date: today, accounts: targets.length, ok, failed, changedReels: changed, addedReels: addedTotal, removedReels: removedTotal, cap: CAP };
  data.lastRun = report;
  log('النتيجة:', JSON.stringify(report));
  if (overCap) { console.error(`فيه ${overCap} حساب عدى السقف ${CAP} — دي حاجة غلط في الكود`); process.exitCode = 3; }

  if (dry) { log('dry-run: مش هكتب الملف'); return; }
  if (!ok && !addedTotal) { log('مفيش أي نجاح — مش هكتب الملف عشان البيانات القديمة تفضل زي ما هي.'); process.exitCode = 2; return; }
  const tmp = DATA + '.tmp';
  await writeFile(tmp, JSON.stringify(data, null, 1) + '\n', 'utf8');
  await rename(tmp, DATA);
  log('data.json اتحدث.');
  if (failed && !ok) process.exitCode = 2;
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) : false;
if (invoked) main().catch(e => { console.error('فشل غير متوقع:', e); process.exit(1); });
