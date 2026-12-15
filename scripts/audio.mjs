#!/usr/bin/env node
/**
 * تنزيل صوت الريلز (من غير تسجيل دخول) وتحويله mp3 في assets/audio.
 *
 *   node scripts/audio.mjs                  # المستنيين واللي ناقصه صوت في المكتبة (لحد 40 في المرة)
 *   node scripts/audio.mjs --limit 10       # عدد أقل
 *   node scripts/audio.mjs --only a,b,c     # حسابات محددة
 *   node scripts/audio.mjs --dry-run        # يعرض من غير ما ينزّل ولا يكتب
 *   node scripts/audio.mjs --retry          # يحاول تاني في اللي فشل قبل كده
 *
 * المسار الشغال:
 *   1) https://www.instagram.com/reel/<code>/embed/captioned/  → رابط الفيديو (video_url)
 *   2) تنزيل الـmp4 في مجلد مؤقت
 *   3) ffmpeg → assets/audio/<handle>-<code>.mp3  (مونو 48k زي باقي ملفات الصوت)
 *   4) ffprobe → الطول بالثواني → data.json: file + duration، وشيل noAudio
 *
 * اللي بيفشل بيتكتب فيه audioError وaudioTried، ومش بيتحاول تاني قبل ما يعدي
 * RETRY_DAYS يوم، عشان الريلز الميتة أو المقفولة ما تاخدش طلبات كل يوم.
 * الريل المستني بيفضل برّه المكتبة بعد التنزيل، وrefresh.mjs بيدخله لو اتختار في التشغيل اللي بعده.
 */
import { readFile, writeFile, rename, mkdir, stat, mkdtemp, rm, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import os from 'node:os';

const run = promisify(execFile);
const UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const DATA = path.join(process.cwd(), 'data.json');
const AUDIO_DIR = path.join(process.cwd(), 'assets', 'audio');
const RETRY_DAYS = 7;

const args = process.argv.slice(2);
const getArg = (n, d = '') => {
  const i = args.indexOf('--' + n);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d;
};
const only = getArg('only').split(',').map(s => s.trim()).filter(Boolean);
const limit = Number(getArg('limit', '40')) || 40;
const dry = args.includes('--dry-run');
const forceRetry = args.includes('--retry');
const delayMs = Number(getArg('delay', '1200')) || 1200;
const today = new Date().toISOString().slice(0, 10);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(...a);
const daysAgo = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

/** بيفك الـescaping اللي في صفحات إنستجرام (بيكرر لحد ما النص يثبت) */
function unesc(s) {
  let prev;
  do {
    prev = s;
    s = s.replace(/\\u0026/g, '&').replace(/\\\//g, '/').replace(/\\u003C/gi, '<');
  } while (s !== prev);
  return s;
}

async function fetchText(url, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 25000);
      const r = await fetch(url, {
        headers: { 'user-agent': UA, 'accept-language': 'ar,en;q=0.8', accept: 'text/html,application/xhtml+xml' },
        redirect: 'follow',
        signal: ctrl.signal,
      });
      clearTimeout(t);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) {
      lastErr = e;
      await sleep(1500 * (i + 1));
    }
  }
  throw lastErr;
}

/** رابط الفيديو من صفحة إيمبد الريل */
async function videoUrl(code) {
  const html = await fetchText(`https://www.instagram.com/reel/${code}/embed/captioned/`);
  const text = unesc(html).replace(/\\"/g, '"');
  const m = text.match(/video_url\s*"?\s*:\s*"?(https:\/\/[^"\\\s]+\.mp4[^"\\\s]*)/);
  if (m) return m[1];
  if (/may be broken|may have been removed|isn.t available|Sorry, this page/i.test(text)) {
    throw new Error('الريل مش متاح (اتشال أو الحساب اتقفل)');
  }
  throw new Error('مفيش رابط فيديو في صفحة الريل');
}

/**
 * الطريق التاني لصوت الريل: yt-dlp.
 * صفحة الإيمبد بترجّع video_url من غير توقيع صالح (CDN بيرد 403 «Bad URL hash»)،
 * وyt-dlp بيجيب الملف من مسار تاني وبيتحدّث باستمرار مع تغييرات إنستجرام.
 * لو مش متنصّب، السكربت بيكمل على طريق الإيمبد زي الأول.
 */
let YT = null;
/** بيدوّر على yt-dlp على الجهاز، ولو مش موجود بينزّله مرة واحدة في مجلد مؤقت (زي ما GitHub Actions محتاج). */
async function ensureYtDlp() {
  if (YT) return YT;
  try { await run('yt-dlp', ['--version'], { timeout: 30000 }); YT = 'yt-dlp'; return YT; } catch {}
  const dir = path.join(os.tmpdir(), 'hamsa-yt-dlp');
  const bin = path.join(dir, 'yt-dlp');
  try {
    const s = await stat(bin);
    if (s.isFile() && s.size > 100000) { YT = bin; return YT; }
  } catch {}
  await mkdir(dir, { recursive: true });
  const r = await fetch('https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp', {
    headers: { 'user-agent': UA, accept: '*/*' }, redirect: 'follow',
  });
  if (!r.ok) throw new Error('تنزيل yt-dlp: HTTP ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 100000) throw new Error('ملف yt-dlp طلع صغير أوي');
  await writeFile(bin, buf, { mode: 0o755 });
  YT = bin;
  return YT;
}

async function ytDownload(code, dir) {
  const bin = await ensureYtDlp();
  const out = path.join(dir, 'yt-' + code + '.%(ext)s');
  await run(bin, [
    '--no-warnings', '--no-playlist', '-q', '--no-progress',
    '-f', 'ba/b', '-o', out,
    `https://www.instagram.com/reel/${code}/`,
  ], { timeout: 240000, maxBuffer: 4 << 20 });
  const files = (await readdir(dir)).filter(f => f.startsWith('yt-' + code + '.'));
  if (!files.length) throw new Error('yt-dlp مارجّعش ملف');
  return path.join(dir, files[0]);
}

async function download(url, dest) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 120000);
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: '*/*' }, redirect: 'follow', signal: ctrl.signal });
  clearTimeout(t);
  if (!r.ok) throw new Error('تنزيل الفيديو: HTTP ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 20000) throw new Error('الفيديو صغير أوي (' + buf.length + ' بايت)');
  await writeFile(dest, buf);
  return buf.length;
}

async function toMp3(mp4, mp3) {
  try {
    await run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', mp4,
      '-vn', '-c:a', 'libmp3lame', '-b:a', '48k', '-ac', '1', '-ar', '44100',
      mp3,
    ], { maxBuffer: 4 << 20 });
  } catch (e) {
    // الفيديو اللي مفيش فيه مسار صوت خالص (ريل صامت) مش هينفع منه mp3، ومفيش فايدة نعيد المحاولة كل يوم.
    if (/does not contain any stream|no audio/i.test(String(e.stderr || e.message || ''))) {
      throw new Error('الريل من غير صوت (مفيش مسار صوت في الفيديو)');
    }
    throw e;
  }
  return await inspectMp3(mp3);
}

async function inspectMp3(mp3) {
  const s = await stat(mp3);
  if (!s.isFile() || s.size < 15000) throw new Error('الـmp3 طلع صغير أوي (' + s.size + ' بايت)');
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=duration', '-of', 'default=nw=1:nk=1', mp3,
  ]);
  const dur = Number(String(stdout).trim());
  if (!Number.isFinite(dur) || dur < 1) throw new Error('مش عارف أقرا طول الملف');
  return { bytes: s.size, duration: Math.round(dur * 10) / 10 };
}

const safeName = h => String(h).replace(/[^A-Za-z0-9._-]/g, '_');

/** قائمة الشغل: المستنيين برّه المكتبة، وبعدهم الريلز والتلاوات الموجودة. */
function collect(data) {
  const items = (data.pendingAudio || []).map(q => ({ handle: q.handle, code: q.code, item: q }));
  for (const r of data.reels || []) items.push({ kind: 'reel', handle: r.handle, code: r.code, item: r });
  for (const rd of data.readers || []) {
    for (const a of rd.audios || []) items.push({ kind: 'audio', handle: rd.handle, code: a.code, item: a });
  }
  return items;
}

async function main() {
  try {
    await run('ffmpeg', ['-version']);
  } catch {
    console.error('ffmpeg مش موجود. نصّبه الأول: sudo apt-get install -y ffmpeg');
    process.exit(1);
  }

  let data;
  try {
    data = JSON.parse(await readFile(DATA, 'utf8'));
  } catch (e) {
    console.error('data.json مش مقروء، مش هكتب فيه حاجة:', e.message);
    process.exit(1);
  }

  const before = JSON.stringify(data);
  if (data.pendingAudio !== undefined && !Array.isArray(data.pendingAudio)) throw new Error('pendingAudio مش قائمة، مش هكتب حاجة');
  const cutoff = daysAgo(RETRY_DAYS);
  const selected = collect(data).filter(x => /^[A-Za-z0-9_-]+$/.test(x.code || '') && (!only.length || only.includes(x.handle)));
  const todo = [];
  for (const x of selected) {
    if (x.item.file && /^[A-Za-z0-9._-]+\.mp3$/i.test(x.item.file)) {
      try {
        const s = await stat(path.join(AUDIO_DIR, x.item.file));
        if (s.isFile() && s.size > 0) continue;
      } catch {}
    }
    if (!forceRetry && x.item.audioTried && x.item.audioTried > cutoff) continue;
    todo.push(x);
  }
  // تلاوات القُرّاء الأول: دي اللي المستخدمة مستنياها في قسم القرآن، والباقي بعده.
  const readerHandles = new Set((data.readers || []).map(r => r.handle));
  todo.sort((a, b) => Number(readerHandles.has(b.handle)) - Number(readerHandles.has(a.handle)));
  const total = todo.length;
  const batch = todo.slice(0, limit);
  log(`ناقصه صوت: ${total} — هحاول في ${batch.length} النهاردة` + (dry ? ' (تجربة من غير تنزيل)' : ''));
  if (dry) {
    for (const x of batch) log(`… ${x.handle} ${x.code}: هيتفحص (تجربة)`);
    log('dry-run: مش هكتب حاجة');
    return;
  }

  if (batch.length) await mkdir(AUDIO_DIR, { recursive: true });
  const tmpDir = batch.length ? await mkdtemp(path.join(path.dirname(AUDIO_DIR), '.hamsa-audio-')) : null;
  let ok = 0, failed = 0, skipped = 0;
  const saveAudio = (x, file, duration) => {
    x.item.file = file;
    x.item.duration = duration;
    delete x.item.noAudio;
    delete x.item.audioError;
    x.item.audioTried = today;
  };
  try {
    for (const x of batch) {
      const file = `${safeName(x.handle)}-${x.code}.mp3`;
      const mp3 = path.join(AUDIO_DIR, file);
      const mp4 = path.join(tmpDir, 'video.mp4');
      const tmpMp3 = path.join(tmpDir, 'audio.mp3');

      // لو تحويل سابق خلص قبل ما البيانات تتحفظ، نربط الملف بعد ما نتأكد إن فيه صوت.
      try {
        const info = await inspectMp3(mp3);
        saveAudio(x, file, info.duration);
        skipped++;
        log(`= ${x.handle} ${x.code}: الملف موجود خلاص`);
        continue;
      } catch {}

      let lastErr = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          let source = null, bytes = 0, how = 'الإيمبد';
          try {
            source = await ytDownload(x.code, tmpDir);
            how = 'yt-dlp';
          } catch (e) { lastErr = e; }
          if (!source) {
            const url = await videoUrl(x.code);
            await sleep(400);
            bytes = await download(url, mp4);
            source = mp4;
            how = 'الإيمبد';
          }
          const info = await toMp3(source, tmpMp3);
          // ظهور اسم الملف النهائي معناه إن التحويل وفحص الصوت خلصوا بنجاح.
          await rename(tmpMp3, mp3);
          saveAudio(x, file, info.duration);
          ok++;
          log(`✓ ${x.handle} ${x.code}: ${file}، ${info.duration}s، ${Math.round(info.bytes / 1024)}KB` + (bytes ? ` (فيديو ${Math.round(bytes / 1024 / 1024 * 10) / 10}MB)` : ` (${how})`));
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e;
          // الرابط ممكن تنتهي صلاحيته، فبنجرب برابط جديد.
          if (attempt === 1) await sleep(1500);
        }
      }
      if (lastErr) {
        failed++;
        const msg = String(lastErr.message || lastErr);
        x.item.audioError = msg.slice(0, 120);
        // لو الريل اتشال أو مفيش رابط، نستنى أسبوع. أخطاء الشبكة تتعاد التشغيل الجاي.
        const permanent = /مش متاح|مفيش رابط|من غير صوت/.test(msg);
        if (permanent) x.item.audioTried = today;
        log(`✗ ${x.handle} ${x.code}: ${x.item.audioError}` + (permanent ? '' : ' (هيحاول تاني بكرة)'));
      }
      await sleep(delayMs);
    }
  } finally {
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  }

  const summary = { date: today, wanted: total, tried: batch.length, ok, existing: skipped, failed };
  log('ملخص الصوت:', JSON.stringify(summary));
  if (before === JSON.stringify(data)) {
    log('مفيش تغييرات في بيانات الصوت.');
    if (failed) process.exitCode = 3;
    return;
  }
  data.lastAudio = summary;
  const tmp = DATA + '.tmp';
  await writeFile(tmp, JSON.stringify(data, null, 1) + '\n', 'utf8');
  await rename(tmp, DATA);
  log('data.json اتحدث.');
  if (failed && !ok && !skipped) process.exitCode = 3;
}

main().catch(e => { console.error('فشل غير متوقع:', e); process.exit(1); });
