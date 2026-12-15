// صفحة ساعات العمل — بنفس أعمدة شيت Excel اللي بينعبّى يدوي، بس الساعات بتنحسب لحالها.
// بيستعملها حساب من نوع «ساعات العمل» (role = hours) والمدير بس. المشرفين ما بيوصلوها.
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const ExcelJS = require('exceljs');

const BREAKS = { lunch: 30, prayer: 20, evening: 10 }; // بالدقايق، نفس اللي بالواجهة
const DAYS = ['الاحد', 'الاثنين', 'الثلاثاء', 'الاربعاء', 'الخميس', 'الجمعة', 'السبت'];
const SEED_NAMES = ['رؤى', 'فاطمة', 'دلال', 'رشا', 'رحمة', 'نجاح', 'مريم علي', 'رغد علي', 'فرح السيد',
  'اسماء السوفاني', 'صفا عاطف', 'فرح عوني', 'دانية', 'ملاك', 'الاء الميمي', 'انعام ابراهيم'];

async function init(pool, { HOURS_USER, HOURS_PASS, HOURS_NAME }) {
  // نوع حساب جديد «hours». بيضيفه للقائمة بدون ما يغيّر أي حساب موجود.
  const [[col]] = await pool.query(`SELECT COLUMN_TYPE t FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='role'`);
  if (col && !col.t.includes("'hours'")) {
    await pool.query("ALTER TABLE users MODIFY role ENUM('admin','supervisor','hours') NOT NULL DEFAULT 'supervisor'");
    console.log('✓ انضاف نوع حساب «ساعات العمل»');
  }

  await pool.query(`CREATE TABLE IF NOT EXISTS work_hours (
    id         INT AUTO_INCREMENT PRIMARY KEY,
    user_id    INT           NULL,               -- مين سجّله (فاضي للسطور اللي انقلت من الشيت القديم)
    work_date  DATE          NOT NULL,
    work_order VARCHAR(30)   NOT NULL,
    customer   VARCHAR(150)  NOT NULL DEFAULT '',
    product    VARCHAR(200)  NOT NULL DEFAULT '',
    name       VARCHAR(100)  NOT NULL,
    start_time TIME          NULL,               -- فاضي للسطور القديمة (الشيت كان فيه الساعات بس)
    end_time   TIME          NULL,
    lunch      TINYINT(1)    NOT NULL DEFAULT 0,
    prayer     TINYINT(1)    NOT NULL DEFAULT 0,
    evening    TINYINT(1)    NOT NULL DEFAULT 0,
    minutes    INT           NOT NULL,           -- صافي دقايق الشغل بعد الاستراحات
    qty        DECIMAL(12,2) NULL,
    imported   TINYINT(1)    NOT NULL DEFAULT 0,
    created_at TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX (work_date), INDEX (work_order)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS work_hours_notes (
    work_date  DATE        NOT NULL,
    work_order VARCHAR(30) NOT NULL,
    notes      TEXT        NOT NULL,
    PRIMARY KEY (work_date, work_order)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  // أول تشغيل بس: بنقل بيانات الشيت القديم (28/11 لحد 14/12) من hours-import.json
  const file = path.join(__dirname, 'hours-import.json');
  const [[{ n }]] = await pool.query('SELECT COUNT(*) n FROM work_hours');
  if (n === 0 && fs.existsSync(file)) {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      for (const r of data.rows)
        await conn.query('INSERT INTO work_hours SET ?', {
          work_date: r.date, work_order: r.work_order, customer: r.customer, product: r.product, name: r.name,
          start_time: r.start, end_time: r.end, lunch: +r.lunch, prayer: +r.prayer, evening: +r.evening,
          minutes: r.minutes, qty: r.qty, imported: r.imported ? 1 : 0,
        });
      for (const [k, t] of Object.entries(data.notes)) {
        const [d, wo] = k.split('|');
        await conn.query('INSERT IGNORE INTO work_hours_notes VALUES (?,?,?)', [d, wo, t]);
      }
      await conn.commit();
      console.log(`✓ انقلت ${data.rows.length} سطر من شيت الساعات القديم`);
    } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  }

  // حساب «ساعات العمل» من ملف .env، بينعمل مرة وحدة بس إذا مش موجود
  if (HOURS_USER && HOURS_PASS) {
    const [[u]] = await pool.query('SELECT id FROM users WHERE username=?', [HOURS_USER]);
    if (!u) {
      await pool.query('INSERT INTO users (username, full_name, password_hash, role) VALUES (?,?,?,?)',
        [HOURS_USER, HOURS_NAME, await bcrypt.hash(HOURS_PASS, 10), 'hours']);
      console.log(`✓ انعمل حساب ساعات العمل: ${HOURS_USER}`);
    }
  }
}

const toMin = t => { const m = /^(\d{1,2}):(\d{2})$/.exec(t); return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null; };
const isDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(new Date(d + 'T00:00:00Z'));
const s = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

function clean(b) {
  const r = {
    work_date: s(b.date, 10), work_order: s(b.work_order, 30), customer: s(b.customer, 150), product: s(b.product, 200),
    name: s(b.name, 100), start_time: s(b.start, 5), end_time: s(b.end, 5),
    lunch: b.lunch ? 1 : 0, prayer: b.prayer ? 1 : 0, evening: b.evening ? 1 : 0,
    qty: b.qty === '' || b.qty == null ? null : Number(b.qty),
  };
  if (!isDate(r.work_date)) return 'التاريخ مش صحيح';
  if (!r.work_order) return 'اكتب رقم أمر العمل';
  if (!r.name) return 'اكتب اسم العاملة';
  const a = toMin(r.start_time), z = toMin(r.end_time);
  if (a === null) return 'اكتب من الساعة كم';
  if (z === null) return 'اكتب لحد الساعة كم';
  if (z <= a) return 'وقت النهاية لازم يكون بعد وقت البداية';
  r.minutes = z - a - r.lunch * BREAKS.lunch - r.prayer * BREAKS.prayer - r.evening * BREAKS.evening;
  if (r.minutes <= 0) return 'الاستراحات أكثر من وقت الشغل';
  if (r.qty !== null && !(r.qty >= 0 && r.qty < 1e7)) return 'الكمية لازم تكون رقم';
  return r;
}

const ROW_SQL = `SELECT id, DATE_FORMAT(work_date,'%Y-%m-%d') date, work_order, customer, product, name,
  TIME_FORMAT(start_time,'%H:%i') start, TIME_FORMAT(end_time,'%H:%i') end, lunch, prayer, evening, minutes, qty, imported
  FROM work_hours`;
const shape = r => ({ ...r, lunch: !!r.lunch, prayer: !!r.prayer, evening: !!r.evening, imported: !!r.imported,
  qty: r.qty == null ? null : Number(r.qty) });

function routes(app, { pool, auth, wrap, fail }) {
  // المدير وحساب الساعات بس
  // HOURS_VIEWERS بملف .env: أسماء مستخدمين (مفصولة بفاصلة) بيشوفوا «عرض» وتنزيل الشيت بس، بدون تسجيل أو تعديل
  const viewers = String(process.env.HOURS_VIEWERS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  const canEdit = u => ['admin', 'hours'].includes(u.role);
  const canView = u => canEdit(u) || viewers.includes(String(u.username).toLowerCase());
  const deny = res => fail(res, 403, 'هاي الصفحة لحساب ساعات العمل والمدير بس');
  const READ_ONLY = new Set(['/all', '/suggest', '/export.xlsx']);
  const allowed = (req, res, next) => {
    if (canEdit(req.user)) return next();
    if (canView(req.user) && req.method === 'GET' && READ_ONLY.has(req.path.replace(/^\/api\/hours/, ''))) return next();
    deny(res);
  };
  const g = (m, url, fn) => app[m]('/api/hours' + url, auth, allowed, wrap(fn));

  // كل السجلات، لتبويب «عرض» (نفس شكل الشيت)
  g('get', '/all', async (req, res) => {
    const [rows] = await pool.query(ROW_SQL + ' ORDER BY work_date DESC, id');
    const [nr] = await pool.query("SELECT DATE_FORMAT(work_date,'%Y-%m-%d') d, work_order, notes FROM work_hours_notes");
    res.json({ rows: rows.map(shape), notes: Object.fromEntries(nr.map(x => [x.d + '|' + x.work_order, x.notes])) });
  });

  g('get', '/day', async (req, res) => {
    const d = String(req.query.date || '');
    if (!isDate(d)) return fail(res, 400, 'التاريخ مش صحيح');
    const [rows] = await pool.query(ROW_SQL + ' WHERE work_date=? ORDER BY id', [d]);
    const [nr] = await pool.query('SELECT work_order, notes FROM work_hours_notes WHERE work_date=?', [d]);
    res.json({ rows: rows.map(shape), notes: Object.fromEntries(nr.map(x => [x.work_order, x.notes])) });
  });

  // اقتراحات: الأسماء، وأوامر العمل مع اسم الزبون ووصف المنتج (آخر قيمة لكل أمر)
  g('get', '/suggest', async (req, res) => {
    const [nm] = await pool.query('SELECT DISTINCT name FROM work_hours WHERE imported=0');
    const [os] = await pool.query(`SELECT w.work_order, w.customer, w.product FROM work_hours w
      JOIN (SELECT work_order, MAX(id) id FROM work_hours GROUP BY work_order) l ON l.id=w.id`);
    const names = [...new Set([...SEED_NAMES, ...nm.map(x => x.name)])].sort((a, b) => a.localeCompare(b, 'ar'));
    res.json({ names, orders: Object.fromEntries(os.map(o => [o.work_order, { customer: o.customer, product: o.product }])), role: req.user.role, viewOnly: !canEdit(req.user) });
  });

  g('post', '', async (req, res) => {
    const r = clean(req.body);
    if (typeof r === 'string') return fail(res, 400, r);
    const [x] = await pool.query('INSERT INTO work_hours SET ?', { ...r, user_id: req.user.id });
    const [[row]] = await pool.query(ROW_SQL + ' WHERE id=?', [x.insertId]);
    res.status(201).json({ row: shape(row) });
  });

  g('delete', '/:id', async (req, res) => {
    const [x] = await pool.query('DELETE FROM work_hours WHERE id=?', [+req.params.id]);
    if (!x.affectedRows) return fail(res, 404, 'السطر مش موجود');
    res.json({ ok: true });
  });

  g('put', '/notes', async (req, res) => {
    const d = s(req.body.date, 10), wo = s(req.body.work_order, 30);
    if (!isDate(d) || !wo) return fail(res, 400, 'طلب مش مفهوم');
    const t = String(req.body.notes ?? '').trim().slice(0, 2000);
    if (t) await pool.query('INSERT INTO work_hours_notes VALUES (?,?,?) ON DUPLICATE KEY UPDATE notes=VALUES(notes)', [d, wo, t]);
    else await pool.query('DELETE FROM work_hours_notes WHERE work_date=? AND work_order=?', [d, wo]);
    res.json({ ok: true });
  });

  // تنزيل الشيت بنفس شكل ملف Excel الأصلي بالضبط
  g('get', '/export.xlsx', async (req, res) => {
    const [all] = await pool.query(ROW_SQL + ' ORDER BY work_date, id');
    const [nr] = await pool.query("SELECT DATE_FORMAT(work_date,'%Y-%m-%d') d, work_order, notes FROM work_hours_notes");
    const notes = Object.fromEntries(nr.map(x => [x.d + '|' + x.work_order, x.notes]));

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Sheet1', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }] });
    const widths = { A: 15.86, B: 9, C: 17.29, D: 14.86, E: 13.43, F: 13.29, G: 14.86, H: 8.43, I: 11.86, J: 13, K: 15.71, L: 44.43, M: 17.86 };
    for (const [k, w] of Object.entries(widths)) ws.getColumn(k).width = w;
    const head = ['التاريخ', 'اليوم', 'الاسم', 'عدد ساعات العمل', 'الكمية المنتجة', null, 'معدل الانتاج / عامل',
      'عدد العمال', 'مجموع الانتاج ', 'رقم امر العمل', 'اسم الزبون', 'وصف المنتج', 'الملاحظات'];
    const thin = { style: 'thin' }, med = { style: 'medium' };
    const center = { horizontal: 'center', vertical: 'middle', wrapText: true };
    const h = ws.getRow(1);
    h.height = 19.5;
    head.forEach((t, i) => {
      const c = h.getCell(i + 1);
      c.value = t;
      c.font = { name: 'Calibri', size: 11, bold: true };
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFC5E0B4' } };
      c.alignment = center;
      c.border = { top: thin, left: thin, bottom: thin, right: thin };
    });

    const days = [];
    for (const r of all.map(shape)) {
      let d = days[days.length - 1];
      if (!d || d.date !== r.date) days.push(d = { date: r.date, groups: [] });
      let gr = d.groups.find(x => x.wo === r.work_order);
      if (!gr) d.groups.push(gr = { wo: r.work_order, rows: [] });
      gr.rows.push(r);
    }
    const style = (c, fmt) => {
      c.font = { name: 'Calibri', size: 12, bold: true };
      c.alignment = center;
      c.border = { top: med, left: med, bottom: med, right: med };
      if (fmt) c.numFmt = fmt;
    };
    let n = 2;
    for (const d of days) {
      const dayStart = n;
      for (const gr of d.groups) {
        const gStart = n, last = gr.rows[gr.rows.length - 1];
        for (const r of gr.rows) {
          const row = ws.getRow(n);
          row.getCell('C').value = r.name;
          row.getCell('D').value = r.minutes / 1440;                      // وقت Excel، بينعرض 9:40
          row.getCell('E').value = r.qty;
          row.getCell('F').value = { formula: `(D${n}-(INT(D${n})))*24` }; // نفس معادلات الشيت
          row.getCell('G').value = { formula: `E${n}/F${n}` };
          for (const k of 'ABCDEFGHIJKLM') style(row.getCell(k), { D: 'h:mm', E: '0.00', F: '0.000' }[k]);
          row.height = 18;
          n++;
        }
        const gEnd = n - 1, top = ws.getRow(gStart);
        top.getCell('H').value = { formula: `COUNTA(C${gStart}:C${gEnd})` };
        top.getCell('I').value = { formula: `SUM(E${gStart}:E${gEnd})` };
        top.getCell('J').value = /^\d+$/.test(gr.wo) ? +gr.wo : gr.wo;
        top.getCell('K').value = last.customer || null;
        top.getCell('L').value = last.product || null;
        top.getCell('M').value = notes[d.date + '|' + gr.wo] || null;
        top.getCell('H').numFmt = '0';
        if (gEnd > gStart) for (const k of 'HIJKLM') ws.mergeCells(`${k}${gStart}:${k}${gEnd}`);
      }
      const dayEnd = n - 1;
      const [y, m, dd] = d.date.split('-').map(Number);
      const a = ws.getCell(`A${dayStart}`);
      a.value = new Date(Date.UTC(y, m - 1, dd));
      a.numFmt = 'mm-dd-yy';
      ws.getCell(`B${dayStart}`).value = DAYS[new Date(Date.UTC(y, m - 1, dd)).getUTCDay()];
      if (dayEnd > dayStart) { ws.mergeCells(`A${dayStart}:A${dayEnd}`); ws.mergeCells(`B${dayStart}:B${dayEnd}`); }
    }

    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent('ساعات العمل.xlsx'),
    });
    await wb.xlsx.write(res);
    res.end();
  });
}

module.exports = { init, routes };
