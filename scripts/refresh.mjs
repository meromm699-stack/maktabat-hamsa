#!/usr/bin/env node
/**
 * تحديث أرقام مكتبة همسة من صفحات إنستجرام العامة (الإيمبد) — من غير تسجيل دخول.
 *   node scripts/refresh.mjs                 # كل الحسابات
 *   node scripts/refresh.mjs --only a,b,c    # حسابات محددة
 *   node scripts/refresh.mjs --limit 5       # أول 5 حسابات
 *   node scripts/refresh.mjs --dry-run       # يعرض النتايج من غير ما يكتب
 *
 * قاعدة الاختيار: سقف ثابت CAP = ٧ ريل لكل حساب (ونفس الحاجة لقسم القُرّاء).
 *   1) أحدث ريل في الحساب له الأولوية، لكن أي ريل جديد يستنى برّه المكتبة لحد ما ملف صوته يبقى موجود.
 *   2) باقي الأماكن بتتملي بأعلى مشاهدات من الباقيين.
 *   3) الحساب المليان: الريل الجديد لما صوته يجهز يدخل، والأقدم بالتاريخ يخرج ومعاه ملف صوته (واحد قصاد واحد).
 * في قسم القُرّاء بس: التلاوة اللي ليها ملف صوت متحمّل ليه مكانه الأول، ومايتشالش غير لو مفيش مكان خالص.
 * المرشحين اللي ليهم مكان بس بيتسجلوا في pendingAudio، وaudio.mjs بيجهّز صوتهم للتحديث اللي بعده.
 *
 * المسار الشغال (متجرب 2026-12-07):
 *   1) https://www.instagram.com/<handle>/embed/  → المتابعين + البوستات + آخر الريلز بكودها ووقت نشرها (وبيحدد الفيديو)
 *   2) https://www.instagram.com/reel/<code>/embed/captioned/ → عدد المشاهدات + الكابشن
 * صفحة البروفايل العادية بتحوّل لتسجيل الدخول، ومحركات البحث مش بترجّع كودات، فالاتنين اتجاهلوا.
 * أي فشل بيتمسك لوحده: الصف اللي فشل بيفضل بأرقامه القديمة وبيتعلم إنه مش محدث.
 */
import { readFile, writeFile, rename, unlink, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const DATA = path.join(process.cwd(), 'data.json');
const AUDIO_DIR = path.join(process.cwd(), 'assets', 'audio');
const CAP = 7; // سقف كل حساب: ٧ ريل بالكتير
// سقف القُرّاء أعلى، عشان كل تلاوة جديدة للقارئ تلاقي مكان من غير ما تشيل تلاوة قديمة.
// كل تلاوة ≈ ٥٠٠ كيلوبايت mp3، فالسقف ده هو اللي بيحدد حجم الموقع.
const READER_CAP = 12;
const retiredAudio = new Set();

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
    // الحسابات: الريل اللي ليه ملف صوت عمره ما بيتشال، فلو مفيش مكان الأحدث بيستنى
    if (!(keepAllProtected && keep.size >= cap)) {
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

// بنثق في نتيجة التحويل من audio.mjs بس لو الملف نفسه موجود على الديسك.
const audioName = file => typeof file === 'string' && /^[A-Za-z0-9._-]+\.mp3$/i.test(file);
async function hasAudio(file) {
  if (!audioName(file)) return false;
  try {
    const s = await stat(path.join(AUDIO_DIR, file));
    return s.isFile() && s.size > 0;
  } catch { return false; }
}

/** نفس الاختيار للحسابات والقرّاء. المرشح الجديد ميدخلش الاختيار من غير ملف صوت جاهز. */
// مفتاح المقارنة: ريلز إنستجرام ليها code، وتلاوات الأرشيف/mp3quran ملهاش — فبنستخدم id أو اسم الملف
const keyOf = r => r.code || r.id || r.file;

/**
 * التلاوات اللي عنوانها عام («تلاوة» أو «تلاوة ٣») بيترقّموا على ترتيب العرض نفسه.
 * الترتيب في data.json هو اللي بيتعرض في صفحة القارئ (الأعلى مشاهدات الأول)، فلو الأرقام
 * فضلت زي ما اتكتبت أول مرة تطلع «تلاوة ٣» قبل «تلاوة ٢». الدالة دي بتخلّي الرقم دايمًا
 * متطابق مع مكان التلاوة في الصفحة، وبتتنفذ في كل تحديث فمفيش ترقيم قديم بيرجع تاني.
 */
const GENERIC_TITLE = /^تلاوة(?:\s*[0-9٠-٩]+)?$/;
function renumberRecitations(audios) {
  let n = 0;
  for (const a of audios || []) {
    if (!a || typeof a.title !== 'string') continue;
    if (!GENERIC_TITLE.test(a.title.trim())) continue;
    n++;
    a.title = 'تلاوة ' + n;
  }
  return audios;
}

/**
 * عنوان مقروء للتلاوة من كابشن الريل. الكابشن بيرجع من إنستجرام بشكل خام فيه
 * «> اسم الحساب» في الأول وهاشتاجات وإيموجي في الآخر، ولما كان بيتقص على ٦٠ حرف
 * كان العنوان بيطلع نصه كلام ونصه هاشتاج. الدالة دي بتنضّفه: بتشيل اسم الحساب،
 * وبتحوّل هاشتاج السورة لاسم سورة لو الكابشن كله هاشتاجات، وبتقصّ على آخر كلمة كاملة.
 */
function cleanCaptionTitle(topic, handle) {
  let t = String(topic || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  if (handle) {
    const h = String(handle).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    t = t.replace(new RegExp('^>\\s*' + h + '\\s*', 'i'), '');
  }
  t = t.replace(/^>\s*/, '');
  const surahTag = t.match(/#سورة_([^\s#]+)/);
  let core = t
    .replace(/#[^\s#]+/g, ' ')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2190}-\u{2BFF}\uFE0F\u200e\u200f]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s،,.\-–—:|]+|[\s،,.\-–—:|]+$/g, '')
    .trim();
  // التطبيق عربي: لو فيه كلام عربي بنشيل المقاطع اللاتينية اللي جوه الكابشن
  const arabicCore = /[\u0621-\u064A]/.test(core) ? core.replace(/[A-Za-z][A-Za-z'’,.\-\s]*/g, ' ').replace(/(^|\s)[_\-.,:|0-9٠-٩]+(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim() : core;
  core = arabicCore || core;
  if (!core) return surahTag ? ('سورة ' + surahTag[1].replace(/_/g, ' ')).slice(0, 60).trim() : '';
  // اسم السورة أقصر وأوضح عنوان لتلاوة، ولو جنبه نطاق آيات بناخده معاه
  const sm = core.match(/سورة\s+([\u0621-\u064A][^\s،.|:؛]*)((?:\s*[٠-٩0-9]{1,3}\s*[-–]\s*[٠-٩0-9]{1,3})?)/);
  if (sm) return ('سورة ' + sm[1] + (sm[2] || '')).trim().slice(0, 60);
  if (core.length <= 60) return core;
  const cut = core.slice(0, 60);
  // لو في فاصلة قريبة من القص، نوقف عندها بدل ما نوقف في نص جملة
  const comma = Math.max(cut.lastIndexOf('،'), cut.lastIndexOf('؛'), cut.lastIndexOf('.'));
  if (comma >= 25) return cut.slice(0, comma).trim();
  const sp = cut.lastIndexOf(' ');
  return (sp > 10 ? cut.slice(0, sp) : cut).trim();
}

/** وقت نشر الريل من الكود نفسه (كود إنستجرام جواه الوقت)، عشان ريلز كتير مش متسجل ليها تاريخ. */
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
export function codeTime(code) {
  if (!/^[A-Za-z0-9_-]{10,12}$/.test(code || '')) return 0;
  let n = 0n;
  for (const ch of code) n = n * 64n + BigInt(B64.indexOf(ch));
  const t = Number(n >> 23n) + 1314220021721;
  return t > 1.28e12 && t < Date.now() + 2 * 86400000 ? t : 0;
}

/**
 * التبديل في الحسابات المليانة: الريل الجديد اللي صوته جاهز يدخل، وأقدم ريل يخرج بداله.
 * واحد قصاد واحد، ومرة واحدة في التحديث لكل حساب، ولازم الجديد يكون أحدث من كل اللي في المكتبة.
 */
export function swapPair(mineCodes, readyCodes) {
  const lib = mineCodes.map(c => ({ c, t: codeTime(c) })).filter(x => x.t).sort((a, b) => a.t - b.t);
  if (lib.length < 2 || lib.length !== mineCodes.length) return null;
  const fresh = readyCodes.filter(c => !mineCodes.includes(c)).map(c => ({ c, t: codeTime(c) }))
    .filter(x => x.t > lib[lib.length - 1].t).sort((a, b) => b.t - a.t)[0];
  return fresh ? { in: fresh.c, out: lib[0].c } : null;
}

async function applySelection(owner, mine, discovered, newestCode, data, kind) {
  const isReader = kind === 'reader';
  const known = new Set(mine.map(keyOf));
  const own = q => q.handle === owner.handle && q.kind === kind;
  const saved = (data.pendingAudio || []).filter(own);
  if (!discovered.length && !saved.length) return { added: 0, removed: 0 };
  if (!newestCode) newestCode = saved.find(q => q.newest)?.code;

  const pending = new Map(saved.filter(q => !known.has(q.code)).map(q => [q.code, q]));
  const fresh = new Map(discovered.map(d => [d.code, d]));
  for (const d of discovered) {
    if (known.has(d.code)) continue;
    const old = pending.get(d.code);
    pending.set(d.code, {
      ...old, kind, handle: owner.handle, code: d.code,
      views: d.views ?? old?.views ?? null, topic: d.topic || old?.topic || '',
      takenAt: d.takenAt || old?.takenAt || '',
    });
  }
  const ready = new Map();
  for (const q of pending.values()) {
    if (await hasAudio(q.file)) ready.set(q.code, q);
  }
  if (!discovered.length && !ready.size) return { added: 0, removed: 0 };

  const existing = [];
  for (const r of mine) {
    const d = fresh.get(keyOf(r));
    existing.push({
      code: keyOf(r), views: d?.views ?? r.views, takenAt: d?.takenAt || r.takenAt || '', inLibrary: true,
      protected: await hasAudio(r.file),
    });
  }
  const keep = pickTop([...existing, ...ready.values()], newestCode, isReader ? READER_CAP : CAP, true);
  if (!isReader && mine.length >= CAP && mine.every(r => keep.has(keyOf(r)))) {
    const sw = swapPair(mine.map(keyOf), [...ready.keys()]);
    if (sw) { keep.delete(sw.out); keep.add(sw.in); log(`  ⇄ ${owner.handle}: دخل ${sw.in} وخرج الأقدم ${sw.out}`); }
  }
  const library = isReader ? owner.audios : data.reels;
  let removed = 0, added = 0;
  for (const r of mine) {
    if (keep.has(keyOf(r))) {
      if (!r.takenAt && fresh.get(keyOf(r))?.takenAt) r.takenAt = fresh.get(keyOf(r)).takenAt;
      continue;
    }
    library.splice(library.indexOf(r), 1);
    if (r.file) retiredAudio.add(r.file);
    removed++;
  }
  const admitted = [];
  for (const c of ready.values()) {
    if (!keep.has(c.code)) continue;
    const url = 'https://www.instagram.com/reel/' + c.code + '/';
    const meta = { code: c.code, views: c.views ?? 0, viewsLabel: fmt(c.views), takenAt: c.takenAt, file: c.file, duration: c.duration ?? null };
    library.push(isReader ? {
      ...meta, id: 'au-' + owner.handle + '-' + c.code, title: cleanCaptionTitle(c.topic, owner.igHandle || owner.handle) || 'تلاوة', sourceUrl: url,
    } : {
      ...meta, handle: owner.handle, url, topic: c.topic, section: owner.section || '', kind: owner.kind || 'عادية',
      lastChecked: today, stale: false,
    });
    admitted.push(c);
    pending.delete(c.code);
    added++;
  }

  // بنطّلب الصوت للمرشحين اللي فعلاً ممكن يدخلوا، مش لكل اللي ظهر في الإيمبد.
  const wouldKeep = pickTop([
    ...existing.filter(r => keep.has(r.code)),
    ...admitted.map(c => ({ ...c, inLibrary: true })),
    ...pending.values(),
  ], newestCode, CAP, true);
  // حساب مليان: أحدث ريل نزل (لو أحدث من كل اللي في المكتبة) بنجهّز صوته عشان ياخد مكان الأقدم
  if (!isReader && keep.size >= CAP) {
    const sw = swapPair([...keep], [...pending.keys()]);
    if (sw) wouldKeep.add(sw.in);
  }
  const next = [];
  for (const q of pending.values()) {
    if (!wouldKeep.has(q.code)) continue;
    next.push({ ...q, newest: q.code === newestCode });
  }
  const queued = new Set(next.map(q => q.code));
  for (const q of saved) {
    if (!queued.has(q.code) && q.file) retiredAudio.add(q.file);
  }
  if (JSON.stringify(saved) !== JSON.stringify(next)) {
    data.pendingAudio = [...(data.pendingAudio || []).filter(q => !own(q)), ...next];
  }
  return { added, removed };
}

async function getDiscovery(handle) {
  const p = await profileEmbed(handle);
  const discovered = [];
  for (const it of p.items.slice(0, 8)) {
    try { discovered.push({ ...it, ...(await reelInfo(it.code)) }); }
    catch { discovered.push({ ...it, views: null, topic: '' }); }
    await sleep(delayMs);
  }
  return { ...p, discovered };
}

/** القُرّاء بيتحدّثوا بنفس بوابة الصوت، مع الحفاظ على أولوية التلاوات الموجودة بملف فعلي. */
async function refreshReader(rd, data) {
  let touched = 0;
  for (const a of rd.audios) {
    try { const info = await reelInfo(a.code); if (info.views !== a.views) touched++; a.views = info.views; a.viewsLabel = fmt(info.views); } catch {}
    await sleep(delayMs);
  }
  let discovered = [];
  try {
    // بعض القُرّاء اسمهم في التطبيق مش نفس حساب إنستجرام بتاعهم، فبنستخدم igHandle لو موجود
    const p = await getDiscovery(rd.igHandle || rd.handle);
    if (p.followers) rd.followers = fmt(p.followers);
    discovered = p.discovered;
    rd.lastChecked = today; rd.stale = false;
  } catch { rd.stale = true; }
  const { added, removed } = await applySelection(rd, [...rd.audios], discovered, discovered[0]?.code, data, 'reader');
  rd.audios.sort((x, y) => (y.views || 0) - (x.views || 0));
  renumberRecitations(rd.audios);
  return { touched, added, removed };
}

async function main() {
  const raw = await readFile(DATA, 'utf8');
  let data;
  try { data = JSON.parse(raw); } catch (e) { console.error('data.json مش مقروء، مش هكتب فيه حاجة:', e.message); process.exit(1); }
  if (!Array.isArray(data.accounts) || !Array.isArray(data.reels)) { console.error('data.json ناقص accounts/reels، وقفت.'); process.exit(1); }
  if (data.pendingAudio !== undefined && !Array.isArray(data.pendingAudio)) throw new Error('pendingAudio مش قائمة، مش هكتب حاجة');
  const pendingBefore = JSON.stringify(data.pendingAudio || []);
  log(`السقف: ${CAP} ريل لكل حساب (الجديد بيدخل لما صوته يبقى جاهز)`);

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

    let discovered = [];
    try {
      const p = await getDiscovery(acc.handle);
      if (p.followers) {
        if (acc.followersCount !== p.followers) accChanged++;
        acc.followers = fmt(p.followers); acc.followersCount = p.followers;
        if (p.posts) acc.posts = p.posts;
        accOk = true;
      }
      discovered = p.discovered;
      acc.discovery = discovered.length ? 'ok' : 'no-results';
    } catch (e) { acc.discovery = 'failed'; lastErr = lastErr || e.message; }
    const r = await applySelection(acc, mine, discovered, discovered[0]?.code, data, 'reel');
    addedTotal += r.added; removedTotal += r.removed;
    const now = data.reels.filter(x => x.handle === acc.handle).length;
    if (discovered.length && data.reels.filter(x => x.handle === acc.handle && !x.file).length > CAP) overCap++;
    if (r.added || r.removed) log(`  ↻ ${acc.handle}: +${r.added} / -${r.removed} (بقى ${now})`);

    if (accOk) { acc.lastChecked = today; acc.stale = false; ok++; }
    else { acc.stale = true; failed++; }
    const count = data.reels.filter(r => r.handle === acc.handle).length;
    log(`${accOk ? '✓' : '✗'} ${acc.handle}: ${count} ريل، اتغير ${accChanged}` + (accOk ? '' : ` — ${lastErr}`));
  }

  const readerProblems = [];
  if (!only.length && !limit) {
    for (const rd of data.readers || []) {
      const r = await refreshReader(rd, data);
      if (r.removed > r.added) readerProblems.push(`${rd.handle}: اتشال ${r.removed} واتضاف ${r.added}`);
      addedTotal += r.added; removedTotal += r.removed; changed += r.touched;
      log(`✓ قارئ ${rd.handle}: اتغير ${r.touched}، +${r.added} / -${r.removed}`);
    }
  }
  data.accounts.sort((a, b) => (b.followersCount || 0) - (a.followersCount || 0));
  data.reels.sort((a, b) => (b.views || 0) - (a.views || 0));
  if (ok > 0) data.updated = today;
  const report = { date: today, accounts: targets.length, ok, failed, changedReels: changed, addedReels: addedTotal, removedReels: removedTotal, cap: CAP };
  data.lastRun = report;
  log('النتيجة:', JSON.stringify(report));
  if (overCap) { console.error(`فيه ${overCap} حساب عدى السقف ${CAP} — دي حاجة غلط في الكود`); process.exitCode = 3; }

  // الترقيم بيتظبط على ترتيب العرض قبل أي كتابة، حتى لو الترتيب اتغير من برّه الدالة.
  for (const rd of data.readers || []) renumberRecitations(rd.audios);

  // حراسة القرّاء: لو قارئ اتشال منه تلاوات أكتر من اللي اتضاف، أو فيه تلاوة من غير ملف، نقف من غير ما نكتب.
  for (const rd of data.readers || []) {
    for (const a of rd.audios || []) {
      if (!a.file || !(await hasAudio(a.file))) readerProblems.push(`${rd.handle}: تلاوة من غير ملف (${a.id || a.file || '؟'})`);
    }
  }
  if (readerProblems.length) {
    console.error('حراسة القرّاء وقفت الكتابة:\n - ' + readerProblems.join('\n - '));
    process.exitCode = 4;
    return;
  }

  // أمان: مفيش حساب عدد ريلزه يقل عن اللي كان عنده، ولا ريل يدخل من غير ملف صوت. لو حصل نقف من غير ما نكتب ولا نمسح.
  const countBy = list => list.reduce((m, r) => m.set(r.handle, (m.get(r.handle) || 0) + 1), new Map());
  const was = countBy(JSON.parse(raw).reels), nowBy = countBy(data.reels), oldCodes = new Set(JSON.parse(raw).reels.map(r => r.handle + '|' + keyOf(r)));
  const bad = [...was].filter(([h, n]) => (nowBy.get(h) || 0) < n).map(([h, n]) => `${h}: كان ${n} وبقى ${nowBy.get(h) || 0}`);
  for (const r of data.reels) if (!oldCodes.has(r.handle + '|' + keyOf(r)) && !(await hasAudio(r.file))) bad.push(`${r.handle}: ريل جديد من غير صوت ${r.code}`);
  if (bad.length) { console.error('حراسة الريلز وقفت الكتابة:\n - ' + bad.join('\n - ')); process.exitCode = 5; return; }

  if (dry) { log('dry-run: مش هكتب الملف'); return; }
  if (!ok && !addedTotal && pendingBefore === JSON.stringify(data.pendingAudio || [])) { log('مفيش أي نجاح — مش هكتب الملف عشان البيانات القديمة تفضل زي ما هي.'); process.exitCode = 2; return; }
  const tmp = DATA + '.tmp';
  await writeFile(tmp, JSON.stringify(data, null, 1) + '\n', 'utf8');
  await rename(tmp, DATA);
  // الحذف بعد حفظ البيانات، ومن غير ما نمسح ملف لسه مرتبط بريل أو تلاوة تانية.
  const liveFiles = new Set([
    ...data.reels, ...(data.readers || []).flatMap(rd => rd.audios), ...(data.pendingAudio || []),
  ].map(r => r.file));
  for (const f of retiredAudio) {
    if (audioName(f) && !liveFiles.has(f)) await unlink(path.join(AUDIO_DIR, f)).catch(() => {});
  }
  log('data.json اتحدث.');
  if (failed && !ok) process.exitCode = 2;
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) : false;
if (invoked) main().catch(e => { console.error('فشل غير متوقع:', e); process.exit(1); });
