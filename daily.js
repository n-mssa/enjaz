const audit = require('./audit');
// التقرير اليومي للعمليات (كشف الانتاج اليومي) — شو انعمل وبقديش وقت وكم تالف، بدون أسماء العمال.
// كل قسم (سراج، تجليد ذكور…) إله تقرير لحاله بكل يوم. المدخل بيعبّي اليوم وبيبعته للاعتماد،
// والمعتمد بيعتمده أو بيرجّعه مع سبب. اليوم المبعوث أو المعتمد ما بيتعدّل.
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const perms = require('./perms');

const DEFAULT_SECTIONS = ['سراج', 'تجليد ذكور', 'تجليد إناث', 'فلكسو'];
// ماكينات قسم سراج (الطباعة). العملية بهاد القسم = الماكينة. وحسابات «ماكينة» كل واحد مربوط بوحدة منها.
const MACHINE_SECTION = 'سراج';
const MACHINES = ['ماكينة سولفان 8000 فيدر A - JNB', 'ماكينة سولفان 8000 فيدر B - JNB', 'سولفان 102*90', 'ماكينة سبوت فيدر 52*72',
  'سبوت 102*75 UV + حراري بارد', 'سبوت يدوي', 'تيبو 30*43', 'ماكينة قص دبابة 78*108 - هاند بلاند', 'سلندر حراري 55*77 - Heidelberg',
  'سلندر حراري 64*90 - Heidelberg', 'ماكينة قص 105*75 BRAUSSE', 'Automatic Die Cutting Machine BHT-1060', 'سلندر قص 56*77 - Heidelberg',
  'سلندر قص 54*72 - Heidelberg', 'ماكينة طباعة وقص الشبر', 'ماكينة تغرية', 'ماكينة تشكيل قوالب الشوكولاته و الحلويات', 'مقطع قص كرتون WOHLENBERG'];
// الأقسام اللي العملية فيها = ماكينة من قائمة
const FLEXO_MACHINES = ['ماكينة طباعة فلكسو', 'ماكينة صناعة الاكياس الورقية وسط', 'ماكينة تصنيع اكياس ورقية صغير مع كعب', 'مقص لرولات الورق',
  'خط انتاج اكياس ورقية جامبو', 'ماكينة اكياس فلات', 'ماكينة تصنيع ايادي'];
// القوائم الأولى بس: أول تشغيل بتنحط بجدول daily_machines، وبعدها المدير بيعدّلها من صفحة «الماكينات»
const SECTION_MACHINES = { [MACHINE_SECTION]: MACHINES, 'فلكسو': FLEXO_MACHINES };
let pool_ = null;
// { القسم: [الماكينات المفعّلة] } — القسم اللي إله ماكينة مفعّلة وحدة عالأقل العملية فيه = ماكينة
async function sectionMachines() {
  const [rows] = await pool_.query(`SELECT s.name section, m.name FROM daily_machines m JOIN daily_sections s ON s.id=m.section_id
    WHERE m.active=1 ORDER BY m.sort_order, m.id`);
  const out = {};
  for (const r of rows) (out[r.section] ||= []).push(r.name);
  return out;
}
const machinesOf = async sectionName => (await sectionMachines())[sectionName] || null;
const ammanDate = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Amman' });
const COLS = ['shift', 'line', 'product', 'job_no', 'operation', 'quantity', 'start_time', 'end_time', 'downtime_min',
  'waste_operational', 'waste_external', 'workers', 'line_lead', 'item_status', 'note'];

const round1 = n => Math.round(n * 10) / 10;
const isTime = s => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
const toMin = t => +t.slice(0, 2) * 60 + +t.slice(3, 5);
const isDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '') && !isNaN(Date.parse(d + 'T00:00:00Z'));
const localDate = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
// من البداية للنهاية بالدقايق. نهاية قبل البداية = الشغل كمّل بعد نص الليل
const spanMinutes = (a, z) => { const d = toMin(z) - toMin(a); return d > 0 ? d : d + 1440; };

class Bad extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const bad = (code, msg) => { throw new Bad(code, msg); };

// الأعمدة المحسوبة بالشيت: ساعات التشغيل، الفعلية، المعدل بالساعة، نسبة التالف
function computeRow(r) {
  const waste = r.waste_operational + r.waste_external;
  const pct = r.quantity + waste > 0 ? round1((waste / (r.quantity + waste)) * 100) : 0;
  if (!r.start_time || !r.end_time) return { ...r, duration_min: null, run_min: null, rate_per_hour: null, waste_total: waste, waste_pct: pct };
  const duration = spanMinutes(r.start_time, r.end_time), run = Math.max(0, duration - r.downtime_min);
  return { ...r, duration_min: duration, run_min: run, rate_per_hour: run > 0 ? round1(r.quantity / (run / 60)) : null, waste_total: waste, waste_pct: pct };
}
function totalsOf(rows) {
  const t = rows.reduce((a, r) => ({
    operations: a.operations + 1, quantity: a.quantity + r.quantity, run_min: a.run_min + (r.run_min ?? 0),
    timed_quantity: a.timed_quantity + (r.run_min ? r.quantity : 0), downtime_min: a.downtime_min + r.downtime_min,
    waste_operational: a.waste_operational + r.waste_operational, waste_external: a.waste_external + r.waste_external,
    // الكمية حسب حالة الصنف: FG جاهز، WP نصف مصنع، وبدون حالة
    qty_fg: a.qty_fg + (r.item_status === 'FG' ? r.quantity : 0), qty_wp: a.qty_wp + (r.item_status === 'WP' ? r.quantity : 0),
    qty_none: a.qty_none + (r.item_status === 'FG' || r.item_status === 'WP' ? 0 : r.quantity),
  }), { qty_fg: 0, qty_wp: 0, qty_none: 0, operations: 0, quantity: 0, timed_quantity: 0, run_min: 0, downtime_min: 0, waste_operational: 0, waste_external: 0 });
  t.waste_total = t.waste_operational + t.waste_external;
  t.waste_pct = t.quantity + t.waste_total > 0 ? round1((t.waste_total / (t.quantity + t.waste_total)) * 100) : 0;
  return t;
}

async function init(pool) {
  // نوع حساب جديد «machine» (مشغّل ماكينة بسراج) + عمود الماكينة. إضافة بس، ما بيتغيّر أي حساب موجود.
  const [[col]] = await pool.query(`SELECT COLUMN_TYPE t FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='role'`);
  if (col && !col.t.includes("'machine'")) {
    await pool.query("ALTER TABLE users MODIFY role ENUM('admin','supervisor','hours','machine') NOT NULL DEFAULT 'supervisor'");
    console.log('✓ انضاف نوع حساب «ماكينة»');
  }
  const [[{ mc }]] = await pool.query(
    "SELECT COUNT(*) mc FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='machine'");
  if (mc === 0) await pool.query("ALTER TABLE users ADD COLUMN machine VARCHAR(150) NOT NULL DEFAULT ''");

  await pool.query(`CREATE TABLE IF NOT EXISTS daily_sections (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(60) NOT NULL UNIQUE,
    sort_order INT NOT NULL DEFAULT 0,
    active TINYINT(1) NOT NULL DEFAULT 1
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS daily_days (
    work_date DATE NOT NULL,
    section_id INT NOT NULL,
    present INT NULL,
    absent INT NULL,
    note VARCHAR(500) NULL,
    status ENUM('open','submitted','approved') NOT NULL DEFAULT 'open',
    return_note VARCHAR(300) NULL,
    submitted_by INT NULL, submitted_at DATETIME NULL,
    approved_by INT NULL, approved_at DATETIME NULL,
    PRIMARY KEY (work_date, section_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS daily_entries (
    id INT AUTO_INCREMENT PRIMARY KEY,
    work_date DATE NOT NULL,
    section_id INT NOT NULL,
    shift VARCHAR(10) NULL,
    line VARCHAR(60) NULL,                      -- اسم الخط / الماكينة
    product VARCHAR(150) NOT NULL,              -- اسم المنتج
    job_no VARCHAR(30) NULL,                    -- رقم أمر العمل
    operation VARCHAR(150) NOT NULL,            -- العملية
    quantity INT NOT NULL,
    start_time CHAR(5) NULL,                    -- HH:MM، فاضي إذا الشيت ما فيه وقت
    end_time CHAR(5) NULL,                      -- قبل البداية = اليوم اللي بعده
    downtime_min INT NOT NULL DEFAULT 0,
    waste_operational INT NOT NULL DEFAULT 0,   -- تالف تشغيلي
    waste_external INT NOT NULL DEFAULT 0,      -- تالف خارجي (مراحل سابقة)
    workers VARCHAR(100) NULL,                  -- عدد العمال (نص: "21" أو "2+4")
    line_lead VARCHAR(60) NULL,                 -- مسؤول الخط
    item_status ENUM('WP','FG') NULL,           -- نصف مصنع / جاهز
    note VARCHAR(300) NULL,
    created_by INT NULL, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_by INT NULL, updated_at DATETIME NULL,
    INDEX (work_date, section_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  // الأقسام الأساسية: بتنضاف إذا مش موجودة (المدير بيقدر يوقفها أو يغيّر اسمها من «الأقسام»)
  const [have] = await pool.query('SELECT name FROM daily_sections');
  for (const [i, n] of DEFAULT_SECTIONS.entries())
    if (!have.some(x => x.name === n)) await pool.query('INSERT INTO daily_sections (name, sort_order) VALUES (?,?)', [n, i + 1]);

  // ماكينات الأقسام. أول مرة لكل قسم بس (ما إله ولا ماكينة بالجدول) بتنحط القائمة اللي بالكود،
  // فالماكينة اللي المدير بيوقفها أو بيغيّر اسمها ما بترجع.
  pool_ = pool;
  await pool.query(`CREATE TABLE IF NOT EXISTS daily_machines (
    id INT AUTO_INCREMENT PRIMARY KEY,
    section_id INT NOT NULL,
    name VARCHAR(150) NOT NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    sort_order INT NOT NULL DEFAULT 0,
    UNIQUE KEY uq_sec_name (section_id, name)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  // «ترحيل»: حساب النموذج بيراجع تسجيلاته وبيرحّل اليوم، وبعدها ما بيقدر يغيّر فيه (المشرف والمدير بيقدروا)
  await pool.query(`CREATE TABLE IF NOT EXISTS daily_posts (
    user_id INT NOT NULL,
    work_date DATE NOT NULL,
    posted_at DATETIME NOT NULL,
    PRIMARY KEY (user_id, work_date)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  for (const [secName, list] of Object.entries(SECTION_MACHINES)) {
    const [[sec]] = await pool.query('SELECT id FROM daily_sections WHERE name=?', [secName]);
    if (!sec) continue;
    const [[{ n }]] = await pool.query('SELECT COUNT(*) n FROM daily_machines WHERE section_id=?', [sec.id]);
    if (n > 0) continue;
    for (const [i, m] of list.entries()) await pool.query('INSERT IGNORE INTO daily_machines (section_id, name, sort_order) VALUES (?,?,?)', [sec.id, m, i + 1]);
    console.log(`✓ انحطّت ${list.length} ماكينة لقسم ${secName}`);
  }

  // أيام الشيتات الورقية من daily-import.json، كلها معتمدة لأنها أيام خلصت.
  // كل يوم وقسم بينقل مرة وحدة بس (محفوظ بـ daily_imports)، فلما ينضاف شيت جديد للملف بينقل هو بس،
  // ويوم فيه عمليات أصلاً ما بينلمس.
  await pool.query(`CREATE TABLE IF NOT EXISTS daily_imports (
    work_date DATE NOT NULL, section VARCHAR(60) NOT NULL, PRIMARY KEY (work_date, section)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  const file = path.join(__dirname, 'daily-import.json');
  if (!fs.existsSync(file)) return;
  const days = JSON.parse(fs.readFileSync(file, 'utf8'));
  let [done] = await pool.query("SELECT DATE_FORMAT(work_date,'%Y-%m-%d') d, section FROM daily_imports");
  // تصحيح: يوم انقل قبل لقسم والملف هلأ بيقول قسم تاني (مثلاً شيتات الإناث اللي انحطت بسراج):
  // بننقل عمليات هداك اليوم من القسم القديم للجديد، إذا الجديد فاضي بهاد اليوم
  const inFile = new Set(days.map(d => d.work_date + '|' + d.section));
  let moved = 0;
  for (const old of done.filter(x => !inFile.has(x.d + '|' + x.section))) {
    const target = days.find(d => d.work_date === old.d && !done.some(x => x.d === d.work_date && x.section === d.section));
    if (!target) continue;
    await pool.query('INSERT IGNORE INTO daily_sections (name, sort_order) VALUES (?, 99)', [target.section]);
    const [[from]] = await pool.query('SELECT id FROM daily_sections WHERE name=?', [old.section]);
    const [[to]] = await pool.query('SELECT id FROM daily_sections WHERE name=?', [target.section]);
    const [[busy]] = from ? await pool.query('SELECT id FROM daily_entries WHERE work_date=? AND section_id=? LIMIT 1', [old.d, to.id]) : [[true]];
    if (busy) continue;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('UPDATE daily_entries SET section_id=? WHERE work_date=? AND section_id=?', [to.id, old.d, from.id]);
      await conn.query('DELETE FROM daily_days WHERE work_date=? AND section_id=?', [old.d, to.id]);
      await conn.query('UPDATE daily_days SET section_id=? WHERE work_date=? AND section_id=?', [to.id, old.d, from.id]);
      await conn.query('DELETE FROM daily_imports WHERE work_date=? AND section=?', [old.d, old.section]);
      await conn.query('INSERT IGNORE INTO daily_imports VALUES (?,?)', [old.d, target.section]);
      await conn.commit();
      moved++;
    } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  }
  if (moved) {
    console.log(`✓ انتقل ${moved} يوم للقسم الصحيح حسب عنوان الشيت`);
    [done] = await pool.query("SELECT DATE_FORMAT(work_date,'%Y-%m-%d') d, section FROM daily_imports");
  }
  const seen = new Set(done.map(x => x.d + '|' + x.section));
  const todo = days.filter(d => !seen.has(d.work_date + '|' + d.section));
  if (!todo.length) return;
  const conn = await pool.getConnection();
  let added = 0, rows = 0;
  try {
    await conn.beginTransaction();
    for (const d of todo) {
      await conn.query('INSERT IGNORE INTO daily_sections (name, sort_order) VALUES (?, 99)', [d.section]);
      const [[sec]] = await conn.query('SELECT id FROM daily_sections WHERE name=?', [d.section]);
      await conn.query('INSERT IGNORE INTO daily_imports VALUES (?,?)', [d.work_date, d.section]);
      const [[has]] = await conn.query('SELECT id FROM daily_entries WHERE work_date=? AND section_id=? LIMIT 1', [d.work_date, sec.id]);
      if (has) continue;
      for (const r of d.rows) {
        await conn.query('INSERT INTO daily_entries SET ?', { work_date: d.work_date, section_id: sec.id, ...Object.fromEntries(COLS.map(k => [k, r[k] ?? null])),
          downtime_min: r.downtime_min || 0, waste_operational: r.waste_operational || 0, waste_external: r.waste_external || 0, quantity: r.quantity || 0 });
        rows++;
      }
      await conn.query(`INSERT INTO daily_days (work_date, section_id, present, absent, note, status, submitted_at, approved_at)
        VALUES (?,?,?,?,?,'approved',NOW(),NOW()) ON DUPLICATE KEY UPDATE status=status`, [d.work_date, sec.id, d.present, d.absent, d.note]);
      added++;
    }
    await conn.commit();
    if (added) console.log(`✓ انقلت ${added} يوم (${rows} عملية) من شيتات التقرير اليومي`);
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

function routes(app, { pool, auth, wrap, fail, adminOnly }) {
  const VIEW = ['daily_view', 'daily_edit', 'daily_approve'];
  const need = (...keys) => (req, res, next) => (perms.has(req.user, ...keys) ? next() : fail(res, 403, 'ما عندك صلاحية على التقرير اليومي'));
  // أي خطأ «Bad» بيرجع للمستخدم برسالته
  const w = fn => wrap(async (req, res, next) => {
    try { await fn(req, res, next); } catch (e) { if (e instanceof Bad) return fail(res, e.code, e.message); throw e; }
  });
  const r = (m, url, keys, fn) => app[m]('/api/daily' + url, auth, keys ? need(...keys) : adminOnly, w(fn));

  const allSections = async () => (await pool.query('SELECT * FROM daily_sections ORDER BY sort_order, id'))[0].map(x => ({ ...x, active: !!x.active }));
  // الأقسام اللي المستخدم بيشتغل عليها. المدير، واللي ما إله أقسام معلّمة، بيشوف الكل
  const userSectionIds = async u => {
    const ids = (await allSections()).map(x => x.id);
    if (u.role === 'admin') return ids;
    const mine = String(u.sections || '').split(',').filter(Boolean).map(Number);
    if (u.role === 'machine') return ids.filter(i => i === mine[0]); // حساب النموذج: قسمه بس، وبدون قسم ولا شي
    return mine.length ? ids.filter(i => mine.includes(i)) : ids;
  };
  const sectionParam = async (req, v) => {
    const id = Number(v);
    const [[sec]] = await pool.query('SELECT id FROM daily_sections WHERE id=?', [id]);
    if (!sec) bad(400, 'اختار القسم');
    if (!(await userSectionIds(req.user)).includes(id)) bad(403, 'ما عندك صلاحية على هاد القسم');
    return id;
  };
  const sectionFilter = async req => (req.query.section ? [await sectionParam(req, req.query.section)] : await userSectionIds(req.user));
  const inList = ids => (ids.length ? ids : [0]);

  // قائمة ماكينات سراج (لنموذج التقرير ولصفحة المستخدمين)
  app.get('/api/daily/machines', auth, w(async (req, res) => res.json(await sectionMachines()))); // { القسم: [الماكينات المفعّلة] }

  // ── صفحة الماكينات (للمدير): إضافة، تغيير اسم، إيقاف/تفعيل، ترتيب.
  // العمليات القديمة بتضل بالاسم اللي انكتب وقتها. تغيير الاسم بيمشي على حسابات النموذج المربوطة بالماكينة.
  const allMachines = async () => (await pool.query(`SELECT m.id, m.section_id, m.name, m.active, m.sort_order,
      (SELECT COUNT(*) FROM users u WHERE u.role='machine' AND u.machine=m.name AND FIND_IN_SET(m.section_id, u.sections)) accounts
    FROM daily_machines m ORDER BY m.section_id, m.sort_order, m.id`))[0].map(x => ({ ...x, active: !!x.active }));
  const machineName = v => {
    const n = String(v ?? '').replace(/\s+/g, ' ').trim();
    if (!n) bad(400, 'اكتب اسم الماكينة');
    if (n.length > 150) bad(400, 'اسم الماكينة طويل كثير');
    if (n === '*') bad(400, 'اسم الماكينة مش صحيح');
    return n;
  };
  const dupM = e => { if (e.code === 'ER_DUP_ENTRY') bad(409, 'في ماكينة بنفس الاسم بهاد القسم'); throw e; };
  const getMachine = async id => { const [[m]] = await pool.query('SELECT * FROM daily_machines WHERE id=?', [+id]); if (!m) bad(404, 'الماكينة مش موجودة'); return m; };
  const secNameOf = async id => (await pool.query('SELECT name FROM daily_sections WHERE id=?', [id]))[0][0]?.name || String(id);
  r('get', '/machine-list', null, async (req, res) => res.json(await allMachines()));
  r('post', '/machine-list', null, async (req, res) => {
    const name = machineName(req.body.name), sec = Number(req.body.section_id);
    const [[s]] = await pool.query('SELECT id FROM daily_sections WHERE id=?', [sec]);
    if (!s) bad(400, 'اختار القسم');
    const [[{ m }]] = await pool.query('SELECT COALESCE(MAX(sort_order),0) m FROM daily_machines WHERE section_id=?', [sec]);
    const [x] = await pool.query('INSERT INTO daily_machines (section_id, name, sort_order) VALUES (?,?,?)', [sec, name, m + 1]).catch(dupM);
    await audit.log(req, 'machine', 'add', x.insertId, null, { name, active: true }, `${await secNameOf(sec)} · ${name}`);
    res.status(201).json(await allMachines());
  });
  r('put', '/machine-list/:id', null, async (req, res) => {
    const old = await getMachine(req.params.id), set = {};
    if (req.body.name !== undefined) set.name = machineName(req.body.name);
    if (req.body.active !== undefined) set.active = req.body.active ? 1 : 0;
    if (req.body.move === 'up' || req.body.move === 'down') {
      const [list] = await pool.query('SELECT id, sort_order FROM daily_machines WHERE section_id=? ORDER BY sort_order, id', [old.section_id]);
      const i = list.findIndex(x => x.id === old.id), j = req.body.move === 'up' ? i - 1 : i + 1;
      if (j >= 0 && j < list.length) {
        [list[i], list[j]] = [list[j], list[i]];
        for (const [k, x] of list.entries()) await pool.query('UPDATE daily_machines SET sort_order=? WHERE id=?', [k + 1, x.id]);
      }
    }
    if (Object.keys(set).length) {
      await pool.query('UPDATE daily_machines SET ? WHERE id=?', [set, old.id]).catch(dupM);
      if (set.name && set.name !== old.name)
        await pool.query("UPDATE users SET machine=? WHERE role='machine' AND machine=? AND FIND_IN_SET(?, sections)", [set.name, old.name, old.section_id]);
      const pick = o => ({ name: o.name, active: !!o.active });
      await audit.log(req, 'machine', 'edit', old.id, pick(old), pick({ ...old, ...set }), `${await secNameOf(old.section_id)} · ${set.name || old.name}`);
    }
    res.json(await allMachines());
  });

  // ── حساب «نموذج قسم بس» (role = machine): بيعبّي نموذج التقرير لقسمه بس، لليوم أو لآخر FORM_BACK أيام، وبيشوف تسجيلاته هو بس.
  // بأقسام الماكينات (سراج، فلكسو) مربوط بماكينة وحدة (العملية = الماكينة). بباقي الأقسام بيكتب العملية.
  const onlyForm = (req, res, next) => (req.user.role === 'machine' ? next() : fail(res, 403, 'هاي لحسابات النموذج بس'));
  const formSection = async u => {
    const id = Number(String(u.sections || '').split(',').filter(Boolean)[0]);
    const [[sec]] = id ? await pool.query('SELECT id, name FROM daily_sections WHERE id=?', [id])
      : await pool.query('SELECT id, name FROM daily_sections WHERE name=?', [MACHINE_SECTION]); // حسابات الماكينات القديمة بدون قسم
    if (!sec) bad(400, 'حسابك مش مربوط بقسم. احكي مع المدير');
    const list = await machinesOf(sec.name);
    return { ...sec, machines: !!list, list: list || [] };
  };
  app.get('/api/daily/machine', auth, onlyForm, w(async (req, res) => {
    const date = ammanDate(), sec = await formSection(req.user);
    const [[d]] = await pool.query('SELECT status FROM daily_days WHERE work_date=? AND section_id=?', [date, sec.id]);
    const any = sec.machines && req.user.machine === '*';
    res.json({ name: req.user.full_name, section: sec.name, machine: sec.machines && !any ? req.user.machine : '', needs_machine: sec.machines && !any,
      machines: any ? sec.list : null, date, status: d?.status || 'open',
      hours: perms.has(req.user, 'hours_edit'), reports: perms.has(req.user, 'daily_view') });
  }));
  // «تسجيلاتي»: اللي كتبه هالحساب بآخر FORM_BACK أيام، بيقدر يعدّله أو يحذفه لحد ما يرحّل اليوم
  // حساب النموذج بيقدر يسجّل لليوم ولآخر FORM_BACK أيام (مثلاً المسؤول كان غايب مبارح وبدّه يضيف عنه)
  const FORM_BACK = 7;
  const formDays = () => { const t = ammanDate(); return [t, new Date(Date.parse(t + 'T00:00:00Z') - FORM_BACK * 864e5).toISOString().slice(0, 10)]; };
  const formDayOk = d => { const [t, from] = formDays(); return isDate(d) && d >= from && d <= t; };
  const postedDays = async uid => (await pool.query(`SELECT DATE_FORMAT(work_date,'%Y-%m-%d') d FROM daily_posts WHERE user_id=? AND work_date>=?`,
    [uid, formDays()[1]]))[0].map(x => x.d);
  const assertNotPosted = async (uid, date) => {
    if ((await postedDays(uid)).includes(date)) bad(409, 'هاد اليوم مرحّل، فما بتقدر تغيّر فيه. احكي مع المشرف');
  };
  app.get('/api/daily/machine/mine', auth, onlyForm, w(async (req, res) => {
    const [today, from] = formDays();
    const rows = await loadRows('o.created_by=? AND o.work_date>=?', [req.user.id, from]);
    res.json({ today, from, yesterday: new Date(Date.parse(today + 'T00:00:00Z') - 864e5).toISOString().slice(0, 10), posted: await postedDays(req.user.id),
      rows: rows.reverse().map(r => ({ id: r.id, work_date: r.work_date, ...Object.fromEntries(MINE_COLS.map(k => [k, r[k]])) })) });
  }));
  const MINE_COLS = ['operation', 'job_no', 'product', 'quantity', 'workers', 'start_time', 'end_time', 'downtime_min', 'waste_operational', 'waste_external', 'shift', 'item_status', 'note'];
  const myEntry = async (req) => {
    const [[row]] = await pool.query(`SELECT id, DATE_FORMAT(work_date,'%Y-%m-%d') work_date, section_id, operation FROM daily_entries WHERE id=? AND created_by=?`,
      [+req.params.id || 0, req.user.id]);
    if (!row || !formDayOk(row.work_date)) bad(404, 'العملية مش موجودة');
    await assertNotPosted(req.user.id, row.work_date);
    return row;
  };
  app.put('/api/daily/machine/mine/:id', auth, onlyForm, w(async (req, res) => {
    const row = await myEntry(req), sec = await formSection(req.user);
    // الماكينة ما بتتغيّر إلا لحساب «كل الماكينات»
    let op = row.operation;
    if (!sec.machines) op = String(req.body?.operation ?? op);
    else if (req.user.machine === '*') { op = String(req.body?.operation || ''); if (!sec.list.includes(op)) bad(400, 'اختار الماكينة'); }
    const e = parseEntry({ ...(req.body || {}), operation: op }), old = (await loadRows('o.id=?', [row.id]))[0];
    await pool.query('UPDATE daily_entries SET ?, updated_by=?, updated_at=NOW() WHERE id=?', [e, req.user.id, row.id]);
    const out = (await loadRows('o.id=?', [row.id]))[0];
    await audit.log(req, 'daily', 'edit', row.id, entrySnap(old), entrySnap(out), entryLabel(out));
    res.json({ ok: true });
  }));
  app.delete('/api/daily/machine/mine/:id', auth, onlyForm, w(async (req, res) => {
    const row = await myEntry(req), old = (await loadRows('o.id=?', [row.id]))[0];
    await audit.log(req, 'daily', 'delete', row.id, entrySnap(old), null, entryLabel(old));
    await pool.query('DELETE FROM daily_entries WHERE id=?', [row.id]);
    res.json({ ok: true });
  }));
  app.post('/api/daily/machine/post', auth, onlyForm, w(async (req, res) => {
    const date = String(req.body?.date || '');
    if (!formDayOk(date)) bad(400, 'التاريخ مش صحيح');
    await pool.query('INSERT IGNORE INTO daily_posts (user_id, work_date, posted_at) VALUES (?,?,NOW())', [req.user.id, date]);
    await audit.log(req, 'daily', 'post', null, null, { work_date: date }, `ترحيل ${date} · ${req.user.full_name}`);
    res.json({ ok: true });
  }));
  app.post('/api/daily/machine', auth, onlyForm, w(async (req, res) => {
    const date = req.body?.date ? (formDayOk(req.body.date) ? req.body.date : bad(400, `التاريخ لازم يكون اليوم أو آخر ${FORM_BACK} أيام`)) : ammanDate(), sec = await formSection(req.user);
    if (sec.machines && !req.user.machine) bad(400, 'حسابك مش مربوط بماكينة. احكي مع المدير');
    await assertNotPosted(req.user.id, date);
    // ماكينة وحدة: دايماً ماكينته. «كل الماكينات»: لازم يختار وحدة من ماكينات القسم
    let op = req.user.machine;
    if (sec.machines && op === '*') { op = String(req.body?.operation || ''); if (!sec.list.includes(op)) bad(400, 'اختار الماكينة'); }
    const e = parseEntry({ ...(req.body || {}), ...(sec.machines ? { operation: op } : {}) });
    await ensureDay(date, sec.id);
    const [x] = await pool.query('INSERT INTO daily_entries SET ?', { work_date: date, section_id: sec.id, created_by: req.user.id, ...e });
    const out = (await loadRows('o.id=?', [x.insertId]))[0];
    await audit.log(req, 'daily', 'add', x.insertId, null, entrySnap(out), entryLabel(out));
    res.status(201).json({ ok: true, date, quantity: out.quantity, job_no: out.job_no, operation: out.operation });
  }));

  r('get', '/sections', VIEW, async (req, res) => {
    const mine = await userSectionIds(req.user);
    res.json((await allSections()).filter(x => mine.includes(x.id) && (x.active || req.query.all === '1')));
  });
  const sectionName = v => {
    const n = String(v ?? '').trim();
    if (!n) bad(400, 'اكتب اسم القسم');
    if (n.length > 60) bad(400, 'اسم القسم طويل كثير');
    return n;
  };
  const dup = e => { if (e.code === 'ER_DUP_ENTRY') bad(409, 'في قسم بنفس الاسم'); throw e; };
  r('post', '/sections', null, async (req, res) => {
    const name = sectionName(req.body.name);
    const [[{ m }]] = await pool.query('SELECT COALESCE(MAX(sort_order),0) m FROM daily_sections');
    await pool.query('INSERT INTO daily_sections (name, sort_order) VALUES (?,?)', [name, m + 1]).catch(dup);
    res.status(201).json(await allSections());
  });
  r('put', '/sections/:id', null, async (req, res) => {
    const id = +req.params.id;
    const [[x]] = await pool.query('SELECT id FROM daily_sections WHERE id=?', [id]);
    if (!x) bad(404, 'القسم مش موجود');
    if (req.body.name !== undefined) await pool.query('UPDATE daily_sections SET name=? WHERE id=?', [sectionName(req.body.name), id]).catch(dup);
    if (req.body.active !== undefined) await pool.query('UPDATE daily_sections SET active=? WHERE id=?', [req.body.active ? 1 : 0, id]);
    res.json(await allSections());
  });

  const text = (v, max, label, required = false) => {
    const s = v == null ? '' : String(v).replace(/\s+/g, ' ').trim();
    if (required && !s) bad(400, 'اكتب ' + label);
    if (s.length > max) bad(400, label + ' طويل كثير');
    return s || null;
  };
  const count = (v, label, max = 10000000) => {
    if (v === '' || v == null) return 0;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > max) bad(400, label + ' لازم يكون رقم صحيح (0 أو أكثر)');
    return n;
  };
  const parseEntry = b => {
    const e = {
      shift: text(b.shift, 10, 'الشفت'), line: text(b.line, 60, 'اسم الخط / الماكينة'), product: text(b.product, 150, 'اسم المنتج', true),
      job_no: text(b.job_no, 30, 'رقم أمر العمل', true), operation: text(b.operation, 150, 'العملية', true), workers: text(b.workers, 100, 'عدد العمال', true),
      line_lead: text(b.line_lead, 60, 'مسؤول الخط'), note: text(b.note, 300, 'الملاحظة'),
    };
    if (b.quantity === '' || b.quantity == null) bad(400, 'اكتب الكمية المنتجة');
    e.quantity = count(b.quantity, 'الكمية المنتجة');
    // الوقت إجباري (الأيام القديمة من الشيتات الورقية بس كانت بدون وقت، وهي معتمدة ومقفولة)
    if (!b.start_time) bad(400, 'اكتب وقت بدء العمل');
    if (!b.end_time) bad(400, 'اكتب وقت انهاء العمل');
    if (!isTime(b.start_time)) bad(400, 'وقت البدء مش صحيح');
    if (!isTime(b.end_time)) bad(400, 'وقت الانتهاء مش صحيح');
    e.start_time = b.start_time;
    e.end_time = b.end_time;
    e.downtime_min = count(b.downtime_min, 'مدة التوقف', 1440);
    if (e.downtime_min >= spanMinutes(e.start_time, e.end_time)) bad(400, 'مدة التوقف أطول من مدة الشغل');
    e.waste_operational = count(b.waste_operational, 'التالف التشغيلي');
    e.waste_external = count(b.waste_external, 'التالف الخارجي');
    const st = b.item_status ? String(b.item_status).toUpperCase() : null;
    if (st && !['WP', 'FG'].includes(st)) bad(400, 'الحالة: WP أو FG');
    e.item_status = st;
    return e;
  };

  const DAY_SQL = `SELECT DATE_FORMAT(d.work_date,'%Y-%m-%d') work_date, d.section_id, d.present, d.absent, d.note, d.status, d.return_note,
    d.submitted_at, d.approved_at, su.full_name submitted_by_name, au.full_name approved_by_name
    FROM daily_days d LEFT JOIN users su ON su.id=d.submitted_by LEFT JOIN users au ON au.id=d.approved_by`;
  const dayRow = async (date, sec) => (await pool.query(DAY_SQL + ' WHERE d.work_date=? AND d.section_id=?', [date, sec]))[0][0]
    ?? { work_date: date, section_id: sec, status: 'open', present: null, absent: null, note: null, return_note: null };
  const ensureDay = (date, sec) => pool.query('INSERT IGNORE INTO daily_days (work_date, section_id) VALUES (?,?)', [date, sec]);
  // ما في قفل: أي يوم بيتعدّل دايماً لمين معه «إدخال» (طلب الإدارة: بدون اعتماد وبدون قفل)
  const assertOpen = async () => {};
  // يوم زيادة سماح: السيرفر ممكن يكون على توقيت غير توقيت عمّان

  const parseDate = d => { if (!isDate(d) || Date.parse(d + 'T00:00:00Z') > Date.parse(localDate() + 'T00:00:00Z') + 864e5) bad(400, 'التاريخ مش صحيح'); return d; };

  const ROW_SQL = `SELECT o.id, DATE_FORMAT(o.work_date,'%Y-%m-%d') work_date, o.section_id, ${COLS.map(k => 'o.' + k).join(', ')},
    s.name section_name, cu.full_name created_by_name, uu.full_name updated_by_name
    FROM daily_entries o JOIN daily_sections s ON s.id=o.section_id
    LEFT JOIN users cu ON cu.id=o.created_by LEFT JOIN users uu ON uu.id=o.updated_by`;
  const loadRows = async (where, params) =>
    (await pool.query(`${ROW_SQL} WHERE ${where} ORDER BY o.work_date, o.start_time IS NULL, o.start_time, o.id`, params))[0].map(computeRow);

  const dayPayload = async (date, sec, u) => {
    const day = await dayRow(date, sec), rows = await loadRows('o.work_date=? AND o.section_id=?', [date, sec]);
    return {
      date, section_id: sec, day, rows, totals: totalsOf(rows),
      can: {
        edit: perms.has(u, 'daily_edit'),
        submit: false, approve: false, reopen: false,
      },
    };
  };

  r('get', '/me', VIEW, async (req, res) => {
    res.json({ user: { id: req.user.id, full_name: req.user.full_name, role: req.user.role, perms: perms.permsOf(req.user) }, today: localDate(),
      hours: perms.has(req.user, 'hours_edit', 'hours_view') });
  });

  r('get', '/day', VIEW, async (req, res) => {
    const date = isDate(req.query.date) ? req.query.date : localDate();
    res.json(await dayPayload(date, await sectionParam(req, req.query.section), req.user));
  });

  // الشهر: كل يوم وقسم فيه شيت، مع حالته ومجاميعه
  r('get', '/calendar', VIEW, async (req, res) => {
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : localDate().slice(0, 7);
    const ids = inList(await sectionFilter(req));
    const [days] = await pool.query(`SELECT DATE_FORMAT(o.work_date,'%Y-%m-%d') work_date, o.section_id, COUNT(*) operations, SUM(o.quantity) quantity,
        SUM(o.waste_operational + o.waste_external) waste_total, COALESCE(MAX(d.status),'open') status
      FROM daily_entries o LEFT JOIN daily_days d ON d.work_date=o.work_date AND d.section_id=o.section_id
      WHERE o.work_date BETWEEN ? AND LAST_DAY(?) AND o.section_id IN (?)
      GROUP BY o.work_date, o.section_id ORDER BY o.work_date`, [month + '-01', month + '-01', ids]);
    res.json({ month, days: days.map(d => ({ ...d, quantity: +d.quantity, waste_total: +d.waste_total })) });
  });

  // أيام بانتظار الاعتماد، وأيام رجعت للتعديل
  // ما في اعتماد ولا إرجاع هلأ، فما في أيام معلّقة
  r('get', '/pending', VIEW, async (req, res) => res.json({ submitted: [], returned: [] }));

  // اقتراحات من اللي انكتب قبل
  r('get', '/suggest', VIEW, async (req, res) => {
    const sec = await sectionParam(req, req.query.section);
    const recent = async (col, limit = 80) => (await pool.query(
      `SELECT ${col} v FROM daily_entries WHERE ${col} IS NOT NULL AND section_id=? GROUP BY ${col} ORDER BY MAX(id) DESC LIMIT ${limit}`, [sec]))[0].map(x => x.v);
    const [products] = await pool.query(`SELECT product, job_no, line FROM daily_entries
      WHERE id IN (SELECT MAX(id) FROM daily_entries WHERE section_id=? GROUP BY product) ORDER BY id DESC LIMIT 80`, [sec]);
    res.json({ shifts: await recent('shift'), lines: await recent('line'), operations: await recent('operation', 150), leads: await recent('line_lead'), products });
  });

  r('put', '/day/:date', ['daily_edit'], async (req, res) => {
    const date = parseDate(req.params.date), sec = await sectionParam(req, req.query.section);
    await assertOpen(date, sec);
    const b = req.body || {};
    const present = b.present === '' || b.present == null ? null : count(b.present, 'عدد الحضور', 100000);
    const absent = b.absent === '' || b.absent == null ? null : count(b.absent, 'عدد الغياب', 100000);
    const note = text(b.note, 500, 'الملاحظة');
    await ensureDay(date, sec);
    const old = await dayRow(date, sec);
    await pool.query('UPDATE daily_days SET present=?, absent=?, note=? WHERE work_date=? AND section_id=?', [present, absent, note, date, sec]);
    if (old.present !== present || old.absent !== absent || (old.note || null) !== (note || null)) {
      const [[s]] = await pool.query('SELECT name FROM daily_sections WHERE id=?', [sec]);
      await audit.log(req, 'day', 'edit', date + '|' + sec, { present: old.present, absent: old.absent, note: old.note }, { present, absent, note }, `${date} · ${s?.name || sec}`);
    }
    res.json(await dayPayload(date, sec, req.user));
  });

  r('post', '/entries', ['daily_edit'], async (req, res) => {
    const b = req.body || {};
    const date = parseDate(b.work_date || localDate()), sec = await sectionParam(req, b.section_id);
    await assertOpen(date, sec);
    const e = parseEntry(b);
    await ensureDay(date, sec);
    const [x] = await pool.query('INSERT INTO daily_entries SET ?', { work_date: date, section_id: sec, created_by: req.user.id, ...e });
    const out = (await loadRows('o.id=?', [x.insertId]))[0];
    await audit.log(req, 'daily', 'add', x.insertId, null, entrySnap(out), entryLabel(out));
    res.status(201).json(out);
  });

  // نسخة العملية للسجل
  const entrySnap = o => o && Object.fromEntries([['work_date', o.work_date], ['section', o.section_name], ...COLS.map(k => [k, o[k]])]);
  const entryLabel = o => `${o.work_date} · ${o.section_name} · ${o.operation}${o.job_no ? ' · رقم أمر العمل ' + o.job_no : ''}`;
  const dayLog = async (req, action, date, sec, extra) => {
    const [[s]] = await pool.query('SELECT name FROM daily_sections WHERE id=?', [sec]);
    await audit.log(req, 'day', action, date + '|' + sec, null, extra || null, `${date} · ${s?.name || sec}`);
  };
  const getEntry = async (req, id) => {
    const [[row]] = await pool.query("SELECT id, DATE_FORMAT(work_date,'%Y-%m-%d') work_date, section_id FROM daily_entries WHERE id=?", [+id]);
    if (!row) bad(404, 'العملية مش موجودة');
    await sectionParam(req, row.section_id);
    return row;
  };
  r('put', '/entries/:id', ['daily_edit'], async (req, res) => {
    const row = await getEntry(req, req.params.id);
    await assertOpen(row.work_date, row.section_id);
    const e = parseEntry(req.body || {}), old = (await loadRows('o.id=?', [row.id]))[0];
    await pool.query('UPDATE daily_entries SET ?, updated_by=?, updated_at=NOW() WHERE id=?', [e, req.user.id, row.id]);
    const out = (await loadRows('o.id=?', [row.id]))[0];
    await audit.log(req, 'daily', 'edit', row.id, entrySnap(old), entrySnap(out), entryLabel(out));
    res.json(out);
  });
  r('delete', '/entries/:id', ['daily_edit'], async (req, res) => {
    const row = await getEntry(req, req.params.id);
    await assertOpen(row.work_date, row.section_id);
    const old = (await loadRows('o.id=?', [row.id]))[0];
    await audit.log(req, 'daily', 'delete', row.id, entrySnap(old), null, entryLabel(old));
    await pool.query('DELETE FROM daily_entries WHERE id=?', [row.id]);
    res.json({ ok: true });
  });

  // ── الاعتماد ──
  r('post', '/day/:date/submit', ['daily_edit'], async (req, res) => {
    const date = parseDate(req.params.date), sec = await sectionParam(req, req.query.section);
    await assertOpen(date, sec);
    const [[one]] = await pool.query('SELECT id FROM daily_entries WHERE work_date=? AND section_id=? LIMIT 1', [date, sec]);
    if (!one) bad(400, 'ضيف عملية وحدة على الأقل قبل الإرسال');
    await ensureDay(date, sec);
    await pool.query(`UPDATE daily_days SET status='submitted', submitted_by=?, submitted_at=NOW(), approved_by=NULL, approved_at=NULL
      WHERE work_date=? AND section_id=?`, [req.user.id, date, sec]);
    await dayLog(req, 'submit', date, sec);
    res.json(await dayPayload(date, sec, req.user));
  });
  r('post', '/day/:date/approve', ['daily_approve'], async (req, res) => {
    const date = parseDate(req.params.date), sec = await sectionParam(req, req.query.section);
    if ((await dayRow(date, sec)).status !== 'submitted') bad(409, 'بس الأيام المبعوثة للاعتماد بتنعتمد');
    await pool.query(`UPDATE daily_days SET status='approved', approved_by=?, approved_at=NOW(), return_note=NULL WHERE work_date=? AND section_id=?`,
      [req.user.id, date, sec]);
    await dayLog(req, 'approve', date, sec);
    res.json(await dayPayload(date, sec, req.user));
  });
  // رجوع يوم مبعوث أو معتمد للمدخل، مع السبب
  r('post', '/day/:date/return', ['daily_approve'], async (req, res) => {
    const date = parseDate(req.params.date), sec = await sectionParam(req, req.query.section);
    if ((await dayRow(date, sec)).status === 'open') bad(409, 'هاد اليوم مفتوح للتعديل أصلاً');
    const note = text(req.body?.note, 300, 'سبب الإرجاع', true);
    await pool.query(`UPDATE daily_days SET status='open', return_note=?, approved_by=NULL, approved_at=NULL WHERE work_date=? AND section_id=?`,
      [note, date, sec]);
    await dayLog(req, 'return', date, sec, { note });
    res.json(await dayPayload(date, sec, req.user));
  });

  // المدير: نقل يوم كامل لقسم تاني (مثلاً شيت انحط بالقسم الغلط)
  r('post', '/day/:date/move', null, async (req, res) => {
    const date = parseDate(req.params.date), from = await sectionParam(req, req.query.section), to = await sectionParam(req, req.body?.to);
    if (from === to) bad(400, 'اختار قسم غير هاد');
    const [[busy]] = await pool.query('SELECT id FROM daily_entries WHERE work_date=? AND section_id=? LIMIT 1', [date, to]);
    if (busy) bad(409, 'القسم التاني فيه عمليات بنفس اليوم. انقل أو احذف عملياته أول');
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('UPDATE daily_entries SET section_id=? WHERE work_date=? AND section_id=?', [to, date, from]);
      await conn.query('DELETE FROM daily_days WHERE work_date=? AND section_id=?', [date, to]);
      await conn.query('UPDATE daily_days SET section_id=? WHERE work_date=? AND section_id=?', [to, date, from]);
      await conn.commit();
    } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
    const [[a]] = await pool.query('SELECT name FROM daily_sections WHERE id=?', [from]), [[b2]] = await pool.query('SELECT name FROM daily_sections WHERE id=?', [to]);
    await audit.log(req, 'day', 'move', date, { section: a?.name }, { section: b2?.name }, `${date} · من ${a?.name} لـ ${b2?.name}`);
    res.json(await dayPayload(date, to, req.user));
  });

  // ── ملخص فترة وتنزيل Excel ──
  const range = q => {
    const to = isDate(q.to) ? q.to : localDate();
    const from = isDate(q.from) ? q.from : to.slice(0, 8) + '01';
    if (from > to) bad(400, 'بداية الفترة بعد نهايتها');
    return { from, to };
  };
  const daysIn = async (from, to, ids) => (await pool.query(
    "SELECT DATE_FORMAT(work_date,'%Y-%m-%d') work_date, section_id, status FROM daily_days WHERE work_date BETWEEN ? AND ? AND section_id IN (?)", [from, to, ids]))[0];
  const dayKey = d => d.work_date + '|' + d.section_id;

  r('get', '/summary', VIEW, async (req, res) => {
    const { from, to } = range(req.query), ids = inList(await sectionFilter(req));
    const rows = await loadRows('o.work_date BETWEEN ? AND ? AND o.section_id IN (?)', [from, to, ids]);
    const map = new Map();
    for (const x of rows) { if (!map.has(x.operation)) map.set(x.operation, []); map.get(x.operation).push(x); }
    const operations = [...map.entries()].map(([operation, list]) => {
      const t = totalsOf(list);
      return { operation, ...t, rate_per_hour: t.run_min > 0 ? round1(t.timed_quantity / (t.run_min / 60)) : null };
    }).sort((a, b) => b.run_min - a.run_min);
    const withRows = new Set(rows.map(dayKey));
    const days = (await daysIn(from, to, ids)).filter(d => withRows.has(dayKey(d)));
    res.json({ from, to, operations, totals: totalsOf(rows), days: { total: days.length, approved: days.filter(d => d.status === 'approved').length } });
  });

  r('get', '/export.xlsx', VIEW, async (req, res) => {
    const { from, to } = range(req.query), ids = inList(await sectionFilter(req));
    const rows = await loadRows('o.work_date BETWEEN ? AND ? AND o.section_id IN (?)', [from, to, ids]);
    const status = new Map((await daysIn(from, to, ids)).map(d => [dayKey(d), d.status]));
    const label = { open: 'مفتوح', submitted: 'بانتظار الاعتماد', approved: 'معتمد' };
    const hm = m => (m == null ? null : m / 1440);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('التقرير اليومي', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }] });
    const cols = [
      ['التاريخ', 12], ['القسم', 12], ['الشفت', 7], ['اسم الخط / الماكينة', 16], ['اسم المنتج', 26], ['رقم أمر العمل', 10], ['العملية', 28],
      ['الكمية المنتجة', 11], ['بدء العمل', 9], ['انهاء العمل', 9], ['ساعات التشغيل', 10], ['مدة التوقف (دقيقة)', 10], ['ساعات العمل الفعلية', 10],
      ['معدل الانتاج الفعلي/ساعة', 12], ['تالف تشغيلي', 9], ['تالف خارجي (مراحل سابقة)', 11], ['مجموع التالف', 9], ['نسبة التالف %', 9],
      ['عدد العمال', 9], ['مسؤول الخط', 14], ['الحالة', 7], ['ملاحظات', 30], ['حالة اليوم', 13],
    ];
    ws.columns = cols.map(([header, width]) => ({ header, width }));
    const h = ws.getRow(1);
    h.font = { bold: true }; h.height = 32;
    h.eachCell(c => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFC5E0B4' } }; c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }; });
    for (const x of rows) {
      const [y, m, d] = x.work_date.split('-').map(Number);
      const row = ws.addRow([new Date(Date.UTC(y, m - 1, d)), x.section_name, x.shift, x.line, x.product, x.job_no, x.operation, x.quantity,
        x.start_time, x.end_time, hm(x.duration_min), x.downtime_min, hm(x.run_min), x.rate_per_hour, x.waste_operational, x.waste_external,
        x.waste_total, x.waste_pct, x.workers, x.line_lead, x.item_status, x.note, label[status.get(dayKey(x)) ?? 'open']]);
      row.getCell(1).numFmt = 'dd/mm/yyyy'; row.getCell(11).numFmt = '[h]:mm'; row.getCell(13).numFmt = '[h]:mm';
    }
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(`التقرير اليومي ${from} - ${to}.xlsx`),
    });
    await wb.xlsx.write(res);
    res.end();
  });
}

module.exports = { init, routes, computeRow, totalsOf, spanMinutes, MACHINES, MACHINE_SECTION, SECTION_MACHINES, machinesOf };
