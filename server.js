// نظام حصر عمليات قسم التجليد — المصنع الوطني
// Express + MySQL — مستخدمين بصلاحيتين: admin (مدير) و supervisor (مشرف)
require('dotenv').config();
const path = require('path');
const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');

const {
  PORT = 3000, DB_HOST = 'localhost', DB_PORT = 3306, DB_USER, DB_PASS, DB_NAME = 'binding_ops',
  JWT_SECRET, ADMIN_USER = 'Admin', ADMIN_PASS, ADMIN_NAME = 'مدير النظام', COOKIE_SECURE = 'false',
} = process.env;

if (!JWT_SECRET || JWT_SECRET.length < 20 || JWT_SECRET.startsWith('replace_')) {
  console.error('✗ لازم تحط JWT_SECRET طويل وعشوائي بملف .env');
  process.exit(1);
}

// ── القوائم المسموحة (نفس اللي بالواجهة) ──
const LISTS = {
  dept: ['تجليد ذكور', 'تجليد إناث', 'تجاري'],
  unit: ['علبة', 'كيس'],
  reinf: ['مع تقوية', 'بدون تقوية'],
  handle: ['شبر', 'حبل', 'إيد كرفت', 'بدون يد'],
  bottom: ['عادي', 'قالب'],
  size: ['صغير', 'وسط', 'كبير', 'كل المقاسات'],
  mode: ['يدوي', 'ماكينة', 'يدوي + ماكينة'],
  src: ['قياس فعلي', 'تقدير / خبرة'],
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
    role ENUM('admin','supervisor') NOT NULL DEFAULT 'supervisor',
    active TINYINT(1) NOT NULL DEFAULT 1,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS operations (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    work_order VARCHAR(30) NOT NULL DEFAULT '',
    dept VARCHAR(30) NOT NULL,
    name VARCHAR(150) NOT NULL,
    product VARCHAR(150) NOT NULL DEFAULT '',
    unit VARCHAR(20) NOT NULL,
    reinf VARCHAR(30) NOT NULL DEFAULT '',
    handle VARCHAR(30) NOT NULL DEFAULT '',
    bottom VARCHAR(30) NOT NULL DEFAULT '',
    size VARCHAR(30) NOT NULL DEFAULT '',
    mode VARCHAR(30) NOT NULL DEFAULT '',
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
const publicUser = u => ({ id: u.id, username: u.username, full_name: u.full_name, role: u.role, active: !!u.active });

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
  res.cookie('sid', jwt.sign({ uid: u.id }, JWT_SECRET, { expiresIn: '12h' }), cookieOpts);
  res.json({ user: publicUser(u) });
}));

app.post('/api/logout', (req, res) => { res.clearCookie('sid', { ...cookieOpts, maxAge: undefined }); res.json({ ok: true }); });

// كل طلب بيقرأ المستخدم من القاعدة، عشان الإيقاف وتغيير الصلاحية يسري فوراً
const auth = wrap(async (req, res, next) => {
  let uid;
  try { uid = jwt.verify(req.cookies.sid || '', JWT_SECRET).uid; } catch { return fail(res, 401, 'لازم تسجّل دخول'); }
  const [[u]] = await pool.query('SELECT * FROM users WHERE id=?', [uid]);
  if (!u || !u.active) return fail(res, 401, 'لازم تسجّل دخول');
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
function cleanOp(b) {
  const s = (v, max) => String(v ?? '').trim().slice(0, max);
  const pick = k => (LISTS[k].includes(b[k]) ? b[k] : '');
  const op = {
    work_order: s(b.work_order, 30), dept: pick('dept'), name: s(b.name, 150), product: s(b.product, 150), unit: pick('unit'),
    reinf: '', handle: '', bottom: '', size: pick('size'), mode: pick('mode'),
    rate: Math.round(Number(b.rate) * 100) / 100, workers: Math.trunc(Number(b.workers)) || 1,
    src: pick('src'), notes: s(b.notes, 2000),
  };
  if (op.unit === 'كيس') { op.reinf = pick('reinf'); op.handle = pick('handle'); op.bottom = pick('bottom'); }
  if (!op.work_order) return 'اكتب رقم أمر العمل';
  if (!op.dept) return 'اختار القسم';
  if (!op.name) return 'اكتب اسم العملية';
  if (!op.unit) return 'اختار علبة أو كيس';
  if (!(op.rate > 0 && op.rate <= 100000)) return 'الإنتاج بالساعة لازم يكون رقم أكبر من صفر';
  if (op.workers < 1 || op.workers > 500) return 'عدد العمال مش منطقي';
  return op;
}

const OPS_SQL = `SELECT o.*, u.full_name AS by_name FROM operations o JOIN users u ON u.id=o.user_id`;

app.get('/api/operations', auth, wrap(async (req, res) => {
  const [rows] = await pool.query(OPS_SQL + ' ORDER BY FIELD(o.dept,?,?,?), o.created_at', LISTS.dept);
  res.json({ operations: rows });
}));

app.post('/api/operations', auth, wrap(async (req, res) => {
  const op = cleanOp(req.body);
  if (typeof op === 'string') return fail(res, 400, op);
  const [r] = await pool.query('INSERT INTO operations SET ?', { ...op, user_id: req.user.id });
  const [[row]] = await pool.query(OPS_SQL + ' WHERE o.id=?', [r.insertId]);
  res.status(201).json({ operation: row });
}));

async function ownedOp(req, res) {
  const [[row]] = await pool.query('SELECT * FROM operations WHERE id=?', [+req.params.id]);
  if (!row) { fail(res, 404, 'العملية مش موجودة'); return null; }
  if (req.user.role !== 'admin' && row.user_id !== req.user.id) { fail(res, 403, 'بس المدير أو صاحب العملية بيقدر يعدّلها'); return null; }
  return row;
}

app.put('/api/operations/:id', auth, wrap(async (req, res) => {
  if (!(await ownedOp(req, res))) return;
  const op = cleanOp(req.body);
  if (typeof op === 'string') return fail(res, 400, op);
  await pool.query('UPDATE operations SET ? WHERE id=?', [op, +req.params.id]);
  const [[row]] = await pool.query(OPS_SQL + ' WHERE o.id=?', [+req.params.id]);
  res.json({ operation: row });
}));

app.delete('/api/operations/:id', auth, wrap(async (req, res) => {
  if (!(await ownedOp(req, res))) return;
  await pool.query('DELETE FROM operations WHERE id=?', [+req.params.id]);
  res.json({ ok: true });
}));

// تنزيل CSV بينفتح على Excel (للمدير)
app.get('/api/export.csv', auth, adminOnly, wrap(async (req, res) => {
  const [rows] = await pool.query(OPS_SQL + ' ORDER BY FIELD(o.dept,?,?,?), o.created_at', LISTS.dept);
  const H = ['رقم أمر العمل', 'القسم', 'اسم العملية', 'المنتج', 'وحدة العد', 'تقوية', 'نوع اليد', 'التكعيب', 'المقاس', 'يدوي أو ماكينة',
    'الإنتاج بالساعة', 'عدد العمال', 'مصدر الرقم', 'النقاط للوحدة', 'ملاحظات', 'أضافها', 'تاريخ الإضافة'];
  const q = v => { v = String(v ?? ''); if (/^[=+\-@]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };
  const lines = rows.map(o => [o.work_order, o.dept, o.name, o.product, o.unit, o.reinf, o.handle, o.bottom, o.size, o.mode, o.rate, o.workers,
    o.src, Math.round(6000 / o.rate) / 100, o.notes, o.by_name, new Date(o.created_at).toISOString().slice(0, 10)].map(q).join(','));
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent('عمليات-التجليد.csv') });
  res.send('﻿' + [H.map(q).join(','), ...lines].join('\r\n'));
}));

// ── إدارة المستخدمين (للمدير) ──
app.get('/api/users', auth, adminOnly, wrap(async (req, res) => {
  const [rows] = await pool.query(`SELECT u.*, (SELECT COUNT(*) FROM operations o WHERE o.user_id=u.id) AS ops_count
    FROM users u ORDER BY u.role, u.full_name`);
  res.json({ users: rows.map(u => ({ ...publicUser(u), ops_count: u.ops_count })) });
}));

app.post('/api/users', auth, adminOnly, wrap(async (req, res) => {
  const username = String(req.body.username || '').trim();
  const full_name = String(req.body.full_name || '').trim().slice(0, 100);
  const password = String(req.body.password || '');
  const role = req.body.role === 'admin' ? 'admin' : 'supervisor';
  if (!/^[A-Za-z0-9_.\-]{3,50}$/.test(username)) return fail(res, 400, 'اسم المستخدم: 3 أحرف أو أكثر، إنجليزي وأرقام بس');
  if (!full_name) return fail(res, 400, 'اكتب الاسم الكامل');
  if (password.length < 6) return fail(res, 400, 'كلمة السر لازم 6 أحرف أو أكثر');
  try {
    const [r] = await pool.query('INSERT INTO users (username, full_name, password_hash, role) VALUES (?,?,?,?)',
      [username, full_name, await bcrypt.hash(password, 10), role]);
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
  if (req.body.role !== undefined) set.role = req.body.role === 'admin' ? 'admin' : 'supervisor';
  if (req.body.active !== undefined) set.active = req.body.active ? 1 : 0;
  if (req.body.password) {
    if (String(req.body.password).length < 6) return fail(res, 400, 'كلمة السر لازم 6 أحرف أو أكثر');
    set.password_hash = await bcrypt.hash(String(req.body.password), 10);
  }
  if (id === req.user.id && (set.role === 'supervisor' || set.active === 0))
    return fail(res, 400, 'ما بتقدر توقف حسابك أو تشيل صلاحية المدير عن حالك');
  if (!Object.keys(set).length) return res.json({ ok: true });
  await pool.query('UPDATE users SET ? WHERE id=?', [set, id]);
  res.json({ ok: true });
}));

app.use('/api', (req, res) => fail(res, 404, 'مش موجود'));
app.use((err, req, res, next) => {
  console.error(err);
  if (err.type === 'entity.parse.failed') return fail(res, 400, 'طلب مش مفهوم');
  fail(res, 500, 'صار خطأ بالسيرفر');
});

initDb()
  .then(() => app.listen(+PORT, () => console.log(`✓ النظام شغّال على http://localhost:${PORT}`)))
  .catch(e => { console.error('✗ ما قدرت أتصل بقاعدة البيانات:', e.message); process.exit(1); });
