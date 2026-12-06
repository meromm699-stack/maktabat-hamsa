# تطبيق القرآن

تطبيق صفحة واحدة (HTML ثابت) فيه قسمين:

- **مقاطع دينية**: 42 حساب و117 ريل، شيوخ وناس عادية بتنزل ريلز ديني.
- **القرآن**: 9 قرّاء، لكل قارئ صفحة فيها صورته واسمه وحسابه على إنستجرام وتلاوته، تقدر تسمعها وتقص أي جزء منها وتنزّله MP3 أو WAV.

بيشتغل من غير سيرفر: ملفات ثابتة، وينفع يتضاف على الشاشة الرئيسية (PWA)، وبيشتغل أوفلاين بعد أول فتح.

## الملفات

| الملف | وظيفته |
| --- | --- |
| `index.html` | التطبيق كله (HTML + CSS + JS في ملف واحد) |
| `data.json` | البيانات: الحسابات والريلز والقرّاء وتلاواتهم |
| `tpl.html` | القالب اللي اتبنى منه `index.html` (للمراجعة، أو لو هتعيد البناء من الأول) |
| `scripts/refresh.mjs` | بيحدّث أرقام المشاهدات والمتابعين من إنستجرام |
| `scripts/build.mjs` | بيعيد كتابة النسخة الاحتياطية من البيانات اللي جوه `index.html` |
| `.github/workflows/refresh.yml` | تحديث تلقائي 3 مرات في الأسبوع + تشغيل يدوي |
| `assets/img` | صور الحسابات والقرّاء |
| `assets/audio` | تلاوات القرّاء (mp3) |
| `assets/vendor/lame.min.js` | مكتبة تحويل MP3 اللي بيستخدمها القص |

## الرفع على GitHub Pages

1. ريبو جديد **Public** مثلًا `quran-app`.
2. **Add file** ثم **Upload files**، وارفع **محتويات** الفولدر كلها (مش الفولدر نفسه).
3. فولدر `.github` مخفي، بعض المتصفحات مش بترفعه بالسحب. لو مش اترفع: **Add file** ثم **Create new file**، واكتب المسار `.github/workflows/refresh.yml`، والصق المحتوى، وبعدين Commit.
4. **Settings** ثم **Actions** ثم **General**، وفي آخر الصفحة **Workflow permissions**: اختار **Read and write permissions** ثم **Save**.
5. **Settings** ثم **Pages**: **Source** = **Deploy from a branch**، البرانش `main`، الفولدر `/ (root)`، ثم **Save**.
6. بعد دقيقة الصفحة بتبقى على: `https://<اسم-حسابك>.github.io/quran-app/`

## تشغيل التحديث بإيدك

- من GitHub: تبويب **Actions** ثم **تحديث أرقام تطبيق القرآن** ثم **Run workflow**.
- من جهازك (Node 20+):

```bash
node scripts/refresh.mjs                  # كل الحسابات
node scripts/refresh.mjs --only a,b,c     # حسابات محددة
node scripts/refresh.mjs --dry-run        # يعرض النتايج من غير ما يكتب
node scripts/build.mjs                    # يحدّث النسخة الاحتياطية جوه index.html
```

## إضافة قارئ أو تلاوة

- قارئ جديد في `readers`: `handle`, `name`, `role`, `followers`, `photo` (`assets/img/<handle>.jpg`), `profileUrl`, `lastChecked`, و`audios`.
- كل تلاوة في `audios`: `id`, `title`, `file` (`assets/audio/<handle>-<code>.mp3`), `duration`, `views`, `viewsLabel`, `code`, `sourceUrl`.
- حطّ ملف الـmp3 في `assets/audio`، وصورة القارئ في `assets/img` بنفس الاسم، وبعدها `node scripts/build.mjs`.

## القص في المتصفح

- كل تلاوة فيها مشغّل وشريطين «من» و«إلى» وطول المقطع وزرار **اسمع المقطع**، وزرار **نزّل MP3** (128kbps، ومونو لو القناتين متطابقة، ولو المقطع أكبر من 2 ميجا بيرجع لـ96k)، وزرار **WAV**، ولينك التلاوة كاملة.
- القص بـWeb Audio (`decodeAudioData` + `OfflineAudioContext`) على 44100، من غير أي سيرفر.
- اسم الملف بيطلع فيه اسم القارئ وبداية ونهاية المقطع: `إسلام صبحي - 0m05s-0m12s.mp3`.

## حدود

- التلاوات مأخوذة من أعلى ريل مشاهدة لكل قارئ على حسابه، والاستخدام بمنشن صاحب الصوت.
- الأرقام (متابعين ومشاهدات) بتتحدث من صفحات إنستجرام العامة، وأي رقم مش متأكدين منه مكتوب «غير متاح».
- إنستجرام ممكن يحجب GitHub Actions، وساعتها الـworkflow بيبان أحمر و`data.json` مش بيتغير.
