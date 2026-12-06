#!/usr/bin/env node
/**
 * بيعيد كتابة النسخة الاحتياطية من البيانات اللي جوه index.html
 * عشان لو الشبكة وقعت والصفحة مش قادرة تقرا data.json، تفضل شغالة.
 *   node scripts/build.mjs
 */
import { readFile, writeFile } from 'node:fs/promises';

const data = await readFile('data.json', 'utf8');
JSON.parse(data); // نتأكد إنه JSON سليم قبل أي كتابة
const html = await readFile('index.html', 'utf8');
const re = /(<script id="fallback" type="application\/json">)([\s\S]*?)(<\/script>)/;
if (!re.test(html)) { console.error('مش لاقي <script id="fallback"> جوه index.html'); process.exit(1); }
const safe = data.replace(/<\//g, '<\\/');
await writeFile('index.html', html.replace(re, (m, a, b, c) => a + safe + c), 'utf8');
console.log('index.html: النسخة الاحتياطية اتحدثت من data.json');
