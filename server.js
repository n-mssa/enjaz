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
    team_output: Math.round(Number(b.team_output) * 100) / 100, workers: Math.trunc(Number(b.workers)) || 0,
    src: 'قياس فعلي', notes: s(b.notes, 2000),
  };
  // إنتاجية العامل الواحد بالساعة = إنتاج الكل ÷ عدد العمال (النظام بيحسبها، مش المدخل)
  op.rate = op.workers > 0 ? Math.round((op.team_output / op.workers) * 100) / 100 : 0;
  const bag = op.unit === 'كيس';
  if (bag) { op.reinf = pick('reinf'); op.handle = pick('handle'); op.bottom = pick('bottom'); }
  if (!op.work_order) return 'اكتب رقم أمر العمل';
  if (!op.product) return 'اكتب المنتج أو نوع الشغل';
  if (!op.dept) return 'اختار القسم';
  if (!op.name) return 'اكتب اسم العملية';
  if (!op.unit) return 'اختار علبة أو كيس';
  if (bag && !op.reinf) return 'اختار التقوية';
  if (bag && !op.handle) return 'اختار نوع اليد';
  if (bag && !op.bottom) return 'اختار التكعيب';
  if (!op.size) return 'اختار المقاس';
  if (!op.mode) return 'اختار يدوي أو ماكينة';
  if (op.workers < 1 || op.workers > 500) return 'اكتب عدد العمال (واحد على الأقل)';
  if (!(op.team_output > 0 && op.team_output <= 1000000)) return 'اكتب كم طلّعوا كلهم بالساعة';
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

// تنزيل ملف Excel بنفس شكل جدول حصر العمليات (للمدير)
app.get('/api/export.xlsx', auth, adminOnly, wrap(async (req, res) => {
  const [rows] = await pool.query(OPS_SQL + ' ORDER BY FIELD(o.dept,?,?,?), o.created_at', LISTS.dept);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'المصنع الوطني';
  const ws = wb.addWorksheet('العمليات', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 4 }] });
  const cols = [
    ['رقم أمر العمل', 14], ['القسم', 14], ['اسم العملية', 26], ['المنتج / نوع الشغل', 26], ['المقاس', 12], ['يدوي أو ماكينة', 15],
    ['وحدة العد', 11], ['تقوية (للأكياس)', 14], ['نوع اليد (للأكياس)', 14], ['التكعيب (للأكياس)', 14],
    ['الإنتاج بالساعة (لعامل واحد)', 15], ['عدد العمال على العملية', 13], ['إنتاج كل العمال بالساعة', 15],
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
      o.work_order, o.dept, o.name, o.product, o.size, o.mode, o.unit, o.reinf, o.handle, o.bottom,
      { formula: `IF(N(L${r})=0,"",ROUND(M${r}/L${r},2))`, result: w > 0 ? Math.round((team / w) * 100) / 100 : '' },
      w, team,
      { formula: `IF(N(M${r})=0,"",ROUND(60*L${r}/M${r},2))`, result: team > 0 ? Math.round((6000 * w) / team) / 100 : '' },
      o.notes || '', o.by_name, new Date(o.created_at),
    ];
    row.eachCell({ includeEmpty: true }, (c, n) => {
      if (n > cols.length) return;
      c.font = font;
      c.border = { top: border, bottom: border, left: border, right: border };
      c.alignment = { vertical: 'top', horizontal: n === 1 ? 'right' : undefined, wrapText: n === 3 || n === 4 || n === 15 };
    });
    const pts = row.getCell(14);
    pts.font = { ...font, bold: true };
    pts.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6F4EA' } };
    row.getCell(17).numFmt = 'yyyy-mm-dd';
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
