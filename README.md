# نظام عمليات قسم التجليد — المصنع الوطني

نظام لحصر عمليات قسم التجليد وحساب نقاط كل عملية (النقطة = دقيقة شغل قياسية، والهدف اليومي 480 نقطة).
مبني بـ Node.js وExpress ومعه قاعدة MySQL.

## الصلاحيات

| | المدير (admin) | المشرف (supervisor) |
|---|---|---|
| يضيف عمليات | ✓ | ✓ |
| يعدّل ويحذف عملياته | ✓ | ✓ |
| يعدّل ويحذف عمليات غيره | ✓ | ✗ (بيشوفها للعرض بس) |
| يفلتر حسب المشرف | ✓ | ✗ |
| تنزيل الجدول (CSV بينفتح على Excel) | ✓ | ✗ |
| إدارة المستخدمين: إضافة، تعديل، إيقاف، تغيير كلمة سر | ✓ | ✗ |
| يغيّر كلمة السر تاعته | ✓ | ✓ |

## المتطلبات

- Node.js نسخة 18 أو أحدث
- MySQL نسخة 5.7 أو أحدث، أو MariaDB

## التركيب

1. **انسخ المجلد** على السيرفر، وادخل عليه:
   ```bash
   cd binding-server
   npm install
   ```

2. **اعمل قاعدة البيانات والمستخدم** على MySQL:
   ```sql
   CREATE DATABASE binding_ops CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
   CREATE USER 'binding_user'@'localhost' IDENTIFIED BY 'كلمة_سر_قوية';
   GRANT ALL ON binding_ops.* TO 'binding_user'@'localhost';
   FLUSH PRIVILEGES;
   ```
   الجداول بتنعمل لحالها أول ما يشتغل السيرفر. وملف `schema.sql` موجود للمرجع إذا بدك تعملها يدوي.

3. **جهّز ملف الإعدادات:**
   ```bash
   cp .env.example .env
   ```
   وعدّل فيه:
   - `DB_USER` و`DB_PASS` و`DB_NAME`
   - `JWT_SECRET`: نص عشوائي طويل. بتقدر تطلّعه بهاد الأمر:
     `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
   - `ADMIN_USER` و`ADMIN_PASS`: حساب المدير الأول، وبينعمل مرة وحدة بس لما ما يكون في ولا مدير.

4. **شغّل:**
   ```bash
   npm start
   ```
   وافتح `http://عنوان-السيرفر:3000`

5. **أول دخول:** ادخل بحساب المدير، وغيّر كلمة السر فوراً من زر «تغيير كلمة السر». بعدها ضيف المشرفين من صفحة «المستخدمين».

## تشغيل دائم (يرجع يشتغل لحاله بعد إعادة تشغيل السيرفر)

```bash
npm install -g pm2
pm2 start server.js --name binding-ops
pm2 save
pm2 startup
```

## إذا بدك ترفعه على https (موصى فيه)

حط قدامه Nginx أو IIS كـ reverse proxy مع شهادة SSL، وخلي `COOKIE_SECURE=true` بملف `.env`.
مثال Nginx:
```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

## الملفات

```
server.js        السيرفر والـ API
schema.sql       شكل الجداول (للمرجع)
.env.example     نموذج الإعدادات
public/
  index.html     الواجهة
  app.js         منطق الواجهة
  logo_white.svg شعار المصنع (أبيض للشريط)
  logo_ar.svg    شعار المصنع (ألوان أصلية)
```

## ملاحظات أمان

- كلمات السر بتنحفظ مشفّرة (bcrypt)، ولا مرة كنص عادي.
- بعد 8 محاولات دخول غلط على نفس الحساب، الدخول بيتسكّر ربع ساعة.
- المستخدم الموقوف بيطلع من النظام فوراً، حتى لو كان داخل.
- المدير ما بيقدر يوقف حسابه أو يشيل صلاحية المدير عن حاله، عشان ما يسكّر النظام على حاله.
- لا ترفع ملف `.env` على أي مكان عام.
