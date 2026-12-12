#!/usr/bin/env node
/**
 * تنزيل صوت الريلز (من غير تسجيل دخول) وتحويله mp3 في assets/audio.
 *
 *   node scripts/audio.mjs                  # كل اللي ناقصه صوت (بحد أقصى 40 في المرة)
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
 * لو الريل مش موجود أو اتشال، بيتبقى من غير صوت والتطبيق بيعرضه عادي.
 */
import { readFile, writeFile, rename, mkdir, stat, unlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';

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
  await run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', mp4,
    '-vn', '-c:a', 'libmp3lame', '-b:a', '48k', '-ac', '1', '-ar', '44100',
    mp3,
  ], { maxBuffer: 4 << 20 });
  const s = await stat(mp3);
  if (s.size < 15000) throw new Error('الـmp3 طلع صغير أوي (' + s.size + ' بايت)');
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', mp3,
  ]);
  const dur = Number(String(stdout).trim());
  if (!Number.isFinite(dur) || dur < 1) throw new Error('مش عارف أقرا طول الملف');
  return { bytes: s.size, duration: Math.round(dur * 10) / 10 };
}

const safeName = h => String(h).replace(/[^A-Za-z0-9._-]/g, '_');

/** قائمة الشغل: ريلز + تلاوات القرّاء اللي من غير ملف صوت */
function collect(data) {
  const items = [];
  for (const r of data.reels || []) items.push({ kind: 'reel', handle: r.handle, code: r.code, item: r });
  for (const rd of data.readers || []) {
    for (const a of rd.audios || []) items.push({ kind: 'audio', handle: rd.handle, code: a.code, item: a });
  }
  return items;
}

async function main() {
  await mkdir(AUDIO_DIR, { recursive: true });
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

  const cutoff = daysAgo(RETRY_DAYS);
  let todo = collect(data).filter(x => x.code && !x.item.file);
  if (only.length) todo = todo.filter(x => only.includes(x.handle));
  if (!forceRetry) todo = todo.filter(x => !x.item.audioTried || x.item.audioTried < cutoff);
  const total = todo.length;
  todo = todo.slice(0, limit);

  log(`ناقصه صوت: ${total} — هحاول في ${todo.length} النهاردة` + (dry ? ' (تجربة من غير تنزيل)' : ''));

  let ok = 0, failed = 0, skipped = 0;
  for (const x of todo) {
    const file = `${safeName(x.handle)}-${x.code}.mp3`;
    const mp3 = path.join(AUDIO_DIR, file);
    const mp4 = path.join(tmpdir(), `hamsa-${x.code}.mp4`);

    // الملف موجود على الديسك خلاص؟ نربطه ونمشي
    try {
      const s = await stat(mp3);
      if (s.size > 15000) {
        x.item.file = file;
        if (!x.item.duration) {
          try {
            const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', mp3]);
            const d = Number(String(stdout).trim());
            if (Number.isFinite(d) && d > 0) x.item.duration = Math.round(d * 10) / 10;
          } catch {}
        }
        delete x.item.noAudio;
        delete x.item.audioError;
        skipped++;
        log(`= ${x.handle} ${x.code}: الملف موجود خلاص`);
        continue;
      }
    } catch {}

    if (dry) { log(`… ${x.handle} ${x.code}: هينزل (تجربة)`); continue; }

    let lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const url = await videoUrl(x.code);
        await sleep(400);
        const bytes = await download(url, mp4);
        const info = await toMp3(mp4, mp3);
        x.item.file = file;
        x.item.duration = info.duration;
        delete x.item.noAudio;
        delete x.item.audioError;
        x.item.audioTried = today;
        ok++;
        log(`✓ ${x.handle} ${x.code}: ${file} — ${info.duration}s، ${Math.round(info.bytes / 1024)}KB (فيديو ${Math.round(bytes / 1024 / 1024 * 10) / 10}MB)`);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        // رابط الفيديو في إنستجرام بيفضل صالح شوية وبعدين بيرجع 403؛
        // محاولة تانية بترجع رابط جديد من نفس صفحة الريل
        if (attempt === 1) await sleep(1500);
      }
    }
    if (lastErr) {
      failed++;
      const msg = String(lastErr.message || lastErr);
      x.item.audioError = msg.slice(0, 120);
      // الأخطاء الدايمة (الريل اتشال / مفيش رابط) بنستنا أسبوع قبل ما نجرّب تاني.
      // 403 من سيرفر الفيديو أو مشكلة نت بتتعاد تاني في التشغيل اللي بعده.
      const permanent = /مش متاح|مفيش رابط/.test(msg);
      if (permanent) x.item.audioTried = today;
      log(`✗ ${x.handle} ${x.code}: ${x.item.audioError}` + (permanent ? '' : ' (هيحاول تاني بكرة)'));
    }
    await unlink(mp4).catch(() => {});
    await sleep(delayMs);
  }

  const summary = { date: today, wanted: total, tried: todo.length, ok, existing: skipped, failed };
  log('ملخص الصوت:', JSON.stringify(summary));
  data.lastAudio = summary;

  if (dry) { log('dry-run: مش هكتب حاجة'); return; }
  if (!ok && !skipped) { log('مفيش أي ملف صوت جديد — data.json زي ما هو.'); process.exitCode = 3; return; }
  const tmp = DATA + '.tmp';
  await writeFile(tmp, JSON.stringify(data, null, 1) + '\n', 'utf8');
  await rename(tmp, DATA);
  log('data.json اتحدث.');
}

main().catch(e => { console.error('فشل غير متوقع:', e); process.exit(1); });
