// نظام حصر عمليات قسم التجليد — المصنع الوطني
// Express + MySQL — مستخدمين بصلاحيتين: admin (مدير) و supervisor (مشرف)
require('dotenv').config();
const path = require('path');
const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const ExcelJS = require('exceljs');
const hoursPage = require('./hours'); // صفحة ساعات العمل
const dailyPage = require('./daily'); // التقرير اليومي للعمليات
const hrPage = require('./hr'); // الموارد البشرية ولوحة الشهر
const perms = require('./perms'); // صلاحيات الصفحات من صفحة المستخدمين
const audit = require('./audit'); // سجل التغييرات (للمدير)

const {
  PORT = 3000, DB_HOST = 'localhost', DB_PORT = 3306, DB_USER, DB_PASS, DB_NAME = 'binding_ops',
  JWT_SECRET, ADMIN_USER = 'Admin', ADMIN_PASS, ADMIN_NAME = 'مدير النظام', COOKIE_SECURE = 'false',
  HOURS_USER = '', HOURS_PASS = '', HOURS_NAME = 'أم محمد', HOURS_VIEWERS = '',
} = process.env;

if (!JWT_SECRET || JWT_SECRET.length < 20 || JWT_SECRET.startsWith('replace_')) {
  console.error('✗ لازم تحط JWT_SECRET طويل وعشوائي بملف .env');
  process.exit(1);
}

// ── القوائم المسموحة (نفس اللي بالواجهة) ──
const LISTS = {
  dept: ['تجليد ذكور', 'تجليد إناث', 'تجاري'],
  unit: ['علبة', 'كيس'],
  pieces: ['قطعة', 'قطعتين'],
  reinf: ['مع تقوية', 'بدون تقوية'],
  // أنواع اليد الجديدة. العمليات القديمة (حبل، إيد كرفت) بتضل محفوظة زي ما هي، وعند تعديلها بينطلب اختيار نوع من الجديد
  handle: ['شبر', 'حبل عادي', 'حبل مبروم', 'حبل تربيط', 'كرفت يدوي', 'كرفت ماكينة', 'بدون يد'],
  bottom: ['عادي', 'قالب'],
  size: ['صغير جداً', 'صغير', 'وسط', 'كبير', 'كبير جداً'],
  mode: ['يدوي', 'ماكينة', 'يدوي + ماكينة'],
};

const pool = mysql.createPool({
  host: DB_HOST, port: +DB_PORT, user: DB_USER, password: DB_PASS, database: DB_NAME,
  charset: 'utf8mb4', waitForConnections: true, connectionLimit: 10, decimalNumbers: true,
});

async function initDb() {
  await pool.query(`CREATE TABLE IF NOT EXISTS users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(50) NOT NULL UNIQUE,
    full_name VARCHAR(100) NOT NULL,
    password_hash VARCHAR(100) NOT NULL,
    role ENUM('admin','supervisor','hours') NOT NULL DEFAULT 'supervisor',
    active TINYINT(1) NOT NULL DEFAULT 1,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS operations (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    work_order VARCHAR(30) NOT NULL DEFAULT '',
    op_date DATE NULL,
    dept VARCHAR(30) NOT NULL,
    name VARCHAR(150) NOT NULL,
    product VARCHAR(150) NOT NULL DEFAULT '',
    unit VARCHAR(20) NOT NULL,
    pieces VARCHAR(20) NOT NULL DEFAULT '',
    reinf VARCHAR(30) NOT NULL DEFAULT '',
    handle VARCHAR(30) NOT NULL DEFAULT '',
    bottom VARCHAR(30) NOT NULL DEFAULT '',
    size VARCHAR(30) NOT NULL DEFAULT '',
    mode VARCHAR(30) NOT NULL DEFAULT '',
    team_output DECIMAL(10,2) NOT NULL DEFAULT 0,
    rate DECIMAL(10,2) NOT NULL,
    workers INT NOT NULL DEFAULT 1,
    src VARCHAR(30) NOT NULL DEFAULT '',
    notes TEXT,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX (user_id), INDEX (dept), INDEX (work_order),
    CONSTRAINT fk_ops_user FOREIGN KEY (user_id) REFERENCES users(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  // ترقية: إضافة عمود رقم أمر العمل للقواعد اللي انعملت قبل
  const [[{ c }]] = await pool.query(
    "SELECT COUNT(*) c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='operations' AND COLUMN_NAME='work_order'");
  if (c === 0) {
    await pool.query("ALTER TABLE operations ADD COLUMN work_order VARCHAR(30) NOT NULL DEFAULT '' AFTER user_id, ADD INDEX (work_order)");
    console.log('✓ انضاف عمود رقم أمر العمل');
  }
  // ترقية: إنتاج كل العمال بالساعة (المدخل بيكتبه، والنظام بيقسم على عدد العمال)
  const [[{ t }]] = await pool.query(
    "SELECT COUNT(*) t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='operations' AND COLUMN_NAME='team_output'");
  if (t === 0) {
    await pool.query("ALTER TABLE operations ADD COLUMN team_output DECIMAL(10,2) NOT NULL DEFAULT 0 AFTER mode");
    await pool.query("UPDATE operations SET team_output = rate * workers");
    console.log('✓ انضاف عمود إنتاج كل العمال بالساعة');
  }

  // ترقية: عدد القطع للأكياس (قطعة / قطعتين). عمود جديد فاضي، ما بيعدّل أي سطر موجود
  const [[{ pc }]] = await pool.query(
    "SELECT COUNT(*) pc FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='operations' AND COLUMN_NAME='pieces'");
  if (pc === 0) {
    await pool.query("ALTER TABLE operations ADD COLUMN pieces VARCHAR(20) NOT NULL DEFAULT '' AFTER unit");
    console.log('✓ انضاف عمود عدد القطع للأكياس');
  }

  // ترقية: تاريخ العملية (المدخل بيختاره). العمليات القديمة بتضل فاضية بهاد العمود،
  // وبتنقرأ بتاريخ إضافتها (COALESCE) — يعني ما بنعدّل ولا سطر موجود.
  const [[{ dc }]] = await pool.query(
    "SELECT COUNT(*) dc FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='operations' AND COLUMN_NAME='op_date'");
  if (dc === 0) {
    await pool.query("ALTER TABLE operations ADD COLUMN op_date DATE NULL AFTER work_order");
    console.log('✓ انضاف عمود تاريخ العملية');
  }

  // جديد: سجل الإنتاج اليومي — جدول جديد بس، ما بيلمس أي جدول موجود
  // بيحفظ نسخة من بيانات المرحلة (القسم، أمر العمل، الاسم، النقاط) وقت التسجيل،
  // عشان لو انعدّلت أو انحذفت العملية بعدين، الإنتاج القديم بيضل محسوب صح.
  await pool.query(`CREATE TABLE IF NOT EXISTS production_log (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    op_id INT NULL,
    work_date DATE NOT NULL,
    dept VARCHAR(30) NOT NULL,
    work_order VARCHAR(30) NOT NULL DEFAULT '',
    name VARCHAR(150) NOT NULL,
    unit VARCHAR(20) NOT NULL DEFAULT '',
    qty DECIMAL(12,2) NOT NULL,
    workers INT NOT NULL,
    hours DECIMAL(5,2) NOT NULL,
    ppu DECIMAL(10,4) NOT NULL,
    notes TEXT,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX (work_date), INDEX (dept), INDEX (op_id), INDEX (user_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await hoursPage.init(pool, { HOURS_USER, HOURS_PASS, HOURS_NAME });
  await perms.init(pool, { HOURS_VIEWERS });
  await dailyPage.init(pool);
  await hrPage.init(pool);
  await audit.init(pool);

  const [[{ n }]] = await pool.query("SELECT COUNT(*) n FROM users WHERE role='admin'");
  if (n === 0) {
    if (!ADMIN_PASS) { console.error('✗ ما في مدير، حط ADMIN_PASS بملف .env'); process.exit(1); }
    await pool.query('INSERT INTO users (username, full_name, password_hash, role) VALUES (?,?,?,?)',
      [ADMIN_USER, ADMIN_NAME, await bcrypt.hash(ADMIN_PASS, 10), 'admin']);
    console.log(`✓ انعمل حساب المدير: ${ADMIN_USER} — غيّر كلمة السر بعد أول دخول`);
  }
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));
app.use(cookieParser());
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'same-origin' });
  next();
});
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));

const wrap = fn => (req, res, next) => fn(req, res, next).catch(next);
const fail = (res, code, msg) => res.status(code).json({ error: msg });
const cookieOpts = { httpOnly: true, sameSite: 'lax', secure: COOKIE_SECURE === 'true', maxAge: 12 * 3600 * 1000 };
const publicUser = u => ({ id: u.id, username: u.username, full_name: u.full_name, role: u.role, active: !!u.active, machine: u.machine || '',
  perms: perms.permsOf(u), sections: String(u.sections || '').split(',').filter(Boolean).map(Number) });

// ── الدخول ──
const attempts = new Map(); // ip|user → {n, until}
function tooMany(key) {
  const a = attempts.get(key);
  return a && a.n >= 8 && a.until > Date.now();
}
function noteFail(key) {
  const a = attempts.get(key);
  if (!a || a.until < Date.now()) attempts.set(key, { n: 1, until: Date.now() + 15 * 60 * 1000 });
  else a.n++;
}

app.post('/api/login', wrap(async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const key = req.ip + '|' + username.toLowerCase();
  if (tooMany(key)) return fail(res, 429, 'محاولات كثير، استنى ربع ساعة وجرّب');
  const [[u]] = await pool.query('SELECT * FROM users WHERE username=?', [username]);
  if (!u || !u.active || !(await bcrypt.compare(password, u.password_hash))) {
    noteFail(key);
    return fail(res, 401, 'اسم المستخدم أو كلمة السر غلط');
  }
  attempts.delete(key);
  // حساب ساعات العمل بيضل داخل 30 يوم، عشان ما تنطلب كلمة السر كل يوم
  const long = u.role === 'hours';
  res.cookie('sid', jwt.sign({ uid: u.id }, JWT_SECRET, { expiresIn: long ? '30d' : '12h' }), long ? { ...cookieOpts, maxAge: 30 * 24 * 3600 * 1000 } : cookieOpts);
  res.json({ user: publicUser(u) });
}));

app.post('/api/logout', (req, res) => { res.clearCookie('sid', { ...cookieOpts, maxAge: undefined }); res.json({ ok: true }); });

// كل طلب بيقرأ المستخدم من القاعدة، عشان الإيقاف وتغيير الصلاحية يسري فوراً
const auth = wrap(async (req, res, next) => {
  let uid;
  try { uid = jwt.verify(req.cookies.sid || '', JWT_SECRET).uid; } catch { return fail(res, 401, 'لازم تسجّل دخول'); }
  const [[u]] = await pool.query('SELECT * FROM users WHERE id=?', [uid]);
  if (!u || !u.active) return fail(res, 401, 'لازم تسجّل دخول');
  // حساب «صفحات محددة» (role = hours) بيوصل بس لساعات العمل والتقرير اليومي والموارد البشرية ولوحة الشهر، وكل صفحة حسب الصلاحيات المعلّمة إله
  if (u.role === 'hours' && !/^\/api\/(hours(\/|$)|daily(\/|$)|hr(\/|$)|board$|orders\/[^/]+$|me$|me\/password$)/.test(req.originalUrl.split('?')[0]))
    return fail(res, 403, 'هاد الحساب لصفحات محددة بس');
  // حساب «ماكينة» (مشغّل بسراج): بس نموذج ماكينته
  // (ولو المدير علّم «ساعات العمل»، كمان صفحة ساعات العمل — الطريقة الصينية)
  const path = req.originalUrl.split('?')[0];
  if (u.role === 'machine' && !/^\/api\/(daily\/machines?|daily\/machine\/(mine(\/\d+)?|post)|orders\/[^/]+|me|me\/password)$/.test(path)
    && !(perms.has(u, 'hours_edit') && /^\/api\/hours(\/|$)/.test(path))
    // «يشوف تقارير قسمه»: قراءة بس لتقرير قسمه (الأقسام محصورة بقسمه من daily.js)
    && !(perms.has(u, 'daily_view') && req.method === 'GET' && /^\/api\/daily\/(me|sections|day|calendar|pending|summary|suggest|export\.xlsx)$/.test(path)))
    return fail(res, 403, 'هاد الحساب لتسجيل الماكينة بس');
  req.user = u;
  next();
});
const adminOnly = (req, res, next) => req.user.role === 'admin' ? next() : fail(res, 403, 'هاي للمدير بس');

app.get('/api/me', auth, (req, res) => res.json({ user: publicUser(req.user) }));

app.post('/api/me/password', auth, wrap(async (req, res) => {
  const { current = '', next: nw = '' } = req.body;
  if (!(await bcrypt.compare(String(current), req.user.password_hash))) return fail(res, 400, 'كلمة السر الحالية غلط');
  if (String(nw).length < 6) return fail(res, 400, 'كلمة السر الجديدة لازم 6 أحرف أو أكثر');
  await pool.query('UPDATE users SET password_hash=? WHERE id=?', [await bcrypt.hash(String(nw), 10), req.user.id]);
  res.json({ ok: true });
}));

// ── العمليات ──
const validDay = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(d + 'T00:00:00Z'));
function cleanOp(b) {
  const s = (v, max) => String(v ?? '').trim().slice(0, max);
  const pick = k => (LISTS[k].includes(b[k]) ? b[k] : '');
  const op = {
    work_order: s(b.work_order, 30), op_date: String(b.op_date || ''), dept: pick('dept'), name: s(b.name, 150), product: s(b.product, 150), unit: pick('unit'),
    pieces: '', reinf: '', handle: '', bottom: '', size: pick('size'), mode: pick('mode'),
    team_output: Math.round(Number(b.team_output) * 100) / 100, workers: Math.trunc(Number(b.workers)) || 0,
    src: 'قياس فعلي', notes: s(b.notes, 2000),
  };
  // إنتاجية العامل الواحد بالساعة = إنتاج الكل ÷ عدد العمال (النظام بيحسبها، مش المدخل)
  op.rate = op.workers > 0 ? Math.round((op.team_output / op.workers) * 100) / 100 : 0;
  const bag = op.unit === 'كيس';
  if (bag) { op.pieces = pick('pieces'); op.reinf = pick('reinf'); op.handle = pick('handle'); op.bottom = pick('bottom'); }
  if (!op.work_order) return 'اكتب رقم أمر العمل';
  if (!validDay(op.op_date)) return 'اختار التاريخ';
  if (Date.parse(op.op_date + 'T00:00:00Z') > Date.now() + 864e5) return 'التاريخ لسا ما إجا';
  if (!op.product) return 'اكتب نوع العمل';
  if (!op.dept) return 'اختار القسم';
  if (!op.name) return 'اكتب اسم المرحلة';
  if (!op.unit) return 'اختار تصنيف العمل';
  if (bag && !op.pieces) return 'اختار قطعة أو قطعتين';
  if (bag && !op.reinf) return 'اختار التقوية';
  if (bag && !op.handle) return 'اختار نوع اليد';
  if (bag && !op.bottom) return 'اختار التكعيب';
  if (!op.size) return 'اختار المقاس';
  if (!op.mode) return 'اختار يدوي أو ماكينة';
  if (op.workers < 1 || op.workers > 500) return 'اكتب عدد العمال (واحد على الأقل)';
  if (!(op.team_output > 0 && op.team_output <= 1000000)) return 'اكتب كم طلّعوا كلهم بالساعة';
  return op;
}

const OPS_SQL = `SELECT o.*, DATE_FORMAT(COALESCE(o.op_date, o.created_at),'%Y-%m-%d') AS op_date, u.full_name AS by_name,
  (SELECT p.qty FROM production_log p WHERE p.op_id=o.id ORDER BY p.id DESC LIMIT 1) AS prod_qty,
  (SELECT p.hours FROM production_log p WHERE p.op_id=o.id ORDER BY p.id DESC LIMIT 1) AS prod_hours
  FROM operations o JOIN users u ON u.id=o.user_id`;

// الإنتاج الفعلي بينكتب بنفس نموذج العملية (خانتين اختياريتين): الكمية الكلية والساعات.
// كل عملية إلها تسجيل إنتاج واحد بس، بيتحدّث مع العملية.
function cleanProd(b) {
  const has = v => v !== undefined && v !== null && String(v).trim() !== '';
  if (!has(b.prod_qty) && !has(b.prod_hours)) return null;
  const qty = Math.round(Number(b.prod_qty) * 100) / 100, hours = Math.round(Number(b.prod_hours) * 100) / 100;
  if (!(qty > 0 && qty <= 1000000)) return 'اكتب الكمية الكلية اللي انعملت (أو فضّي الخانتين)';
  if (!(hours > 0 && hours <= 24)) return 'اكتب كم ساعة اشتغلوا (من 0 لـ 24)، أو فضّي الخانتين';
  return { qty, hours };
}
async function syncProd(opId, prod, userId) {
  if (!prod) { await pool.query('DELETE FROM production_log WHERE op_id=?', [opId]); return; }
  const [[op]] = await pool.query("SELECT *, DATE_FORMAT(COALESCE(op_date, created_at),'%Y-%m-%d') AS day FROM operations WHERE id=?", [opId]);
  const team = +op.team_output || +op.rate * +op.workers;
  const row = {
    op_id: op.id, work_date: op.day, dept: op.dept, work_order: op.work_order || '',
    name: op.name, unit: op.unit, qty: prod.qty, workers: op.workers, hours: prod.hours,
    ppu: Math.round((60 * op.workers / team) * 10000) / 10000, notes: '',
  };
  const [[ex]] = await pool.query('SELECT id FROM production_log WHERE op_id=? ORDER BY id DESC LIMIT 1', [opId]);
  if (ex) await pool.query('UPDATE production_log SET ? WHERE id=?', [row, ex.id]);
  else await pool.query('INSERT INTO production_log SET ?', { ...row, user_id: userId });
}

app.get('/api/operations', auth, wrap(async (req, res) => {
  const [rows] = await pool.query(OPS_SQL + ' ORDER BY FIELD(o.dept,?,?,?), o.created_at', LISTS.dept);
  // المشرف بيشوف أرقام الإنتاج الفعلي لعملياته هو بس
  if (req.user.role !== 'admin') for (const o of rows) if (o.user_id !== req.user.id) { o.prod_qty = null; o.prod_hours = null; }
  res.json({ operations: rows });
}));

app.post('/api/operations', auth, wrap(async (req, res) => {
  const op = cleanOp(req.body);
  if (typeof op === 'string') return fail(res, 400, op);
  const prod = cleanProd(req.body);
  if (typeof prod === 'string') return fail(res, 400, prod);
  const [r] = await pool.query('INSERT INTO operations SET ?', { ...op, user_id: req.user.id });
  await syncProd(r.insertId, prod, req.user.id);
  const [[row]] = await pool.query(OPS_SQL + ' WHERE o.id=?', [r.insertId]);
  await audit.log(req, 'ops', 'add', r.insertId, null, opSnap(row), opLabel(row));
  res.status(201).json({ operation: row });
}));

async function ownedOp(req, res) {
  const [[row]] = await pool.query('SELECT * FROM operations WHERE id=?', [+req.params.id]);
  if (!row) { fail(res, 404, 'العملية مش موجودة'); return null; }
  if (req.user.role !== 'admin' && row.user_id !== req.user.id) { fail(res, 403, 'بس المدير أو صاحب العملية بيقدر يعدّلها'); return null; }
  return row;
}

// نسخة العملية للسجل
const opSnap = o => o && ({ op_date: o.op_date, work_order: o.work_order, dept: o.dept, name: o.name, product: o.product, unit: o.unit, pieces: o.pieces,
  reinf: o.reinf, handle: o.handle, bottom: o.bottom, size: o.size, mode: o.mode, workers: o.workers, team_output: o.team_output, rate: o.rate,
  prod_qty: o.prod_qty, prod_hours: o.prod_hours, notes: o.notes, by: o.by_name });
const opLabel = o => `رقم أمر العمل ${o.work_order || '—'} · ${o.dept} · ${o.name}`;

app.put('/api/operations/:id', auth, wrap(async (req, res) => {
  if (!(await ownedOp(req, res))) return;
  const [[old]] = await pool.query(OPS_SQL + ' WHERE o.id=?', [+req.params.id]);
  const op = cleanOp(req.body);
  if (typeof op === 'string') return fail(res, 400, op);
  const prod = cleanProd(req.body);
  if (typeof prod === 'string') return fail(res, 400, prod);
  await pool.query('UPDATE operations SET ? WHERE id=?', [op, +req.params.id]);
  await syncProd(+req.params.id, prod, req.user.id);
  const [[row]] = await pool.query(OPS_SQL + ' WHERE o.id=?', [+req.params.id]);
  await audit.log(req, 'ops', 'edit', row.id, opSnap(old), opSnap(row), opLabel(row));
  res.json({ operation: row });
}));

app.delete('/api/operations/:id', auth, wrap(async (req, res) => {
  if (!(await ownedOp(req, res))) return;
  const [[old]] = await pool.query(OPS_SQL + ' WHERE o.id=?', [+req.params.id]);
  await audit.log(req, 'ops', 'delete', old.id, opSnap(old), null, opLabel(old));
  await pool.query('DELETE FROM production_log WHERE op_id=?', [+req.params.id]);
  await pool.query('DELETE FROM operations WHERE id=?', [+req.params.id]);
  res.json({ ok: true });
}));

// تنزيل ملف Excel بنفس شكل جدول حصر العمليات (للمدير)
app.get('/api/export.xlsx', auth, adminOnly, wrap(async (req, res) => {
  const [rows] = await pool.query(OPS_SQL + ' ORDER BY FIELD(o.dept,?,?,?), o.created_at', LISTS.dept);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'المصنع الوطني';
  const ws = wb.addWorksheet('العمليات', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 4 }] });
  const cols = [
    ['رقم أمر العمل', 14], ['القسم', 14], ['اسم المرحلة', 26], ['نوع العمل', 26], ['المقاس', 12], ['يدوي أو ماكينة', 15],
    ['تصنيف العمل', 12], ['قطعة / قطعتين (للأكياس)', 14], ['تقوية (للأكياس)', 14], ['نوع اليد (للأكياس)', 14], ['التكعيب (للأكياس)', 14],
    ['الإنتاج بالساعة (لعامل واحد)', 15], ['عدد العمال على هذه المرحلة', 14], ['عدد القطع المنتجة — ساعة واحدة', 16],
    ['النقاط للوحدة (تلقائي)', 14], ['ملاحظات (صعوبات، أخطاء شائعة، شو بأثر على السرعة)', 42], ['أضافها', 16], ['تاريخ الإضافة', 13],
  ];
  cols.forEach(([, w], i) => (ws.getColumn(i + 1).width = w));
  const font = { name: 'Arial', size: 11 };
  ws.mergeCells(1, 1, 1, cols.length);
  ws.getCell('A1').value = 'نموذج حصر عمليات قسم التجليد — المصنع الوطني';
  ws.getCell('A1').font = { ...font, size: 14, bold: true };
  ws.mergeCells(2, 1, 2, cols.length);
  ws.getCell('A2').value = `تاريخ التنزيل: ${new Date().toISOString().slice(0, 10)} · عدد العمليات: ${rows.length} · النقاط للوحدة = 60 ÷ إنتاج العامل الواحد بالساعة · الهدف اليومي 480 نقطة`;
  ws.getCell('A2').font = { ...font, size: 10, color: { argb: 'FF65767D' } };
  const head = ws.getRow(4);
  head.values = cols.map(c => c[0]);
  head.height = 48;
  head.eachCell(c => {
    c.font = { ...font, bold: true };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F3F3' } };
    c.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  });
  const border = { style: 'thin', color: { argb: 'FFDDE3E5' } };
  rows.forEach((o, i) => {
    const r = 5 + i;
    const team = +o.team_output || 0, w = +o.workers || 0;
    const row = ws.getRow(r);
    row.values = [
      o.work_order, o.dept, o.name, o.product, o.size, o.mode, o.unit, o.pieces || '', o.reinf, o.handle, o.bottom,
      { formula: `IF(N(M${r})=0,"",ROUND(N${r}/M${r},2))`, result: w > 0 ? Math.round((team / w) * 100) / 100 : '' },
      w, team,
      { formula: `IF(N(N${r})=0,"",ROUND(60*M${r}/N${r},2))`, result: team > 0 ? Math.round((6000 * w) / team) / 100 : '' },
      o.notes || '', o.by_name, new Date(o.created_at),
    ];
    row.eachCell({ includeEmpty: true }, (c, n) => {
      if (n > cols.length) return;
      c.font = font;
      c.border = { top: border, bottom: border, left: border, right: border };
      c.alignment = { vertical: 'top', horizontal: n === 1 ? 'right' : undefined, wrapText: n === 3 || n === 4 || n === 16 };
    });
    const pts = row.getCell(15);
    pts.font = { ...font, bold: true };
    pts.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6F4EA' } };
    row.getCell(18).numFmt = 'yyyy-mm-dd';
  });
  ws.pageSetup = { orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '4:4' };
  ws.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: cols.length } };
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(`عمليات-التجليد-${new Date().toISOString().slice(0, 10)}.xlsx`),
  });
  await wb.xlsx.write(res);
  res.end();
}));

// ── إدارة المستخدمين (للمدير) ──
const cleanSections = v => (Array.isArray(v) ? [...new Set(v.map(Number).filter(n => Number.isInteger(n) && n > 0))].join(',') : '');
app.get('/api/users', auth, adminOnly, wrap(async (req, res) => {
  const [rows] = await pool.query(`SELECT u.*, (SELECT COUNT(*) FROM operations o WHERE o.user_id=u.id) AS ops_count
    FROM users u ORDER BY u.role, u.full_name`);
  const [secs] = await pool.query('SELECT id, name, active FROM daily_sections ORDER BY sort_order, id');
  res.json({ users: rows.map(u => ({ ...publicUser(u), ops_count: u.ops_count })), perms: perms.PERMS, sections: secs });
}));

// حساب «نموذج قسم بس»: قسم واحد، وإذا القسم إله ماكينات (سراج، فلكسو) لازم ماكينة منه
// حساب النموذج: الصلاحية الإضافية الوحيدة المسموحة هي تسجيل ساعات العمل
// حساب النموذج: الصلاحيات الإضافية المسموحة: تسجيل ساعات العمل، وعرض تقارير قسمه (عرض بس)
const formPerms = list => perms.cleanPerms((Array.isArray(list) ? list : []).filter(k => k === 'hours_edit' || k === 'daily_view'));
async function formAccount(sectionsIn, machineIn) {
  const ids = (Array.isArray(sectionsIn) ? sectionsIn : []).map(Number).filter(Boolean);
  if (ids.length !== 1) return 'اختار قسم واحد بس لحساب النموذج';
  const [[sec]] = await pool.query('SELECT id, name FROM daily_sections WHERE id=?', [ids[0]]);
  if (!sec) return 'اختار القسم';
  const list = await dailyPage.machinesOf(sec.name);
  if (!list) return { sections: String(sec.id), machine: '' };
  const m = String(machineIn || '');
  if (m === '*') return { sections: String(sec.id), machine: '*' }; // كل ماكينات القسم: بيختار بالنموذج
  if (!list.includes(m)) return 'اختار الماكينة (قسم ' + sec.name + ')';
  return { sections: String(sec.id), machine: m };
}

app.post('/api/users', auth, adminOnly, wrap(async (req, res) => {
  const username = String(req.body.username || '').trim();
  const full_name = String(req.body.full_name || '').trim().slice(0, 100);
  const password = String(req.body.password || '');
  const role = ['admin', 'hours', 'machine'].includes(req.body.role) ? req.body.role : 'supervisor';
  const form = role === 'machine' ? await formAccount(req.body.sections, req.body.machine) : null;
  if (typeof form === 'string') return fail(res, 400, form);
  const machine = form ? form.machine : '';
  const p = form ? formPerms(req.body.perms) : perms.cleanPerms(req.body.perms), sections = form ? form.sections : cleanSections(req.body.sections);
  if (!/^[A-Za-z0-9_.\-]{3,50}$/.test(username)) return fail(res, 400, 'اسم المستخدم: 3 أحرف أو أكثر، إنجليزي وأرقام بس');
  if (!full_name) return fail(res, 400, 'اكتب الاسم الكامل');
  if (password.length < 6) return fail(res, 400, 'كلمة السر لازم 6 أحرف أو أكثر');
  try {
    const [r] = await pool.query('INSERT INTO users (username, full_name, password_hash, role, perms, sections, machine) VALUES (?,?,?,?,?,?,?)',
      [username, full_name, await bcrypt.hash(password, 10), role, p, sections, machine]);
    await audit.log(req, 'users', 'add', r.insertId, null, { username, full_name, role, perms: p, sections, machine }, username);
    res.status(201).json({ id: r.insertId });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return fail(res, 400, 'اسم المستخدم مستخدم قبل');
    throw e;
  }
}));

app.put('/api/users/:id', auth, adminOnly, wrap(async (req, res) => {
  const id = +req.params.id;
  const [[u]] = await pool.query('SELECT * FROM users WHERE id=?', [id]);
  if (!u) return fail(res, 404, 'المستخدم مش موجود');
  const set = {};
  if (req.body.full_name !== undefined) {
    const n = String(req.body.full_name).trim().slice(0, 100);
    if (!n) return fail(res, 400, 'اكتب الاسم الكامل');
    set.full_name = n;
  }
  if (req.body.role !== undefined) set.role = ['admin', 'hours', 'machine'].includes(req.body.role) ? req.body.role : 'supervisor';
  const role = set.role || u.role;
  if (role === 'machine') {
    const form = await formAccount(req.body.sections !== undefined ? req.body.sections : String(u.sections || '').split(',').filter(Boolean),
      req.body.machine !== undefined ? req.body.machine : u.machine);
    if (typeof form === 'string') return fail(res, 400, form);
    set.machine = form.machine; set.sections = form.sections;
    set.perms = req.body.perms !== undefined ? formPerms(req.body.perms) : formPerms(String(u.perms || '').split(','));
  } else if (set.role) set.machine = '';
  if (req.body.active !== undefined) set.active = req.body.active ? 1 : 0;
  if (req.body.perms !== undefined && role !== 'machine') set.perms = perms.cleanPerms(req.body.perms);
  if (req.body.sections !== undefined && role !== 'machine') set.sections = cleanSections(req.body.sections);
  if (req.body.password) {
    if (String(req.body.password).length < 6) return fail(res, 400, 'كلمة السر لازم 6 أحرف أو أكثر');
    set.password_hash = await bcrypt.hash(String(req.body.password), 10);
  }
  if (id === req.user.id && ((set.role && set.role !== 'admin') || set.active === 0))
    return fail(res, 400, 'ما بتقدر توقف حسابك أو تشيل صلاحية المدير عن حالك');
  if (!Object.keys(set).length) return res.json({ ok: true });
  await pool.query('UPDATE users SET ? WHERE id=?', [set, id]);
  { const pick = o => ({ full_name: o.full_name, role: o.role, active: o.active, perms: o.perms, sections: o.sections, machine: o.machine, ...(set.password_hash ? { password: '' } : {}) });
    await audit.log(req, 'users', 'edit', id, pick(u), { ...pick({ ...u, ...set }), ...(set.password_hash ? { password: 'تغيّرت' } : {}) }, u.username); }
  res.json({ ok: true });
}));

// ── سجل الإنتاج اليومي (جديد) ──
const LOG_SQL = `SELECT p.id, p.user_id, p.op_id, DATE_FORMAT(p.work_date,'%Y-%m-%d') AS work_date, p.dept, p.work_order, p.name, p.unit,
  p.qty, p.workers, p.hours, p.ppu, p.notes, p.created_at, u.full_name AS by_name FROM production_log p JOIN users u ON u.id=p.user_id`;
// المشرف بيشوف تسجيلاته هو بس، وبدون نقاط الوحدة — الأرقام والنسب للمدير بس
const forUser = (u, row) => { if (u.role === 'admin') return row; const { ppu, ...rest } = row; return rest; };
const isDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(d + 'T00:00:00Z'));

async function cleanLog(b) {
  const opId = Math.trunc(Number(b.op_id));
  const [[op]] = await pool.query('SELECT * FROM operations WHERE id=?', [opId]);
  if (!op) return 'اختار المرحلة';
  const team = +op.team_output || +op.rate * +op.workers;
  if (!(team > 0 && op.workers > 0)) return 'المرحلة هاي ما إلها إنتاجية محسوبة';
  const work_date = String(b.work_date || '');
  if (!isDate(work_date)) return 'اختار التاريخ';
  if (Date.parse(work_date + 'T00:00:00Z') > Date.now() + 864e5) return 'التاريخ لسا ما إجا';
  const qty = Math.round(Number(b.qty) * 100) / 100, workers = Math.trunc(Number(b.workers)), hours = Math.round(Number(b.hours) * 100) / 100;
  if (!(qty > 0 && qty <= 1000000)) return 'اكتب الكمية اللي انعملت';
  if (!(workers >= 1 && workers <= 500)) return 'اكتب عدد العمال (واحد على الأقل)';
  if (!(hours > 0 && hours <= 24)) return 'اكتب عدد الساعات (من 0 لـ 24)';
  return {
    op_id: op.id, work_date, dept: op.dept, work_order: op.work_order || '', name: op.name, unit: op.unit,
    qty, workers, hours, ppu: Math.round((60 * op.workers / team) * 10000) / 10000, notes: String(b.notes ?? '').trim().slice(0, 2000),
  };
}

app.get('/api/production', auth, wrap(async (req, res) => {
  const days = Math.min(Math.max(Math.trunc(+req.query.days) || 30, 1), 3660);
  const admin = req.user.role === 'admin';
  const [rows] = await pool.query(LOG_SQL + ' WHERE p.work_date >= CURDATE() - INTERVAL ? DAY' + (admin ? '' : ' AND p.user_id=?') +
    ' ORDER BY p.work_date DESC, p.id DESC', admin ? [days] : [days, req.user.id]);
  res.json({ rows: rows.map(r => forUser(req.user, r)) });
}));

app.post('/api/production', auth, wrap(async (req, res) => {
  const row = await cleanLog(req.body);
  if (typeof row === 'string') return fail(res, 400, row);
  const [r] = await pool.query('INSERT INTO production_log SET ?', { ...row, user_id: req.user.id });
  const [[out]] = await pool.query(LOG_SQL + ' WHERE p.id=?', [r.insertId]);
  await audit.log(req, 'prod', 'add', r.insertId, null, out, `رقم أمر العمل ${out.work_order || '—'} · ${out.name}`);
  res.status(201).json({ row: forUser(req.user, out) });
}));

async function ownedLog(req, res) {
  const [[row]] = await pool.query('SELECT * FROM production_log WHERE id=?', [+req.params.id]);
  if (!row) { fail(res, 404, 'التسجيل مش موجود'); return null; }
  if (req.user.role !== 'admin' && row.user_id !== req.user.id) { fail(res, 403, 'بس المدير أو صاحب التسجيل بيقدر يعدّله'); return null; }
  return row;
}

app.put('/api/production/:id', auth, wrap(async (req, res) => {
  if (!(await ownedLog(req, res))) return;
  const row = await cleanLog(req.body);
  if (typeof row === 'string') return fail(res, 400, row);
  const [[old]] = await pool.query(LOG_SQL + ' WHERE p.id=?', [+req.params.id]);
  await pool.query('UPDATE production_log SET ? WHERE id=?', [row, +req.params.id]);
  const [[out]] = await pool.query(LOG_SQL + ' WHERE p.id=?', [+req.params.id]);
  await audit.log(req, 'prod', 'edit', out.id, old, out, `رقم أمر العمل ${out.work_order || '—'} · ${out.name}`);
  res.json({ row: forUser(req.user, out) });
}));

app.delete('/api/production/:id', auth, wrap(async (req, res) => {
  if (!(await ownedLog(req, res))) return;
  const [[old]] = await pool.query(LOG_SQL + ' WHERE p.id=?', [+req.params.id]);
  await audit.log(req, 'prod', 'delete', old.id, old, null, `رقم أمر العمل ${old.work_order || '—'} · ${old.name}`);
  await pool.query('DELETE FROM production_log WHERE id=?', [+req.params.id]);
  res.json({ ok: true });
}));

// للتحليلات (للمدير، قراءة فقط)
app.get('/api/stats/production', auth, adminOnly, wrap(async (req, res) => {
  const [rows] = await pool.query(`SELECT DATE_FORMAT(work_date,'%Y-%m-%d') AS work_date, dept, work_order, name, unit, qty, workers, hours, ppu
    FROM production_log ORDER BY work_date`);
  res.json({ rows });
}));

// ── تفاصيل أمر العمل: آخر اللي انسجّل لنفس الرقم، من العمليات (حمزة) أو ساعات العمل (أم محمد) ──
// بيستعملها النموذجين عشان يتعبّوا لحالهم لما ينكتب رقم أمر عمل معروف
const SPEC_KEYS = ['unit', 'size', 'pieces', 'reinf', 'bottom', 'handle'];
app.get('/api/orders/:wo', auth, wrap(async (req, res) => {
  const wo = String(req.params.wo || '').trim().slice(0, 30);
  const cols = "product, unit, size, pieces, reinf, bottom, handle, created_at";
  const [ops] = await pool.query(`SELECT ${cols}, '' customer, 'ops' src FROM operations WHERE work_order=? ORDER BY id DESC LIMIT 50`, [wo]);
  const [hrs] = await pool.query(`SELECT ${cols}, customer, details, 'hours' src FROM work_hours WHERE work_order=? ORDER BY id DESC LIMIT 50`, [wo]);
  const all = [...ops, ...hrs].sort((a, b) => b.created_at - a.created_at);
  if (!all.length) return res.json({ found: false });
  const withSpec = all.find(r => r.unit) || all[0];
  const spec = Object.fromEntries(SPEC_KEYS.map(k => [k, LISTS[k].includes(withSpec[k]) ? withSpec[k] : '']));
  res.json({
    found: true, spec,
    customer: (hrs.find(r => r.customer) || {}).customer || '',
    // وصف المنتج: من نفس الصفحة أول، وإذا ما في من التانية
    product_ops: (ops.find(r => r.product) || hrs.find(r => r.product) || {}).product || '',
    product_hours: (hrs.find(r => r.product) || ops.find(r => r.product) || {}).product || '',
    details: withSpec.src === 'hours' ? withSpec.details || '' : '', // من نفس السطر، عشان ما تختلف عن الاختيارات
    units: [...new Set(all.map(r => r.unit).filter(Boolean))], // أكثر من وحدة = أمر فيه علبة وكيس
  });
}));

hoursPage.routes(app, { pool, auth, wrap, fail, LISTS, penalties: () => hrPage.penalties(pool) });
dailyPage.routes(app, { pool, auth, wrap, fail, adminOnly });
hrPage.routes(app, { pool, auth, wrap, fail, adminOnly });
audit.routes(app, { auth, adminOnly, wrap });

app.use('/api', (req, res) => fail(res, 404, 'مش موجود'));
app.use((err, req, res, next) => {
  console.error(err);
  if (err.type === 'entity.parse.failed') return fail(res, 400, 'طلب مش مفهوم');
  fail(res, 500, 'صار خطأ بالسيرفر');
});

initDb()
  .then(() => app.listen(+PORT, () => console.log(`✓ النظام شغّال على http://localhost:${PORT}`)))
  .catch(e => { console.error('✗ ما قدرت أتصل بقاعدة البيانات:', e.message); process.exit(1); });
