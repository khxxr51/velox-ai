# تقرير التدقيق والإصلاح — Velox AI — الإصدار v6

- **التاريخ:** 2026-12-10
- **المسار:** `C:\Users\copar\Documents\Qoder\2026-12-07\1e5e8945`
- **الفرع:** `main` — الريبو `khxxr51/velox-ai`
- **نطاق هذه الجولة:** تشديد أمان اختبار RLS، تثبيت إصدار الـ Service Worker `velox-v62` ومزامنته مع Android، توثيق تقرير `KeyInfo` لـ Android Keystore، ثم بناء واختبارات وفحص أنواع فعلية.

> **صدق منهجي:** كل نتيجة في هذا التقرير مأخوذة من تشغيل فعلي على هذا الجهاز في هذا التاريخ، ومعها رمز الخروج الحقيقي. ما لم يُنفَّذ مذكور صراحةً كغير منفَّذ، ولا يُدَّعى أي نجاح غير مُثبت.

---

## 1) تشديد شرط اختبار RLS في `scripts/security-test.mjs`

### 1.1 العقد الأمني الجديد (STRICT v6)

- **حساب اختبار مخصص وفارغ فقط:** المتغيرات المطلوبة هي `SUPABASE_TEST_URL` و`SUPABASE_TEST_ANON_KEY` و`SUPABASE_TEST_USER_ID` و`SUPABASE_TEST_USER_TOKEN`. لا يُسمح باستخدام حساب مستخدم حقيقي أو حساب الإنتاج.
- **رفض مشروع الإنتاج:** إذا طابق مضيف `SUPABASE_TEST_URL` مضيف `SUPABASE_URL` (مشروع الإنتاج)، يُتخطّى الاختبار برسالة رفض صريحة ولا يُكتب أي شيء.
- **فحص قبل أي كتابة (read-only preflight):**
  1. التحقق من هوية التوكن عبر `GET /auth/v1/user` ومطابقة `id` مع `SUPABASE_TEST_USER_ID`؛ أي عدم تطابق يوقف الاختبار.
  2. قراءة كل صفوف الحساب في الجدول الوحيد الذي يمسّه الاختبار `public.user_chats` (لا جداول أخرى تُكتب في هذا الاختبار).
  3. **إذا وُجد أي صف سابق، أو تعذّر إكمال الفحص، يتوقف الاختبار فوراً** برسالة `STOP` واضحة وتفشل الفحوصات (exit 1) **دون تنفيذ أي `INSERT` أو `UPDATE` أو `DELETE` أو استعادة**.
- **فقط عند تأكيد أن الحساب فارغ:** يُنفَّذ إدخال صف فحص واحد للمعرّف نفسه (`Prefer: return=representation` وليس upsert)، ثم قراءة ذاتية، ثم قراءة مجهولة يجب ألا تُسرّب شيئاً، ثم **يُحذف صف الفحص وحده** (فقط إذا نجح إدخاله فعلاً) وتُعاد قراءة الجدول للتأكد من عودة الحساب فارغاً تماماً.

### 1.2 ما تغيّر فعلياً

- حُذف منطق backup/restore القديم الذي كان يعدّل صفاً موجوداً ثم يعيده؛ لأن الحساب الآن يجب أن يكون فارغاً قبل الاختبار، وأي بيانات سابقة توقف الاختبار بدلاً من لمسها.
- أضيف فحص الهوية عبر `/auth/v1/user`، وفحص كل الصفوف (وليس أول صف فقط)، واستبدال `resolution=merge-duplicates` بإدخال صريح، وتنظيف محكوم بمتغير `probeWritten` بحيث لا يُنفَّذ `DELETE` إن لم يُكتب صف الفحص.

### 1.3 النتيجة الفعلية لهذا التشغيل

- **لم يُنفَّذ الاختبار الحي:** لا توجد متغيرات `SUPABASE_TEST_*` مضبوطة على الجهاز (`env | grep SUPABASE_TEST` → لا نتائج، ولا ملف `.env`).
- سجّل السكربت: `SKIP  live RLS isolation test — no separate Supabase test project configured ...`.
- لذلك **لا يُوجد ادعاء بأي نتيجة RLS حية**. المنطق مضبوط وجاهز للتشغيل عند تزويد مشروع اختبار منفصل بحساب مخصص فارغ.

---

## 2) إصلاحات `velox-v62`

- `public/sw.js`: `CACHE_NAME = 'velox-v62'` (فحص آلي PASS).
- بعد `npm run build` ثم `npx cap sync android`، نسخ الأصول إلى `android/app/src/main/assets/public/`:
  - `dist/sw.js` → `velox-v62`
  - `android/app/src/main/assets/public/sw.js` → `velox-v62` (فحص آلي PASS: `android web assets were synced from the velox-v62 build`).
- حذف الكاشات القديمة عبر `keys.filter((key) => key !== CACHE_NAME)` موجود في السكربت.

---

## 3) Android Keystore و`KeyInfo`

الملف: `android/app/src/main/java/com/veloxai/app/VeloxKeystorePlugin.java`

- المفتاح AES-256-GCM يُولَّد ويبقى داخل `AndroidKeyStore`، ولا يُصدَّر إلى JS (`getEncoded` غير مستخدم — فحص آلي PASS).
- تقرير الأجهزة يعتمد على `KeyInfo` المستخرج عبر
  `SecretKeyFactory.getInstance(key.getAlgorithm(), KEYSTORE_PROVIDER)` ثم `factory.getKeySpec(key, KeyInfo.class)`.
- الحقول المُعادة إلى الواجهة: `hardwareBacked` و`securityLevel` و`hardwareBackedKnown`.
- التصنيف:
  - `SECURITY_LEVEL_STRONGBOX` → StrongBox
  - `SECURITY_LEVEL_TRUSTED_ENVIRONMENT` → TEE
  - `SECURITY_LEVEL_SOFTWARE` → Software
  - غير ذلك → `UNKNOWN` (بدون تخمين)
- على Android 7–11 حيث لا يعطي `KeyInfo` مستوى أمان صريحاً (`getSecurityLevel` غير متاح قبل API 31)، يُستدعى `keyInfo.isInsideSecureHardware()`: إذا نجحت العملية تُضبط `hardwareBackedKnown = true` ويصبح `securityLevel` إما `TRUSTED_ENVIRONMENT` (عندما يكون المفتاح داخل العتاد الآمن) أو `SOFTWARE` (عندما لا يكون)، مع تحديد `hardwareBacked` בהתאם. لا يُعاد `UNKNOWN` إلا عند تعذّر التحقق بالكامل (exception في `catch` block)، حيث تُضبط `hardwareBacked = false` و `hardwareBackedKnown = false` و `securityLevel = "UNKNOWN"`.
- الفحوص الآلية الثلاثة للـ Plugin (وجود العلامة، عدم تصدير مفتاح، وKeyInfo) كلها PASS ضمن حزمة الاختبار.

---

## 4) الأوامر المنفذة ونتائجها الفعلية (بالترتيب المطلوب)

| # | الأمر | رمز الخروج | النتيجة الفعلية |
|---|---|---|---|
| 1 | `npm run build` | **0** | نجح: `vite v8.4.1`، 1914 وحدة، مخرجات `dist/index.html` 2.28 KB، `pdf-B6WRkujM.js` 444.22 KB، `index-8CqxK6LG.js` 349.61 KB، البناء في 649ms |
| 2 | `npx cap sync android` | **0** | نجح: نسخ الأصول إلى `android/app/src/main/assets/public`، إنشاء `capacitor.config.json`، تحديث Plugin، اكتمل في 0.053s |
| 3 | `npm run test:security` | **0** | **87 فحصاً PASS، 0 FAIL، 1 SKIP** (اختبار RLS الحي — انظر §1.3) |
| 4 | `npx tsc --noEmit` | **0** | بلا أخطاء أنواع |

جميع الأوامر الأربعة انتهت برمز خروج `0`. لم يُوقف أي فحص عملية الالتزام.

### 4.1 ماذا غطّت اختبارات الأمان الفعلية (87 PASS)

- `/api/chat` و`/api/image` و`/api/auth`: رفض بلا توكن، رفض التوكن المزيّف/المنتهي/الملغى، fail-closed عند غياب المفتاح أو فشل RPC، إلغاء فوري بلا كاش.
- Rate limiting: السقف في الذاكرة (429)، العدّاد المشترك بين مثيلتين (40 متوازياً → 25 مسموحاً/15 مرفوضاً)، عزل المستخدمين (50 طلباً/10 مستخدمين)، تطبيع مفتاح `p_key` إلى ≤120 مع بصمة SHA-256 الثابتة.
- الخزانة المحلية: PIN صحيح/خاطئ/مفقود، تشفير مزدوج مع Keystore، ترحيل الغلاف القديم مع نسخة احتياطية، rollback عند فشل التحقق، استعادة عند الانقطاع، رفض الاستعادة غير القابلة للفك.
- فحوص ثابتة: لا ثابت تجاوز قديم، لا توكن مخزّن مؤقتاً، لا `VITE_GEMINI_API_KEY` في الخادم، `rateKey()` في المسارات الثلاثة، حد 120 في SQL، إصدار `velox-v62` في `public/` وأصول Android، وفحوص Plugin KeyInfo.

---

## 5) ما لم يُنفَّذ ولماذا

| البند | الحالة | السبب الصريح |
|---|---|---|
| اختبار RLS الحي | **SKIP** | لا توجد متغيرات `SUPABASE_TEST_URL`/`SUPABASE_TEST_ANON_KEY`/`SUPABASE_TEST_USER_ID`/`SUPABASE_TEST_USER_TOKEN` على الجهاز، ولا مشروع اختبار منفصل مضبوط. الاختبار جاهز وينفّذ تلقائياً عند توفيرها، ويرفض الإنتاج ويوقف نفسه عند وجود بيانات سابقة |
| بناء APK (Release) | **لم يُنفَّذ في هذه الجولة** | `java` غير موجود و`JAVA_HOME` و`ANDROID_HOME` و`ANDROID_SDK_ROOT` فارغة (تحقق: `java: command not found`) |
| اختبار حي لمسارات المحادثة/الصور | **لم يُنفَّذ** | يتطلب نشراً بمفاتيح حقيقية؛ النشر ممنوع في هذه الجولة |
| تعديل Supabase الإنتاجي / `deploy` على Vercel | **لم يُنفَّذ** | خارج النطاق ومحظور صراحةً |

---

## 6) فحص الأسرار

- `git diff` قبل الالتزام: التغيير المتتبع الوحيد هو `scripts/security-test.mjs`؛ لا قيم مفاتيح ولا توكنات ولا كلمات مرور (المطابقات كانت أسماء متغيرات مثل `SUPABASE_TEST_USER_TOKEN` فقط).
- `.gitignore` يستثني `node_modules/`, `dist/`, `.env*`, `*.jks`, `*.keystore`, `android/keystore.properties`, `*.b64`, `*.base64`.
- فحص المصادر العميلة و`.env.example` آلياً: لا مراجع لأسرار ثابتة (PASS).
- لا تعديل على `src/App.tsx` أو التصميم أو أي ميزة من ميزات Velox AI في هذه الجولة.

---

## 7) الأرشيف `velox-audit-v6.zip`

- يُنشأ على سطح المكتب من الحالة الفعلية للمشروع بعد كل ما سبق.
- يتضمن `android/app/src/main/assets/public/` (بإصدار `velox-v62`) و`AUDIT_REPORT_V6.md`.
- يستثني: `node_modules/`, `.git/`, `dist/`, `*.zip`, `*.jks`, `*.keystore`, `*.base64`, `*.b64`, وكل ملفات `.env*`.
- يُفحص محتوى الأرشيف بعد إنشائه للتحقق من وجود المسارين أعلاه وخلوّه من المستثنى/الأسرار.
