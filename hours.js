const audit = require('./audit');
// صفحة ساعات العمل — بنفس أعمدة شيت Excel اللي بينعبّى يدوي، بس الساعات بتنحسب لحالها.
// بيستعملها حساب من نوع «ساعات العمل» (role = hours) والمدير بس. المشرفين ما بيوصلوها.
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const ExcelJS = require('exceljs');
const perms = require('./perms');

const BREAKS = { lunch: 30, prayer: 20, evening: 10 }; // بالدقايق، نفس اللي بالواجهة
const DAYS = ['الاحد', 'الاثنين', 'الثلاثاء', 'الاربعاء', 'الخميس', 'الجمعة', 'السبت'];
// الدوام الرسمي (لحساب الساعات الإضافية). المفتاح = رقم اليوم (0 الأحد … 6 السبت)، null = عطلة.
// كل اسم بياخد هاد إلا إذا المدير غيّر دوامه من «تعديل الأسماء».
const DEFAULT_SCHEDULE = { 0: ['08:00', '17:00'], 1: ['08:00', '17:00'], 2: ['08:00', '17:00'], 3: ['08:00', '17:00'], 4: ['08:00', '17:00'],
  5: null, 6: ['08:30', '14:00'] };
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

  // قائمة الأسماء: الاسم بالفورم بينختار منها بس (عشان ما ينكتب اسم غلط أو اسم جديد بالغلط).
  // المدير بيضيف ويخفي من زر «تعديل الأسماء». أول مرة بتتعبّى من الأسماء الأساسية.
  await pool.query(`CREATE TABLE IF NOT EXISTS hours_workers (
    id         INT AUTO_INCREMENT PRIMARY KEY,
    name       VARCHAR(60)  NOT NULL UNIQUE,
    active     TINYINT(1)   NOT NULL DEFAULT 1,
    created_at TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  {
    const [[{ c }]] = await pool.query(`SELECT COUNT(*) c FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='hours_workers' AND COLUMN_NAME='schedule'`);
    if (c === 0) await pool.query('ALTER TABLE hours_workers ADD COLUMN schedule VARCHAR(400) NULL'); // فاضي = الدوام الافتراضي
  }
  const [[{ w }]] = await pool.query('SELECT COUNT(*) w FROM hours_workers');
  if (w === 0) {
    for (const nm of SEED_NAMES) await pool.query('INSERT IGNORE INTO hours_workers (name) VALUES (?)', [nm]);
    console.log(`✓ انعملت قائمة الأسماء (${SEED_NAMES.length} اسم)`);
  }

  // ترقية: تفاصيل المنتج اللي بتختارها أم محمد (كيس/علبة، الحجم، القطع، اليد…) — أعمدة جديدة فاضية، ما بتغيّر أي سطر
  for (const [col, def] of SPEC_COLS) {
    const [[{ c }]] = await pool.query(`SELECT COUNT(*) c FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='work_hours' AND COLUMN_NAME=?`, [col]);
    if (c === 0) await pool.query(`ALTER TABLE work_hours ADD COLUMN ${col} ${def}`);
  }

  // مجموعة: الأسماء اللي انحفظوا مع بعض بنفس الكمية. team = رقم أول سطر فيهم، والكمية على أول سطر بس
  {
    const [[{ c }]] = await pool.query(`SELECT COUNT(*) c FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='work_hours' AND COLUMN_NAME='team'`);
    if (c === 0) await pool.query('ALTER TABLE work_hours ADD COLUMN team INT NULL');
  }

  // ملاحظة لكل سطر (لكل اسم). قبل كانت الملاحظات لأمر العمل باليوم (work_hours_notes).
  // مرة وحدة بس: الملاحظات القديمة بتنتقل للسطور: «الاسم: الملاحظة» بتروح لسطر هاد الاسم، والباقي لأول سطر بالأمر.
  // جدول work_hours_notes بيضل زي ما هو (نسخة احتياط)، بس ما عاد ينقرا.
  {
    const [[{ c }]] = await pool.query(`SELECT COUNT(*) c FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='work_hours' AND COLUMN_NAME='note'`);
    if (c === 0) await pool.query("ALTER TABLE work_hours ADD COLUMN note VARCHAR(2000) NOT NULL DEFAULT ''");
    await pool.query(`CREATE TABLE IF NOT EXISTS app_migrations (
      name VARCHAR(80) PRIMARY KEY, ran_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    const [m] = await pool.query("INSERT IGNORE INTO app_migrations (name) VALUES ('hours_notes_per_row')");
    if (m.affectedRows) {
      const [nr] = await pool.query("SELECT DATE_FORMAT(work_date,'%Y-%m-%d') d, work_order, notes FROM work_hours_notes");
      let moved = 0;
      for (const x of nr) {
        const [rows] = await pool.query("SELECT id, name, note FROM work_hours WHERE work_date=? AND work_order=? ORDER BY id", [x.d, x.work_order]);
        if (!rows.length) continue;
        const add = new Map(rows.map(r => [r.id, []]));
        for (const line of String(x.notes).split('\n').map(t => t.trim()).filter(Boolean)) {
          const mm = /^([^:]{1,100}):\s*(.+)$/.exec(line);
          const hit = mm && rows.find(r => r.name === mm[1].trim());
          if (hit) add.get(hit.id).push(mm[2]); else add.get(rows[0].id).push(line);
        }
        for (const r of rows) {
          const extra = add.get(r.id); if (!extra.length) continue;
          await pool.query('UPDATE work_hours SET note=? WHERE id=?', [[r.note, ...extra].filter(Boolean).join('\n').slice(0, 2000), r.id]);
          moved++;
        }
      }
      if (nr.length) console.log(`✓ ملاحظات ساعات العمل صارت لكل سطر (${moved} سطر)`);
    }
  }

  // مرة وحدة بس: المجموعات القديمة (قبل الكمية المشتركة) كانت كل اسم سطر لحاله، وفي أسماء انحفظت بدون كمية
  // لأن الكمية كانت مكتوبة مع غيرهم. الحفظة الوحدة معروفة: نفس المستخدم واليوم وأمر العمل، أرقام ورا بعض، وبنفس الثانية تقريباً.
  // الحفظة اللي فيها اسم بدون كمية بتصير مجموعة (team)، والكميات بتنجمع. الحفظة اللي كل أسمائها إلهم كمية بتضل زي ما هي.
  // الكميات نفسها ما بتتغيّر، فبنرجع عنها بـ UPDATE work_hours SET team=NULL.
  {
    const [m] = await pool.query("INSERT IGNORE INTO app_migrations (name) VALUES ('hours_old_groups')");
    if (m.affectedRows) {
      const [rows] = await pool.query(`SELECT id, user_id, DATE_FORMAT(work_date,'%Y-%m-%d') d, work_order, qty, UNIX_TIMESTAMP(created_at) t
        FROM work_hours WHERE imported=0 AND team IS NULL AND user_id IS NOT NULL ORDER BY id`);
      const saves = [];
      for (const r of rows) {
        const cur = saves[saves.length - 1], last = cur && cur[cur.length - 1];
        if (last && r.id === last.id + 1 && r.user_id === last.user_id && r.d === last.d && r.work_order === last.work_order && Math.abs(r.t - last.t) <= 2) cur.push(r);
        else saves.push([r]);
      }
      let n = 0;
      for (const sv of saves) {
        if (sv.length < 2 || !sv.some(r => r.qty == null || Number(r.qty) === 0)) continue;
        await pool.query('UPDATE work_hours SET team=? WHERE id IN (?)', [sv[0].id, sv.map(r => r.id)]);
        n++;
      }
      if (n) console.log(`✓ ${n} حفظة قديمة صارت مجموعات بكمية مشتركة`);
    }
  }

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
      const [x] = await pool.query('INSERT INTO users (username, full_name, password_hash, role) VALUES (?,?,?,?)',
        [HOURS_USER, HOURS_NAME, await bcrypt.hash(HOURS_PASS, 10), 'hours']);
      // إذا عمود الصلاحيات موجود: بيعطيه صلاحيات ساعات العمل والتقرير اليومي (بتتعدّل من صفحة المستخدمين)
      await pool.query("UPDATE users SET perms='hours_edit,hours_view,daily_edit,daily_view' WHERE id=?", [x.insertId]).catch(() => {});
      console.log(`✓ انعمل حساب ساعات العمل: ${HOURS_USER}`);
    }
  }
}

// تفاصيل المنتج: نفس خيارات نموذج العمليات (القوائم من server.js)
const SPEC = ['unit', 'size', 'pieces', 'reinf', 'bottom', 'handle'];
const BAG_ONLY = ['pieces', 'reinf', 'bottom', 'handle'];
const SPEC_COLS = [...SPEC.map(k => [k, "VARCHAR(30) NOT NULL DEFAULT ''"]), ['details', "VARCHAR(255) NOT NULL DEFAULT ''"]];

// «كيس - حجم كبير - قطعتين - مع تقوية - قالب - تركيب ايدين شبر» (نفس اللي بالواجهة)
function buildDetails(x) {
  const bag = x.unit === 'كيس';
  return [x.unit, x.size && 'حجم ' + x.size, bag && x.pieces, bag && x.reinf, bag && x.bottom && (x.bottom === 'قالب' ? 'قالب' : 'تكعيب عادي'),
    bag && x.handle && (x.handle === 'بدون يد' ? 'بدون يد' : 'تركيب ايدين ' + x.handle)].filter(Boolean).join(' - ');
}

const toMin = t => { const m = /^(\d{1,2}):(\d{2})$/.exec(t); return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null; };
const isDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(new Date(d + 'T00:00:00Z'));
const s = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// دوام محفوظ (JSON) → دوام كامل للسبع أيام، وإذا فيه إشي غلط بيرجع الافتراضي
function parseSchedule(txt) {
  try {
    const o = JSON.parse(txt);
    const out = {};
    for (let d = 0; d < 7; d++) {
      const v = o[d];
      out[d] = Array.isArray(v) && toMin(v[0]) !== null && toMin(v[1]) !== null && toMin(v[1]) > toMin(v[0]) ? [v[0], v[1]] : null;
    }
    return out;
  } catch { return null; }
}
// دقايق الشغل برّا الدوام = إضافي. السطر بدون وقت (من الشيت القديم) = ما بنعرف
function overtimeOf(r, sched) {
  const a = r.start ? toMin(r.start) : null, z = r.end ? toMin(r.end) : null;
  if (a === null || z === null) return null;
  const win = sched[new Date(r.date + 'T00:00:00Z').getUTCDay()];
  let out = z - a;
  if (win) { const ws = toMin(win[0]), we = toMin(win[1]); out -= Math.max(0, Math.min(z, we) - Math.max(a, ws)); }
  return Math.min(out, r.minutes);
}

const MAX_PEOPLE = 10;
// الأسماء: من قائمة الأسماء بس. أكثر من شخص بينحفظوا «نور+صفا» (نفس شكل الشيت، والتحليل بيقسمها)
function pickNames(b, workers) {
  const list = (Array.isArray(b.names) ? b.names : String(b.name ?? '').split('+')).map(x => s(x, 60));
  if (!list.length || list.some(x => !x)) return { error: 'اختاري اسم لكل فرد' };
  if (list.length > MAX_PEOPLE) return { error: `أكثر إشي ${MAX_PEOPLE} أفراد بالسطر` };
  if (new Set(list).size !== list.length) return { error: 'نفس الاسم مختار مرتين' };
  const bad = list.find(x => !workers.includes(x));
  if (bad) return { error: `«${bad}» مش بقائمة الأسماء. أضيفيه من «+ اسم جديد…»` };
  return { name: list.join('+') };
}

function clean(b, LISTS, workers) {
  const { name, error } = pickNames(b, workers);
  if (error) return error;
  const r = {
    work_date: s(b.date, 10), work_order: s(b.work_order, 30), customer: s(b.customer, 150), product: s(b.product, 200),
    name, start_time: s(b.start, 5), end_time: s(b.end, 5),
    lunch: b.lunch ? 1 : 0, prayer: b.prayer ? 1 : 0, evening: b.evening ? 1 : 0,
    qty: b.qty === '' || b.qty == null ? null : Number(b.qty), details: s(b.details, 255),
    note: String(b.note ?? '').replace(/[ \t]+/g, ' ').trim().slice(0, 500),
  };
  for (const k of SPEC) r[k] = LISTS[k].includes(b[k]) ? b[k] : '';
  if (r.unit !== 'كيس') for (const k of BAG_ONLY) r[k] = '';
  r.details = buildDetails(r); // ما بتنكتب باليد: دايماً من الاختيارات
  if (!isDate(r.work_date)) return 'التاريخ مش صحيح';
  if (!r.work_order) return 'اكتب رقم أمر العمل';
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
  TIME_FORMAT(start_time,'%H:%i') start, TIME_FORMAT(end_time,'%H:%i') end, lunch, prayer, evening, minutes, qty, imported,
  unit, size, pieces, reinf, bottom, handle, details, note, team
  FROM work_hours`;
const shape = r => ({ ...r, lunch: !!r.lunch, prayer: !!r.prayer, evening: !!r.evening, imported: !!r.imported,
  qty: r.qty == null ? null : Number(r.qty) });

function routes(app, { pool, auth, wrap, fail, LISTS, penalties }) {
  // الصلاحيات من صفحة المستخدمين: «تسجيل» بيسجّل ويحذف، «عرض» بيشوف الشيت وبينزّله بس. المدير عنده الكل.
  const canEdit = u => perms.has(u, 'hours_edit');
  const canView = u => perms.has(u, 'hours_edit', 'hours_view');
  const deny = res => fail(res, 403, 'ما عندك صلاحية على صفحة ساعات العمل');
  const READ_ONLY = new Set(['/all', '/suggest', '/export.xlsx']);
  const allowed = (req, res, next) => {
    if (canEdit(req.user)) return next();
    if (canView(req.user) && req.method === 'GET' && READ_ONLY.has(req.path.replace(/^\/api\/hours/, ''))) return next();
    if (req.user.role === 'admin') return next();
    deny(res);
  };
  const g = (m, url, fn) => app[m]('/api/hours' + url, auth, allowed, wrap(fn));

  // كل السجلات، لتبويب «عرض» (نفس شكل الشيت)
  g('get', '/all', async (req, res) => {
    const [rows] = await pool.query(ROW_SQL + ' ORDER BY work_date DESC, id');
    const scheds = await schedules();
    // ot = دقايق إضافي (برّا الدوام). مجموعة «نور+صفا»: حسب دوام أول اسم
    res.json({ rows: rows.map(shape).map(r => ({ ...r, ot: overtimeOf(r, scheds.get(r.name.split('+')[0].trim()) || DEFAULT_SCHEDULE) })) });
  });

  g('get', '/day', async (req, res) => {
    const d = String(req.query.date || '');
    if (!isDate(d)) return fail(res, 400, 'التاريخ مش صحيح');
    const [rows] = await pool.query(ROW_SQL + ' WHERE work_date=? ORDER BY id', [d]);
    res.json({ rows: rows.map(shape) });
  });

  // اقتراحات: الأسماء، وأوامر العمل مع اسم الزبون ووصف المنتج (آخر قيمة لكل أمر)
  g('get', '/suggest', async (req, res) => {
    const [os] = await pool.query(`SELECT w.work_order, w.customer, w.product, w.details, ${SPEC.map(k => 'w.' + k).join(', ')} FROM work_hours w
      JOIN (SELECT work_order, MAX(id) id FROM work_hours GROUP BY work_order) l ON l.id=w.id`);
    const names = await activeWorkers();
    const orders = Object.fromEntries(os.map(o => [o.work_order, { customer: o.customer, product: o.product, details: o.details,
      spec: Object.fromEntries(SPEC.map(k => [k, o[k]])) }]));
    const lists = Object.fromEntries(SPEC.map(k => [k, LISTS[k]]));
    res.json({ names, max_people: MAX_PEOPLE, orders, lists, role: req.user.role, viewOnly: !canEdit(req.user), admin: req.user.role === 'admin',
      daily: perms.has(req.user, 'daily_view', 'daily_edit', 'daily_approve'), hr: perms.has(req.user, 'hr'), board: perms.has(req.user, 'hr', 'board_view') });
  });

  const schedules = async () => new Map((await pool.query('SELECT name, schedule FROM hours_workers WHERE schedule IS NOT NULL'))[0]
    .map(x => [x.name, parseSchedule(x.schedule)]).filter(x => x[1]));
  const activeWorkers = async () => (await pool.query('SELECT name FROM hours_workers WHERE active=1'))[0]
    .map(x => x.name).sort((a, b) => a.localeCompare(b, 'ar'));
  const adminOnly = (req, res, next) => (req.user.role === 'admin' ? next() : fail(res, 403, 'هاي للمدير بس'));
  // «تعديل الأسماء»: المدير، واللي عندها «ساعات العمل: تسجيل» (إضافة، إخفاء، والدوام)
  const adminOrEditor = (req, res, next) => (req.user.role === 'admin' || canEdit(req.user) ? next() : fail(res, 403, 'ما عندك صلاحية على قائمة الأسماء'));
  app.get('/api/hours/workers', auth, adminOrEditor, wrap(async (req, res) => {
    const [rows] = await pool.query(`SELECT w.id, w.name, w.active, w.schedule,
      (SELECT COUNT(*) FROM work_hours h WHERE h.name=w.name OR h.name LIKE CONCAT(w.name,'+%') OR h.name LIKE CONCAT('%+',w.name)
        OR h.name LIKE CONCAT('%+',w.name,'+%')) used
      FROM hours_workers w`);
    res.json({ default_schedule: DEFAULT_SCHEDULE, rows: rows.map(r => ({ ...r, active: !!r.active, used: +r.used,
      custom: !!(r.schedule && parseSchedule(r.schedule)), schedule: (r.schedule && parseSchedule(r.schedule)) || DEFAULT_SCHEDULE })).sort((a, b) => b.active - a.active || a.name.localeCompare(b.name, 'ar')) });
  }));
  app.post('/api/hours/workers', auth, adminOrEditor, wrap(async (req, res) => {
    const name = s(req.body?.name, 60);
    if (!name) return fail(res, 400, 'اكتب الاسم');
    if (name.includes('+')) return fail(res, 400, 'اسم وحدة بس، بدون +');
    const [[old]] = await pool.query('SELECT id, active FROM hours_workers WHERE name=?', [name]);
    if (old?.active) return fail(res, 409, 'الاسم موجود بالقائمة');
    if (old) await pool.query('UPDATE hours_workers SET active=1 WHERE id=?', [old.id]);
    else await pool.query('INSERT INTO hours_workers (name) VALUES (?)', [name]);
    await audit.log(req, 'workers', 'add', old?.id ?? name, null, { name }, `قائمة الأسماء · ${name}`);
    res.status(201).json({ ok: true });
  }));
  app.put('/api/hours/workers/:id', auth, adminOrEditor, wrap(async (req, res) => {
    const [[old]] = await pool.query('SELECT id, name, active, schedule FROM hours_workers WHERE id=?', [+req.params.id]);
    if (!old) return fail(res, 404, 'الاسم مش موجود');
    // الدوام: سبع أيام [من، لحد] أو null للعطلة. reset = يرجع للافتراضي
    if (req.body?.schedule !== undefined || req.body?.reset) {
      let txt = null;
      if (!req.body.reset) {
        const sc = parseSchedule(JSON.stringify(req.body.schedule || {}));
        if (!sc) return fail(res, 400, 'الدوام مش صحيح');
        for (let d = 0; d < 7; d++) { const v = req.body.schedule[d]; if (v && !sc[d]) return fail(res, 400, 'وقت النهاية لازم يكون بعد البداية'); }
        txt = JSON.stringify(sc) === JSON.stringify(DEFAULT_SCHEDULE) ? null : JSON.stringify(sc);
      }
      await pool.query('UPDATE hours_workers SET schedule=? WHERE id=?', [txt, old.id]);
      await audit.log(req, 'workers', 'edit', old.id, { schedule: old.schedule || 'الافتراضي' }, { schedule: txt || 'الافتراضي' }, `الدوام · ${old.name}`);
      return res.json({ ok: true });
    }
    const active = req.body?.active ? 1 : 0;
    await pool.query('UPDATE hours_workers SET active=? WHERE id=?', [active, old.id]);
    await audit.log(req, 'workers', 'edit', old.id, { active: !!old.active }, { active: !!active }, `قائمة الأسماء · ${old.name}`);
    res.json({ ok: true });
  }));

  // سطر وحد (اسم أو مجموعة «نور+صفا»)، أو people: [{name, start, end, lunch, prayer, evening, qty, note}]
  // = كل اسم سطر لحالها بوقتها وملاحظتها (نفس التاريخ وأمر العمل والمنتج)، والكمية وحدة للمجموعة كلها
  // (بتنحفظ على أول سطر، والسطور مربوطة بـ team). كله بينحفظ أو ولا اشي.
  g('post', '', async (req, res) => {
    const b = req.body || {}, workers = await activeWorkers();
    const list = Array.isArray(b.people) && b.people.length ? b.people : [b];
    if (list.length > MAX_PEOPLE) return fail(res, 400, `أكثر إشي ${MAX_PEOPLE} أفراد`);
    if (list.length > 1 && new Set(list.map(p => s(p.name, 60))).size !== list.length) return fail(res, 400, 'نفس الاسم مختار مرتين');
    const recs = [];
    for (const [i, p] of list.entries()) {
      const r = clean(list === b.people ? { ...b, ...p, names: [p.name], qty: i === 0 ? b.qty : null } : b, LISTS, workers);
      if (typeof r === 'string') return fail(res, 400, list.length > 1 && p.name ? `${s(p.name, 60)}: ${r}` : r);
      recs.push(r);
    }
    const conn = await pool.getConnection(), ids = [];
    try {
      await conn.beginTransaction();
      for (const r of recs) ids.push((await conn.query('INSERT INTO work_hours SET ?', { ...r, user_id: req.user.id }))[0].insertId);
      if (ids.length > 1) await conn.query('UPDATE work_hours SET team=? WHERE id IN (?)', [ids[0], ids]);
      await conn.commit();
    } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
    const [rows] = await pool.query(ROW_SQL + ' WHERE id IN (?) ORDER BY id', [ids]);
    for (const row of rows) await audit.log(req, 'hours', 'add', row.id, null, row, `${row.date} · رقم أمر العمل ${row.work_order} · ${row.name}`);
    res.status(201).json({ row: shape(rows[0]), rows: rows.map(shape) });
  });

  // ملاحظة السطر (من الجدول أو من قائمة اليوم)
  g('put', '/:id(\\d+)/note', async (req, res) => {
    const [[old]] = await pool.query(ROW_SQL + ' WHERE id=?', [+req.params.id]);
    if (!old) return fail(res, 404, 'السطر مش موجود');
    const t = String(req.body?.note ?? '').trim().slice(0, 2000);
    if (t === old.note) return res.json({ ok: true });
    await pool.query('UPDATE work_hours SET note=? WHERE id=?', [t, old.id]);
    await audit.log(req, 'notes', old.note ? (t ? 'edit' : 'delete') : 'add', old.id, old.note ? { notes: old.note } : null, t ? { notes: t } : null,
      `${old.date} · رقم أمر العمل ${old.work_order} · ${old.name}`);
    res.json({ ok: true });
  });

  g('delete', '/:id', async (req, res) => {
    const [[old]] = await pool.query(ROW_SQL + ' WHERE id=?', [+req.params.id]);
    const [x] = await pool.query('DELETE FROM work_hours WHERE id=?', [+req.params.id]);
    if (old) await audit.log(req, 'hours', 'delete', old.id, old, null, `${old.date} · رقم أمر العمل ${old.work_order} · ${old.name}`);
    if (!x.affectedRows) return fail(res, 404, 'السطر مش موجود');
    res.json({ ok: true });
  });

  // تفاصيل المنتج لأوامر قديمة: من الشيت (اضغط على خانة «تفاصيل المنتج»). لنفس اليوم بس، أو لكل أيام نفس رقم أمر العمل ونفس وصف المنتج.
  g('put', '/spec', async (req, res) => {
    const b = req.body || {}, wo = s(b.work_order, 30), d = s(b.date, 10);
    if (!wo || !isDate(d)) return fail(res, 400, 'طلب مش مفهوم');
    const sp = {};
    for (const k of SPEC) sp[k] = LISTS[k].includes(b[k]) ? b[k] : '';
    if (sp.unit !== 'كيس') for (const k of BAG_ONLY) sp[k] = '';
    if (!sp.unit) return fail(res, 400, 'اختاري كيس أو علبة');
    sp.details = buildDetails(sp);
    const [[g0]] = await pool.query('SELECT product FROM work_hours WHERE work_order=? AND work_date=? ORDER BY id DESC LIMIT 1', [wo, d]);
    if (!g0) return fail(res, 404, 'ما في سطور لهاد الأمر بهاد اليوم');
    const where = b.all_days ? 'work_order=? AND product=?' : 'work_order=? AND work_date=?';
    const args = b.all_days ? [wo, g0.product] : [wo, d];
    const [old] = await pool.query(`SELECT DISTINCT details FROM work_hours WHERE ${where}`, args);
    const [x] = await pool.query(`UPDATE work_hours SET ? WHERE ${where}`, [sp, ...args]);
    await audit.log(req, 'hours', 'edit', wo, { details: old.map(o => o.details || '—').join(' / ') }, { details: sp.details, rows: x.affectedRows },
      `رقم أمر العمل ${wo} · ${b.all_days ? 'كل الأيام' : d} · تفاصيل المنتج`);
    res.json({ ok: true, rows: x.affectedRows, details: sp.details });
  });

  g('put', '/notes', async (req, res) => {
    const d = s(req.body.date, 10), wo = s(req.body.work_order, 30);
    if (!isDate(d) || !wo) return fail(res, 400, 'طلب مش مفهوم');
    const t = String(req.body.notes ?? '').trim().slice(0, 2000);
    const [[old]] = await pool.query('SELECT notes FROM work_hours_notes WHERE work_date=? AND work_order=?', [d, wo]);
    if ((old?.notes || '') !== t) await audit.log(req, 'notes', old ? (t ? 'edit' : 'delete') : 'add', d + '|' + wo, old ? { notes: old.notes } : null, t ? { notes: t } : null, `${d} · رقم أمر العمل ${wo}`);
    if (t) await pool.query('INSERT INTO work_hours_notes VALUES (?,?,?) ON DUPLICATE KEY UPDATE notes=VALUES(notes)', [d, wo, t]);
    else await pool.query('DELETE FROM work_hours_notes WHERE work_date=? AND work_order=?', [d, wo]);
    res.json({ ok: true });
  });

  // ── الأداء (للمدير بس) ──
  // كل سطر: معدل الفرد = الكمية ÷ عدد الأسماء (الـ + بتفصل بين الأشخاص) ÷ الساعات،
  // ومقارنته بمعدل الفرد لنفس أمر العمل (كل الأيام). وتقرير أسبوعي لكل اسم.
  // المدير: كل اشي. حساب «ساعات العمل: تسجيل» (أم محمد): ألوان الشيت ومعدلات المنتج بس، بدون تبويب الأداء
  app.get('/api/hours/kpi', auth, (req, res, next) => (req.user.role === 'admin' || canView(req.user) ? next() : fail(res, 403, 'هاي للمدير بس')), wrap(async (req, res) => {
    const [rows] = await pool.query(ROW_SQL + ' ORDER BY work_date, id');
    // فترة يختارها المدير (من / لحد). المعدل بيضل محسوب من كل أيام أمر العمل
    const from = isDate(String(req.query.from || '')) ? req.query.from : null, to = isDate(String(req.query.to || '')) ? req.query.to : null;
    const a = analyze(rows.map(shape), { from, to, penalties: await penalties() });
    if (req.user.role !== 'admin') { delete a.people; delete a.weeks; delete a.range; }
    res.json(a);
  }));

  // مطابقة: عمليات حمزة (صفحة العمليات) مقابل إنتاجية أم محمد (ساعات العمل)، لكل يوم + أمر عمل. للمدير بس.
  app.get('/api/hours/reconcile', auth, (req, res, next) => (req.user.role === 'admin' ? next() : fail(res, 403, 'هاي للمدير بس')), wrap(async (req, res) => {
    // الافتراضي: من أول يوم سجّل فيه حمزة عمليات (قبلها كل الأيام رح تطلع «ناقص عند حمزة»)
    const [[first]] = await pool.query("SELECT DATE_FORMAT(MIN(COALESCE(op_date, created_at)),'%Y-%m-%d') d FROM operations");
    const from = isDate(String(req.query.from || '')) ? req.query.from : first.d || '0000-01-01', to = isDate(String(req.query.to || '')) ? req.query.to : '9999-12-31';
    // كل الأيام بتنجاب، وبنعرض أوامر العمل اللي إلها أي يوم بالفترة (عند أي حدا منهم)
    const [hrs] = await pool.query(ROW_SQL + ' ORDER BY work_date, id');
    const [ops] = await pool.query(`SELECT o.id, DATE_FORMAT(COALESCE(o.op_date, o.created_at),'%Y-%m-%d') date, o.work_order, o.dept, o.name, o.product,
        o.workers, o.team_output, o.rate, u.full_name by_name,
        (SELECT p.qty FROM production_log p WHERE p.op_id=o.id ORDER BY p.id DESC LIMIT 1) qty,
        (SELECT p.hours FROM production_log p WHERE p.op_id=o.id ORDER BY p.id DESC LIMIT 1) hours
      FROM operations o JOIN users u ON u.id=o.user_id ORDER BY o.id`);
    const inRange = r => [...(r.hours?.dates || []), ...(r.ops?.dates || [])].some(d => d >= from && d <= to);
    res.json({ tol: TOL, from, rows: reconcile(hrs.map(shape), ops).filter(inRange) });
  }));

  // تنزيل الشيت بنفس شكل ملف Excel الأصلي بالضبط
  g('get', '/export.xlsx', async (req, res) => {
    const [all] = await pool.query(ROW_SQL + ' ORDER BY work_date, id');

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Sheet1', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }] });
    const widths = { A: 15.86, B: 9, C: 17.29, D: 14.86, E: 13.43, F: 13.29, G: 14.86, H: 8.43, I: 11.86, J: 13, K: 15.71, L: 44.43, M: 17.86, N: 40 };
    for (const [k, w] of Object.entries(widths)) ws.getColumn(k).width = w;
    const head = ['التاريخ', 'اليوم', 'الاسم', 'عدد ساعات العمل', 'الكمية المنتجة', null, 'معدل الانتاج / عامل',
      'عدد العمال', 'مجموع الانتاج ', 'رقم أمر العمل', 'اسم الزبون', 'وصف المنتج', 'الملاحظات', 'تفاصيل المنتج'];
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
          row.getCell('M').value = r.note || null; // الملاحظات: لكل سطر
          for (const k of 'ABCDEFGHIJKLMN') style(row.getCell(k), { D: 'h:mm', E: '0.00', F: '0.000' }[k]);
          row.height = 18;
          n++;
        }
        const gEnd = n - 1, top = ws.getRow(gStart);
        top.getCell('H').value = { formula: `COUNTA(C${gStart}:C${gEnd})` };
        top.getCell('I').value = { formula: `SUM(E${gStart}:E${gEnd})` };
        top.getCell('J').value = /^\d+$/.test(gr.wo) ? +gr.wo : gr.wo;
        top.getCell('K').value = last.customer || null;
        top.getCell('L').value = last.product || null;
        top.getCell('N').value = last.details || null;
        top.getCell('H').numFmt = '0';
        if (gEnd > gStart) for (const k of 'HIJKLN') ws.mergeCells(`${k}${gStart}:${k}${gEnd}`);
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

// ── تحليل الأداء ──
// «نور+عطية» = شخصين. اسم بدون + = شخص واحد حتى لو فيه أكثر من كلمة.
const splitNames = name => String(name).split('+').map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
// توحيد الكتابة عشان «فاطمة/فاطمه» و«اسماء/اسما» يحسبوا نفس الشخص
const personKey = n => n.replace(/\u0640/g, '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
  .replace(/ء$/, '').replace(/ء(?= )/g, '').replace(/\s+/g, ' ').trim();
const BAND = 0.05; // ±5% = عند المعدل
const band = d => (d > BAND ? 'above' : d < -BAND ? 'below' : 'at');
const r2 = n => Math.round(n * 100) / 100;
const r4 = n => Math.round(n * 10000) / 10000;
// بداية الأسبوع: السبت
function weekOf(date) {
  const t = new Date(date + 'T00:00:00Z');
  t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 1) % 7));
  return t.toISOString().slice(0, 10);
}

// المجموعة إلها كمية وحدة: بتتوزّع على أفرادها حسب ساعات كل وحدة (فكلهم بنفس المعدل)
function spreadTeams(rows) {
  const t = new Map();
  for (const r of rows) if (r.team) { const x = t.get(r.team) || { qty: 0, min: 0 }; x.qty += r.qty || 0; x.min += r.minutes || 0; t.set(r.team, x); }
  return rows.map(r => { const x = r.team && t.get(r.team); return x && x.min ? { ...r, qty: x.qty * (r.minutes || 0) / x.min } : r; });
}

// penalties: وقت رفضه HR [{ key, date, kind: late/early/absent, minutes }]. بينضاف على ساعات صاحبته بس (من 9 لـ 10
// وتأخير ساعة مرفوض = الكمية ÷ ساعتين)، وما بيغيّر معدل اليوم اللي بتتقارن فيه زميلاتها.
function analyze(rows, { from = null, to = null, penalties = [] } = {}) {
  rows = spreadTeams(rows);
  // المعدل اللي بنقارن فيه كل اسم: معدل الفرد لكل اللي اشتغلوا على نفس أمر العمل بنفس اليوم
  // (مجموع الكمية ÷ مجموع ساعات الأشخاص). «+» بالاسم = أكثر من شخص.
  const usable = rows.filter(r => r.qty > 0 && r.minutes > 0);
  const personHours = r => (r.minutes / 60) * (splitNames(r.name).length || 1);
  const sum = list => list.reduce((t, r) => ({ qty: t.qty + r.qty, hours: t.hours + personHours(r) }), { qty: 0, hours: 0 });
  const day = new Map();
  for (const r of usable) { const k = r.date + '|' + r.work_order; if (!day.has(k)) day.set(k, []); day.get(k).push(r); }
  // نفس المنتج: تفاصيل المنتج (نوع المنتج)، وإذا فاضية وصف المنتج، وإذا فاضي رقم أمر العمل.
  // المفتاح لكل مجموعة (يوم + أمر عمل) عشان كل صفوف المجموعة تنحسب مع بعض.
  const norm = x => String(x || '').toLowerCase().replace(/[،,]/g, ' ').replace(/\s+/g, ' ').trim();
  // الأيام القديمة اللي ما إلها تفاصيل بتاخذ آخر تفاصيل انكتبت لنفس رقم أمر العمل ونفس وصف المنتج.
  const gKey = new Map(), latest = new Map(), info = new Map();
  for (const [k, list] of day) {
    const det = list.map(r => norm(r.details)).find(Boolean), prod = list.map(r => norm(r.product)).find(Boolean);
    const same = list[0].work_order + '|' + (prod || ''), date = list[0].date;
    info.set(k, { det, prod, same });
    if (det && (!latest.has(same) || latest.get(same).date <= date)) latest.set(same, { det, date });
  }
  for (const [k, { det, prod, same }] of info) {
    const d = det || latest.get(same)?.det;
    gKey.set(k, d ? (det ? 'd:' : 'i:') + d : prod ? 'p:' + prod : 'wo:' + day.get(k)[0].work_order);
  }
  // «i:» نفس «d:» بالمقارنة
  for (const [k, v] of gKey) if (v.startsWith('i:')) { gKey.set(k, 'd:' + v.slice(2)); info.get(k).inherited = true; }
  const prodKey = r => gKey.get(r.date + '|' + r.work_order);
  const groups = {};
  for (const [k, list] of day) {
    const t = sum(list), avg = t.qty / t.hours, pk = gKey.get(k), date = list[0].date;
    const before = usable.filter(r => prodKey(r) === pk && r.date < date), p = sum(before);
    const prev = p.hours ? p.qty / p.hours : null;
    groups[k] = { basis: info.get(k).inherited ? 'di' : pk.slice(0, pk.indexOf(':')), day_avg: r2(avg), prev_avg: prev == null ? null : r2(prev), prev_days: new Set(before.map(r => r.date)).size,
      change: prev ? r4(avg / prev - 1) : null };
  }
  const avgOf = r => groups[r.date + '|' + r.work_order]?.day_avg || null;

  // بالشيت: التأخير على أول سطر إلها باليوم، والخروج البدري على آخر سطر (سطر «نور+صفا» بيضل زي ما هو)
  const rowDenied = new Map();
  for (const p of penalties) {
    if (p.kind === 'absent') continue;
    const mine = rows.filter(r => r.date === p.date && r.start && r.end && splitNames(r.name).some(n => personKey(n) === p.key));
    if (!mine.length) continue;
    const r = mine.reduce((a, b) => ((p.kind === 'late' ? toMin(b.start) < toMin(a.start) : toMin(b.end) > toMin(a.end)) ? b : a));
    if (splitNames(r.name).length === 1) rowDenied.set(r.id, (rowDenied.get(r.id) || 0) + p.minutes);
  }

  const out = {}, people = new Map(), spell = new Map();
  for (const r of usable) {
    const names = splitNames(r.name), n = names.length || 1, hours = r.minutes / 60;
    const denied = rowDenied.get(r.id) || 0, per = r.qty / n / (hours + denied / 60), avg = avgOf(r), diff = avg ? per / avg - 1 : 0;
    out[r.id] = { people: names, count: n, per_person: r2(per), avg: r2(avg), diff: r4(diff), band: band(diff), denied_min: denied };
    const week = weekOf(r.date);
    for (const nm of names) {
      const key = personKey(nm);
      const sp = spell.get(key) || new Map(); sp.set(nm, (sp.get(nm) || 0) + 1); spell.set(key, sp);
      const blank = () => ({ hours: 0, qty: 0, expected: 0, above: 0, at: 0, below: 0, days: new Set(), denied: 0 });
      const p = people.get(key) || { weeks: new Map(), all: blank(), range: blank(), day: new Map() };
      const w = p.weeks.get(week) || blank();
      const inRange = (from || to) && (!from || r.date >= from) && (!to || r.date <= to);
      const dy = p.day.get(r.date) || blank(); p.day.set(r.date, dy);
      for (const t of inRange ? [w, p.all, p.range, dy] : [w, p.all, dy]) {
        t.hours += hours; t.qty += r.qty / n; t.expected += (avg || per) * hours; t[band(diff)]++; t.days.add(r.date);
      }
      p.weeks.set(week, w); people.set(key, p);
    }
  }
  // الوقت المرفوض: ساعات بدون إنتاج. المتوقع فيها = معدلها المتوقع بنفس اليوم، وإذا غايبة معدلها المتوقع بكل أيامها
  const usual = new Map([...people].map(([k, p]) => [k, p.all.expected / p.all.hours]));
  for (const x of penalties) {
    const p = people.get(x.key); if (!p) continue;
    const dy = p.day.get(x.date), h = x.minutes / 60, exp = (dy ? dy.expected / dy.hours : usual.get(x.key)) * h, week = weekOf(x.date);
    if (!p.weeks.has(week)) p.weeks.set(week, { hours: 0, qty: 0, expected: 0, above: 0, at: 0, below: 0, days: new Set(), denied: 0 });
    const inRange = (from || to) && (!from || x.date >= from) && (!to || x.date <= to);
    for (const t of inRange ? [p.weeks.get(week), p.all, p.range] : [p.weeks.get(week), p.all]) { t.hours += h; t.expected += exp; t.denied += x.minutes; }
  }
  const nameOf = key => [...spell.get(key).entries()].sort((a, b) => b[1] - a[1])[0][0];
  const fin = (t, name, key) => {
    const d = t.expected ? t.qty / t.expected - 1 : 0;
    return { key, name, denied_min: t.denied, hours: r2(t.hours), qty: r2(t.qty), rate: r2(t.qty / t.hours), diff: r4(d), band: band(d),
      above: t.above, at: t.at, below: t.below, days: t.days.size };
  };
  const weeks = new Map();
  const overall = [], ranged = [];
  for (const [key, p] of people) {
    const name = nameOf(key);
    overall.push(fin(p.all, name, key));
    if (p.range.hours) ranged.push(fin(p.range, name, key));
    for (const [wk, t] of p.weeks) { if (!weeks.has(wk)) weeks.set(wk, []); weeks.get(wk).push(fin(t, name, key)); }
  }
  const byDiff = (a, b) => b.diff - a.diff;
  return {
    band: BAND,
    rows: out,
    groups,
    people: overall.sort(byDiff),
    range: from || to ? { from, to, people: ranged.sort(byDiff) } : null,
    weeks: [...weeks.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([start, list]) => {
      const e = new Date(start + 'T00:00:00Z'); e.setUTCDate(e.getUTCDate() + 6);
      return { start, end: e.toISOString().slice(0, 10), people: list.sort(byDiff) };
    }),
  };
}

// ── المطابقة ──
// لكل أمر عمل (كل الأيام مع بعض، لأن حمزة أحياناً بيسجّل تاني يوم): حمزة (العمليات) مقابل أم محمد (ساعات العمل).
// الكمية: مجموع «الكمية الكلية» بعمليات حمزة مقابل مجموع الكميات بالشيت.
// العمال: معدل عدد العمال باليوم (مجموع عمال عمليات اليوم) عند حمزة مقابل معدل عدد الأسماء باليوم بالشيت («+» = أكثر من شخص).
// معدل الفرد بالساعة: (إنتاج كل العمال بالساعة ÷ العمال) عند حمزة مقابل (الكمية ÷ ساعات الأشخاص) بالشيت.
const TOL = 0.05;
const woKey = w => String(w || '').replace(/\s+/g, '').replace(/^0+/, '');
function reconcile(hrs, ops) {
  const m = new Map();
  const at = wo => { const k = woKey(wo); if (!m.has(k)) m.set(k, { work_order: String(wo || '').trim(), h: [], o: [] }); return m.get(k); };
  for (const r of hrs) at(r.work_order).h.push(r);
  for (const o of ops) at(o.work_order).o.push({ ...o, workers: +o.workers, team_output: +o.team_output || +o.rate * +o.workers,
    qty: o.qty == null ? null : +o.qty, hours: o.hours == null ? null : +o.hours });
  const pctDiff = (a, b) => (a == null || b == null || !b ? null : r4(a / b - 1));
  const out = [];
  for (const g of m.values()) {
    let H = null, O = null;
    if (g.h.length) {
      const days = new Map(); let ph = 0, qty = null;
      for (const r of g.h) {
        const n = splitNames(r.name), d = days.get(r.date) || new Set();
        n.forEach(x => d.add(personKey(x))); days.set(r.date, d);
        if (r.qty != null) { ph += (r.minutes / 60) * (n.length || 1); qty = (qty || 0) + r.qty; }
      }
      const last = g.h[g.h.length - 1];
      H = { qty, workers: r2([...days.values()].reduce((s, d) => s + d.size, 0) / days.size), rate: qty != null && ph ? r2(qty / ph) : null,
        dates: [...days.keys()].sort(), product: last.product, customer: last.customer,
        rows: g.h.map(r => ({ date: r.date, name: r.name, minutes: r.minutes, qty: r.qty })) };
    }
    if (g.o.length) {
      const withQty = g.o.filter(o => o.qty != null);
      O = { qty: withQty.length ? r2(withQty.reduce((s, o) => s + o.qty, 0)) : null,
        // حمزة بيسجّل عملية لكل عامل، فعدد العمال باليوم = مجموع العمال بعمليات نفس اليوم
        workers: r2(g.o.reduce((s, o) => s + o.workers, 0) / new Set(g.o.map(o => o.date)).size),
        rate: r2(g.o.reduce((s, o) => s + o.team_output, 0) / (g.o.reduce((s, o) => s + o.workers, 0) || 1)),
        dates: [...new Set(g.o.map(o => o.date))].sort(),
        rows: g.o.map(o => ({ id: o.id, date: o.date, dept: o.dept, name: o.name, product: o.product, workers: o.workers, per_hour: o.team_output,
          rate: r2(o.team_output / (o.workers || 1)), qty: o.qty, hours: o.hours, by: o.by_name })) };
    }
    const d = H && O ? { qty: pctDiff(O.qty, H.qty), workers: r2(O.workers - H.workers), rate: pctDiff(O.rate, H.rate) } : null;
    const bad = d && ((d.qty != null && Math.abs(d.qty) > TOL) || Math.abs(d.workers) >= 1 || (d.rate != null && Math.abs(d.rate) > TOL));
    const status = !H ? 'no_hours' : !O ? 'no_ops' : bad ? 'mismatch' : 'ok';
    const last = [...(H?.dates || []), ...(O?.dates || [])].sort().pop();
    out.push({ work_order: g.work_order, last, status, hours: H, ops: O, diff: d });
  }
  return out.sort((a, b) => (a.last < b.last ? 1 : a.last > b.last ? -1 : a.work_order.localeCompare(b.work_order)));
}

module.exports = { init, routes, analyze, reconcile, splitNames, personKey, toMin, isDate, parseSchedule, shape, ROW_SQL, DEFAULT_SCHEDULE };
