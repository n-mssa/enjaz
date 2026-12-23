// الموارد البشرية: الموظفين، متابعة الدوام (تأخير، خروج بدري، غياب)، قرارات HR، ولوحة الشهر.
// التأخير والغياب ما بينحفظوا: بينحسبوا كل مرة من سطور ساعات العمل، فإذا أم محمد عدّلت سطر بيتعدّلوا لحالهم.
// اللي بينحفظ هو قرار HR بس (موافقة أو رفض). المرفوض بيدخل بحساب الإنتاجية (analyze بملف hours.js).
const crypto = require('crypto');
const express = require('express');
const ExcelJS = require('exceljs');
const audit = require('./audit');
const perms = require('./perms');
const hours = require('./hours');

const GRACE = 10; // دقايق سماح أول الدوام: لحد 8:10. بعدها التأخير بينحسب من أول الدوام (8:00)
const KIND_LABEL = { late: 'تأخير', early: 'خروج بدري', absent: 'غياب' };
const STATUS_LABEL = { approved: 'موافقة', denied: 'رفض', pending: 'بانتظار القرار' };
const { personKey, splitNames, toMin, isDate } = hours;
const ammanDate = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Amman' });
const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const isMonth = m => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(m || ''));
const monthEnd = m => { const [y, mm] = m.split('-').map(Number); return new Date(Date.UTC(y, mm, 0)).toISOString().slice(0, 10); };
const nextDay = d => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + 1); return t.toISOString().slice(0, 10); };

async function init(pool) {
  const opt = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';
  await pool.query(`CREATE TABLE IF NOT EXISTS hr_employees (
    id INT AUTO_INCREMENT PRIMARY KEY,
    full_name VARCHAR(100) NOT NULL,
    name_key VARCHAR(100) NOT NULL UNIQUE,       -- الاسم بعد توحيد الكتابة، عشان نفس الموظف ما ينضاف مرتين
    dept VARCHAR(100) NOT NULL DEFAULT '',
    worker_id INT NULL UNIQUE,                   -- الاسم بقائمة ساعات العمل (hours_workers). فاضي = ما بنتابع دوامه
    follow_from DATE NULL,                       -- متابعة الدوام من هاد اليوم (فاضي = من بداية المتابعة)
    left_on DATE NULL,                           -- ترك الشغل من هاد اليوم
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ${opt}`);
  await pool.query(`CREATE TABLE IF NOT EXISTS hr_decisions (
    employee_id INT NOT NULL,
    work_date DATE NOT NULL,
    kind VARCHAR(10) NOT NULL,                   -- late / early / absent
    status VARCHAR(10) NOT NULL,                 -- approved / denied
    minutes INT NULL,                            -- الدقايق وقت القرار. إذا زادت بعدين القرار بيرجع معلّق. فاضي = إجازة مسجّلة من قبل
    reason VARCHAR(500) NOT NULL DEFAULT '',
    by_id INT NULL,
    by_name VARCHAR(100) NOT NULL DEFAULT '',
    at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (employee_id, work_date, kind), INDEX (work_date)
  ) ${opt}`);
  await pool.query(`CREATE TABLE IF NOT EXISTS hr_holidays (day DATE PRIMARY KEY, note VARCHAR(200) NOT NULL DEFAULT '') ${opt}`);
  await pool.query(`CREATE TABLE IF NOT EXISTS hr_settings (k VARCHAR(40) PRIMARY KEY, v VARCHAR(200) NOT NULL) ${opt}`);
  // بداية المتابعة: يوم التركيب، عشان الأيام القديمة ما تطلع كلها معلّقة. بتتغيّر من صفحة الموارد البشرية
  await pool.query("INSERT IGNORE INTO hr_settings VALUES ('start', ?)", [ammanDate()]);
}

// ── الحساب ──
// دقايق يوم الغياب: طول الدوام ناقص الغدا والصلاة (الدوام القصير زي السبت بدون استراحات)
function dayMinutes(win) {
  const span = toMin(win[1]) - toMin(win[0]);
  return span >= 360 ? span - 50 : span;
}

// rows: سطور ساعات العمل · employees: [{ id, key, schedule, follow_from, left_on }] · holidays: Set أيام
// كل يوم خلص (قبل اليوم) وانسجّل فيه أي سطر: مين تأخر، مين طلع بدري، ومين ما إلها ولا سطر
function findCases({ rows, employees, holidays, start, today }) {
  const days = new Map(), first = new Map();
  for (const r of rows) {
    if (!days.has(r.date)) days.set(r.date, new Map());
    const a = r.start ? toMin(r.start) : null, z = r.end ? toMin(r.end) : null;
    for (const n of splitNames(r.name)) {
      const key = personKey(n), d = days.get(r.date), x = d.get(key) || { from: Infinity, to: -1, timed: true };
      if (a === null || z === null) x.timed = false;
      else { x.from = Math.min(x.from, a); x.to = Math.max(x.to, z); }
      d.set(key, x);
      if (!first.has(key) || r.date < first.get(key)) first.set(key, r.date);
    }
  }
  const out = [];
  for (const date of [...days.keys()].sort()) {
    if (date < start || date >= today || holidays.has(date)) continue;
    for (const e of employees) {
      // اللي ما انسجّل إلها ولا سطر لسا ما بنتابعها، عشان ما تطلع غايبة كل يوم
      if (!first.has(e.key) || date < first.get(e.key) || (e.follow_from && date < e.follow_from) || (e.left_on && date >= e.left_on)) continue;
      const win = e.schedule[new Date(date + 'T00:00:00Z').getUTCDay()];
      if (!win) continue;
      const x = days.get(date).get(e.key), base = { employee_id: e.id, key: e.key, date, win };
      if (!x) { out.push({ ...base, kind: 'absent', minutes: dayMinutes(win), at: null }); continue; }
      if (!x.timed) continue; // سطر من الشيت القديم بدون وقت
      const ws = toMin(win[0]), we = toMin(win[1]);
      if (x.from > ws + GRACE) out.push({ ...base, kind: 'late', minutes: Math.min(x.from, we) - ws, at: x.from });
      if (x.to < we) out.push({ ...base, kind: 'early', minutes: we - Math.max(x.to, ws), at: x.to });
    }
  }
  return out;
}

const caseId = c => `${c.employee_id}|${c.date}|${c.kind}`;
function withDecisions(cases, decisions) {
  const m = new Map(decisions.map(d => [caseId(d), d]));
  return cases.map(c => {
    const d = m.get(caseId(c));
    if (!d) return { ...c, status: 'pending', reason: '', by: '' };
    const grew = d.minutes != null && c.minutes > d.minutes; // زاد الوقت بعد القرار: لازم قرار جديد
    return { ...c, status: grew ? 'pending' : d.status, reason: d.reason, by: d.by_name, reopened: grew };
  });
}

async function load(pool) {
  const [emps] = await pool.query(`SELECT e.id, e.full_name, e.dept, e.worker_id, DATE_FORMAT(e.follow_from,'%Y-%m-%d') follow_from,
      DATE_FORMAT(e.left_on,'%Y-%m-%d') left_on, w.name worker, w.schedule
    FROM hr_employees e LEFT JOIN hours_workers w ON w.id=e.worker_id`);
  const [rows] = await pool.query(hours.ROW_SQL + ' ORDER BY work_date, id');
  const [decisions] = await pool.query("SELECT employee_id, DATE_FORMAT(work_date,'%Y-%m-%d') date, kind, status, minutes, reason, by_name FROM hr_decisions");
  const [hol] = await pool.query("SELECT DATE_FORMAT(day,'%Y-%m-%d') day, note FROM hr_holidays ORDER BY day DESC");
  const [sets] = await pool.query('SELECT k, v FROM hr_settings');
  const settings = Object.fromEntries(sets.map(x => [x.k, x.v]));
  const employees = emps.map(e => ({ ...e, key: e.worker ? personKey(e.worker) : null,
    schedule: (e.schedule && hours.parseSchedule(e.schedule)) || hours.DEFAULT_SCHEDULE }));
  // الأيام القديمة فيها أسماء مختصرة مش بقائمة الأسماء (رغد، صفا): بتنحسب لصاحبتها إذا في موظفة وحدة بس بتطابقها
  const [listed] = await pool.query('SELECT name FROM hours_workers');
  const exact = new Set(listed.map(w => personKey(w.name))), followed = employees.filter(e => e.key), alias = new Map();
  for (const n of new Set(rows.flatMap(r => splitNames(r.name)))) {
    if (exact.has(personKey(n))) continue;
    const hit = suggest(n, followed.map(e => e.full_name));
    if (hit) alias.set(n, followed.find(e => e.full_name === hit).worker);
  }
  for (const r of rows) r.name = splitNames(r.name).map(n => alias.get(n) || n).join('+');
  const cases = withDecisions(findCases({ rows, employees: employees.filter(e => e.key), holidays: new Set(hol.map(h => h.day)),
    start: settings.start, today: ammanDate() }), decisions);
  return { employees, rows: rows.map(hours.shape), cases, holidays: hol, settings };
}
const penaltiesOf = cases => cases.filter(c => c.status === 'denied').map(({ key, date, kind, minutes }) => ({ key, date, kind, minutes }));
const penalties = async pool => penaltiesOf((await load(pool)).cases);

// ── لوحة الشهر ──
// النتيجة = إنتاجها ÷ إنتاج معدل زميلاتها بنفس الساعات (100% = عند المعدل)، والوقت المرفوض محسوب عليها.
// الترتيب للي داومت نص أيام الشغل بالشهر على الأقل، عشان يوم واحد ممتاز ما يطلع أول.
// حدود المكافآت من صفحة الإعدادات: اللي وصلت الحد (تأخير أو غياب مرفوض بهاد الشهر) بتطلع من الترتيب. فاضي = بدون حد
const limitOf = v => (/^\d+$/.test(v || '') && +v > 0 ? +v : null);
const limitsOf = s => ({ late: limitOf(s.reward_max_late), absent: limitOf(s.reward_max_absent) });
function board({ rows, cases, employees, settings = {} }, month) {
  const from = month + '-01', to = monthEnd(month);
  const an = hours.analyze(rows, { from, to, penalties: penaltiesOf(cases) });
  const byKey = new Map(employees.filter(e => e.key).map(e => [e.key, e]));
  const inMonth = rows.filter(r => r.date >= from && r.date <= to), present = new Map();
  for (const r of inMonth) for (const n of splitNames(r.name)) {
    const k = personKey(n); if (!present.has(k)) present.set(k, new Set()); present.get(k).add(r.date);
  }
  const limits = limitsOf(settings), count = new Map(); // key → { late, absent } أيام مرفوضة
  for (const c of cases) if (c.status === 'denied' && c.kind !== 'early' && c.date >= from && c.date <= to) {
    const x = count.get(c.key) || { late: 0, absent: 0 }; x[c.kind]++; count.set(c.key, x);
  }
  const excluded = p => ['late', 'absent'].some(k => limits[k] && p[k + '_days'] >= limits[k]);
  const workdays = new Set(inMonth.map(r => r.date)).size, need = Math.ceil(workdays / 2);
  const list = an.range.people.filter(p => !byKey.get(p.key)?.left_on).map(p => ({
    name: byKey.get(p.key)?.full_name || p.name, score: Math.round((1 + p.diff) * 1000) / 10, days: present.get(p.key)?.size || 0, hours: p.hours, denied_min: p.denied_min,
    late_days: count.get(p.key)?.late || 0, absent_days: count.get(p.key)?.absent || 0 }));
  list.sort((a, b) => b.score - a.score || b.days - a.days || a.name.localeCompare(b.name, 'ar'));
  let rank = 0, prev = null;
  const ranked = list.filter(p => p.days >= need && !excluded(p)).map((p, i) => { if (p.score !== prev) { rank = i + 1; prev = p.score; } return { rank, ...p }; });
  return { month, workdays, need, limits, ranked, excluded: list.filter(excluded), unranked: list.filter(p => p.days < need && !excluded(p)),
    pending: cases.filter(c => c.status === 'pending' && c.date >= from && c.date <= to).length };
}
// الموظفات والمشاهدين: الترتيب بس، بدون تفاصيل الغياب والقرارات
const publicBoard = b => { const f = ({ rank, name, score, days }) => ({ rank, name, score, days }); return { month: b.month, workdays: b.workdays, need: b.need, ranked: b.ranked.map(f), unranked: [...b.unranked, ...b.excluded].sort((x, y) => y.score - x.score).map(f) }; };

// ── استيراد ملف Excel ──
// كل قسم عمود: العنوان «أسماء الموظفين قسم …» وتحته الأسماء
async function parseSheet(buf) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const text = c => (typeof c.value === 'string' ? c.value : c.value?.richText ? c.value.richText.map(t => t.text).join('') : typeof c.value?.result === 'string' ? c.value.result : '');
  const depts = [], seen = new Map(), repeated = [];
  for (const ws of wb.worksheets) {
    const cols = new Map();
    ws.eachRow(row => row.eachCell(c => {
      if (c.isMerged && c.master !== c) return;
      const t = clean(text(c), 100); if (!t) return;
      const head = /(?:^|\s)قسم\s+(.+)$/.exec(t);
      if (head) { const d = { name: head[1], names: [] }; cols.set(c.col, d); depts.push(d); return; }
      const d = cols.get(c.col); if (!d || !/\p{L}/u.test(t)) return;
      const k = personKey(t);
      if (seen.has(k)) repeated.push({ name: t, dept: d.name, first: seen.get(k) }); else { seen.set(k, d.name); d.names.push(t); }
    }));
  }
  return { depts: depts.filter(d => d.names.length), repeated };
}

// اسم مختصر ← اسم كامل: أول كلمة نفسها، والباقي موجود بنفس الترتيب. فرق حرف واحد مسموح بالكلمات الطويلة.
function near(a, b) {
  if (a === b) return true;
  if (a.length < 5 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0; while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
}
function matches(short, full, eq) {
  const s = personKey(short).split(' '), f = personKey(full).split(' ');
  if (!eq(s[0], f[0])) return false;
  let j = 1;
  for (const w of s.slice(1)) { while (j < f.length && !eq(w, f[j])) j++; if (j++ >= f.length) return false; }
  return true;
}
// اقتراح واحد بس إذا كان أكيد: أكثر من احتمال = بدون اقتراح، وHR بتختار
function suggest(short, fulls) {
  for (const eq of [(a, b) => a === b, near]) { const hit = fulls.filter(f => matches(short, f, eq)); if (hit.length) return hit.length === 1 ? hit[0] : null; }
  return null;
}

function routes(app, { pool, auth, wrap, fail, adminOnly }) {
  const need = key => (req, res, next) => (perms.has(req.user, key) ? next() : fail(res, 403, 'ما عندك صلاحية على هاي الصفحة'));
  const g = (m, url, ...fn) => app[m]('/api/hr' + url, auth, need('hr'), ...fn.slice(0, -1), wrap(fn[fn.length - 1]));

  g('get', '/cases', async (req, res) => {
    const d = await load(pool), emp = new Map(d.employees.map(e => [e.id, e]));
    const month = isMonth(req.query.month) ? req.query.month : ammanDate().slice(0, 7);
    const out = d.cases.filter(c => c.status === 'pending' || c.date.startsWith(month)).map(({ key, ...c }) => ({ ...c, name: emp.get(c.employee_id).full_name }));
    out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.name.localeCompare(b.name, 'ar')));
    res.json({ month, cases: out, holidays: d.holidays, start: d.settings.start, today: ammanDate(), admin: req.user.role === 'admin', role: req.user.role,
      board: perms.has(req.user, 'board_view', 'hr'), name: req.user.full_name });
  });

  const saveDecision = (conn, x, req) => conn.query(`INSERT INTO hr_decisions (employee_id, work_date, kind, status, minutes, reason, by_id, by_name) VALUES (?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE status=VALUES(status), minutes=VALUES(minutes), reason=VALUES(reason), by_id=VALUES(by_id), by_name=VALUES(by_name)`,
    [x.employee_id, x.date, x.kind, x.status, x.minutes, x.reason, req.user.id, req.user.full_name]);

  g('post', '/decide', async (req, res) => {
    const b = req.body || {}, status = b.status, reason = clean(b.reason, 500);
    if (!['approved', 'denied', 'pending'].includes(status)) return fail(res, 400, 'طلب مش مفهوم');
    if (status === 'approved' && !reason) return fail(res, 400, 'اكتبي السبب عشان توافقي');
    const d = await load(pool);
    const c = d.cases.find(x => x.employee_id === +b.employee_id && x.date === b.date && x.kind === b.kind);
    if (!c) return fail(res, 409, 'هاي الحالة ما عادت موجودة، يمكن انعدّلت ساعات العمل. حدّثي الصفحة');
    if (status === 'pending') await pool.query('DELETE FROM hr_decisions WHERE employee_id=? AND work_date=? AND kind=?', [c.employee_id, c.date, c.kind]);
    else await saveDecision(pool, { ...c, status, reason }, req);
    const who = d.employees.find(e => e.id === c.employee_id).full_name;
    await audit.log(req, 'hr', 'edit', caseId(c), { status: STATUS_LABEL[c.status], reason: c.reason }, { status: STATUS_LABEL[status], reason: status === 'pending' ? '' : reason }, `${KIND_LABEL[c.kind]} · ${c.date} · ${who}`);
    res.json({ ok: true });
  });

  // إجازة مسجّلة من قبل: كل أيامها موافق عليها. employee_id = all → عطلة للكل
  g('post', '/leave', async (req, res) => {
    const b = req.body || {}, from = String(b.from || ''), to = String(b.to || b.from || ''), reason = clean(b.reason, 200);
    if (!isDate(from) || !isDate(to) || to < from) return fail(res, 400, 'التاريخ مش صحيح');
    if (!reason) return fail(res, 400, 'اكتبي السبب');
    const days = []; for (let d = from; d <= to && days.length <= 120; d = nextDay(d)) days.push(d);
    if (days.length > 120) return fail(res, 400, 'أكثر إشي 120 يوم بالمرة');
    let who = 'عطلة للكل';
    if (b.employee_id !== 'all') {
      const [[e]] = await pool.query('SELECT id, full_name FROM hr_employees WHERE id=?', [+b.employee_id]);
      if (!e) return fail(res, 400, 'اختاري الموظف');
      who = e.full_name;
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        for (const date of days) await saveDecision(conn, { employee_id: e.id, date, kind: 'absent', status: 'approved', minutes: null, reason }, req);
        await conn.commit();
      } catch (err) { await conn.rollback(); throw err; } finally { conn.release(); }
    } else for (const d of days) await pool.query('INSERT INTO hr_holidays VALUES (?,?) ON DUPLICATE KEY UPDATE note=VALUES(note)', [d, reason]);
    await audit.log(req, 'hr', 'add', `${from}|${to}`, null, { from, to, reason }, `إجازة · ${who}`);
    res.status(201).json({ ok: true, days: days.length });
  });
  // إجازات جاية (لسا ما صار يومها، فما بتطلع بالحالات)
  g('get', '/leaves', async (req, res) => {
    const [rows] = await pool.query(`SELECT d.employee_id, e.full_name name, DATE_FORMAT(d.work_date,'%Y-%m-%d') date, d.reason FROM hr_decisions d JOIN hr_employees e ON e.id=d.employee_id
      WHERE d.kind='absent' AND d.minutes IS NULL AND d.work_date>=? ORDER BY d.work_date, e.full_name`, [ammanDate()]);
    res.json({ rows });
  });
  g('delete', '/leaves/:id/:date', async (req, res) => {
    const [x] = await pool.query("DELETE FROM hr_decisions WHERE employee_id=? AND work_date=? AND kind='absent' AND minutes IS NULL", [+req.params.id, isDate(req.params.date) ? req.params.date : null]);
    if (!x.affectedRows) return fail(res, 404, 'الإجازة مش موجودة');
    await audit.log(req, 'hr', 'delete', req.params.id, { date: req.params.date }, null, 'إلغاء يوم إجازة');
    res.json({ ok: true });
  });
  g('delete', '/holidays/:day', async (req, res) => {
    if (!isDate(req.params.day)) return fail(res, 400, 'التاريخ مش صحيح');
    await pool.query('DELETE FROM hr_holidays WHERE day=?', [req.params.day]);
    await audit.log(req, 'hr', 'delete', req.params.day, { date: req.params.day }, null, 'عطلة للكل');
    res.json({ ok: true });
  });

  g('put', '/start', async (req, res) => {
    const d = String(req.body?.start || '');
    if (!isDate(d)) return fail(res, 400, 'التاريخ مش صحيح');
    const [[old]] = await pool.query("SELECT v FROM hr_settings WHERE k='start'");
    await pool.query("REPLACE INTO hr_settings VALUES ('start', ?)", [d]);
    await audit.log(req, 'hr', 'edit', 'start', { date: old?.v }, { date: d }, 'بداية متابعة الدوام');
    res.json({ ok: true });
  });

  // ── الإعدادات (للمدير بس) ──
  g('get', '/settings', adminOnly, async (req, res) => {
    const [rows] = await pool.query("SELECT k, v FROM hr_settings WHERE k LIKE 'reward%'");
    res.json(limitsOf(Object.fromEntries(rows.map(x => [x.k, x.v]))));
  });
  g('put', '/settings', adminOnly, async (req, res) => {
    const next = {};
    for (const k of ['late', 'absent']) {
      const v = req.body?.[k];
      if (v === null || v === '' || v === undefined) { next[k] = null; continue; }
      if (!Number.isInteger(+v) || +v < 1 || +v > 31) return fail(res, 400, 'عدد الأيام لازم يكون من 1 لـ 31، أو فاضي');
      next[k] = +v;
    }
    const [rows] = await pool.query("SELECT k, v FROM hr_settings WHERE k LIKE 'reward%'");
    const old = limitsOf(Object.fromEntries(rows.map(x => [x.k, x.v])));
    for (const k of ['late', 'absent']) await pool.query('REPLACE INTO hr_settings VALUES (?,?)', ['reward_max_' + k, next[k] ?? '']);
    const pick = o => ({ late_days: o.late, absent_days: o.absent });
    await audit.log(req, 'hr', 'edit', 'settings', pick(old), pick(next), 'إعدادات المكافآت');
    res.json(next);
  });

  // ── الموظفين ──
  g('get', '/employees', async (req, res) => {
    const d = await load(pool);
    const [workers] = await pool.query('SELECT id, name, active FROM hours_workers ORDER BY name');
    const seen = new Set(d.rows.flatMap(r => splitNames(r.name).map(personKey)));
    const used = new Set(d.employees.map(e => e.worker_id).filter(Boolean));
    res.json({
      employees: d.employees.map(e => ({ id: e.id, full_name: e.full_name, dept: e.dept, worker_id: e.worker_id, worker: e.worker, left_on: e.left_on,
        logged: !!e.key && seen.has(e.key) })).sort((a, b) => !!a.left_on - !!b.left_on || a.full_name.localeCompare(b.full_name, 'ar')),
      workers: workers.map(w => ({ ...w, active: !!w.active })),
      unlinked: workers.filter(w => w.active && !used.has(w.id)).map(w => ({ id: w.id, name: w.name })),
    });
  });
  async function employeeBody(b, id) {
    const full_name = clean(b.full_name, 100), dept = clean(b.dept, 100), worker_id = +b.worker_id || null;
    if (!full_name) return 'اكتبي الاسم';
    const name_key = personKey(full_name);
    const [[dup]] = await pool.query('SELECT id FROM hr_employees WHERE name_key=? AND id<>?', [name_key, id]);
    if (dup) return 'هاد الاسم موجود';
    if (worker_id) {
      const [[w]] = await pool.query('SELECT w.id, e.full_name taken FROM hours_workers w LEFT JOIN hr_employees e ON e.worker_id=w.id AND e.id<>? WHERE w.id=?', [id, worker_id]);
      if (!w) return 'الاسم بساعات العمل مش موجود';
      if (w.taken) return `هاد الاسم مربوط مع ${w.taken}`;
    }
    return { full_name, name_key, dept, worker_id };
  }
  g('post', '/employees', async (req, res) => {
    const e = await employeeBody(req.body || {}, 0);
    if (typeof e === 'string') return fail(res, 400, e);
    const [x] = await pool.query('INSERT INTO hr_employees SET ?', [e]);
    await audit.log(req, 'hr', 'add', x.insertId, null, { full_name: e.full_name, dept: e.dept }, e.full_name);
    res.status(201).json({ id: x.insertId });
  });
  g('put', '/employees/:id', async (req, res) => {
    const [[old]] = await pool.query("SELECT *, DATE_FORMAT(left_on,'%Y-%m-%d') left_on FROM hr_employees WHERE id=?", [+req.params.id]);
    if (!old) return fail(res, 404, 'الموظف مش موجود');
    const e = await employeeBody({ ...old, ...req.body }, old.id);
    if (typeof e === 'string') return fail(res, 400, e);
    const left = req.body.left === undefined ? !!old.left_on : !!req.body.left;
    e.left_on = left ? old.left_on || ammanDate() : null;
    if (!left && old.left_on) e.follow_from = ammanDate(); // رجع للشغل: الأيام اللي كان تارك فيها ما بتنحسب غياب
    await pool.query('UPDATE hr_employees SET ? WHERE id=?', [e, old.id]);
    // اللي ترك بينخفى من قائمة أم محمد، واللي رجع بيرجع عليها
    if (e.worker_id && left !== !!old.left_on) await pool.query('UPDATE hours_workers SET active=? WHERE id=?', [left ? 0 : 1, e.worker_id]);
    const pick = o => ({ full_name: o.full_name, dept: o.dept, worker_id: o.worker_id, left_on: o.left_on });
    await audit.log(req, 'hr', 'edit', old.id, pick(old), pick(e), e.full_name);
    res.json({ ok: true });
  });

  // استيراد: خطوة أولى بتقرأ الملف وبتعرض شو رح يصير، وما بتحفظ إشي
  g('post', '/import/preview', express.raw({ type: () => true, limit: '5mb' }), async (req, res) => {
    let p;
    try { p = await parseSheet(req.body); } catch { return fail(res, 400, 'ما قدرت أقرأ الملف. لازم يكون Excel (‎.xlsx)'); }
    if (!p.depts.length) return fail(res, 400, 'ما لقيت أقسام بالملف. عنوان كل عمود لازم يكون فيه «قسم …»');
    const [have] = await pool.query('SELECT name_key, dept, worker_id FROM hr_employees');
    const known = new Map(have.map(e => [e.name_key, e])), linked = new Set(have.map(e => e.worker_id).filter(Boolean));
    const [workers] = await pool.query('SELECT id, name FROM hours_workers WHERE active=1 ORDER BY name');
    const free = workers.filter(w => !linked.has(w.id));
    // القسم اللي أغلب أسماء أم محمد منه هو قسمها
    const score = d => free.filter(w => suggest(w.name, d.names)).length;
    const best = p.depts.reduce((a, d) => (score(d) > score(a) ? d : a), p.depts[0]);
    res.json({ repeated: p.repeated,
      depts: p.depts.map(d => ({ name: d.name, names: d.names, fresh: d.names.filter(n => !known.has(personKey(n))).length,
        moved: d.names.filter(n => known.has(personKey(n)) && known.get(personKey(n)).dept !== d.name).length,
        links: free.map(w => ({ worker_id: w.id, worker: w.name, full_name: suggest(w.name, d.names) })) })),
      follow: score(best) ? best.name : '' });
  });
  // خطوة تانية: الحفظ. follow = قسم أم محمد: أسماؤه بتنربط بساعات العمل، واللي مش بقائمتها بينضاف عليها
  g('post', '/import', async (req, res) => {
    const b = req.body || {}, depts = Array.isArray(b.depts) ? b.depts : [], links = new Map();
    for (const l of Array.isArray(b.links) ? b.links : []) if (l.full_name) {
      const k = personKey(clean(l.full_name, 100));
      if (links.has(k)) return fail(res, 400, `${clean(l.full_name, 100)}: مربوطة مع أكثر من اسم`);
      links.set(k, +l.worker_id);
    }
    const conn = await pool.getConnection(), n = { added: 0, moved: 0, linked: 0, new_names: 0 };
    try {
      await conn.beginTransaction();
      for (const d of depts) for (const raw of Array.isArray(d.names) ? d.names : []) {
        const full = clean(raw, 100), dept = clean(d.name, 100), key = personKey(full); if (!full) continue;
        let [[e]] = await conn.query('SELECT id, dept, worker_id FROM hr_employees WHERE name_key=?', [key]);
        if (!e) { e = { id: (await conn.query('INSERT INTO hr_employees (full_name, name_key, dept) VALUES (?,?,?)', [full, key, dept]))[0].insertId, worker_id: null }; n.added++; }
        else if (e.dept !== dept) { await conn.query('UPDATE hr_employees SET dept=? WHERE id=?', [dept, e.id]); n.moved++; }
        if (d.name !== b.follow || e.worker_id) continue;
        let wid = links.get(key);
        if (wid) n.linked++;
        else {
          const short = full.slice(0, 60);
          await conn.query('INSERT INTO hours_workers (name) VALUES (?) ON DUPLICATE KEY UPDATE active=1', [short]);
          [[{ id: wid }]] = await conn.query('SELECT id FROM hours_workers WHERE name=?', [short]);
          n.new_names++;
        }
        await conn.query('UPDATE hr_employees SET worker_id=? WHERE id=?', [wid, e.id]);
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      if (err.code === 'ER_DUP_ENTRY') return fail(res, 409, 'في اسم بساعات العمل مربوط مع موظف تاني. حدّثي الصفحة وجرّبي');
      throw err;
    } finally { conn.release(); }
    await audit.log(req, 'hr', 'add', 'import', null, n, 'استيراد الموظفين من Excel');
    res.json(n);
  });

  // ── لوحة الشهر ──
  const monthOf = req => (isMonth(req.query.month) ? req.query.month : ammanDate().slice(0, 7));
  app.get('/api/board', auth, (req, res, next) => (perms.has(req.user, 'hr', 'board_view') ? next() : fail(res, 403, 'ما عندك صلاحية على هاي الصفحة')), wrap(async (req, res) => {
    const d = await load(pool), b = board(d, monthOf(req)), full = perms.has(req.user, 'hr'), admin = req.user.role === 'admin';
    res.json({ ...(full ? b : publicBoard(b)), full, admin, link: admin ? d.settings.board_token || '' : undefined });
  }));
  // رابط للموظفات بدون حساب: المدير بيشغّله وبيوقفه. رابط جديد = القديم ما عاد يشتغل
  app.post('/api/board/link', auth, adminOnly, wrap(async (req, res) => {
    const token = req.body?.on ? crypto.randomBytes(16).toString('hex') : '';
    if (token) await pool.query("REPLACE INTO hr_settings VALUES ('board_token', ?)", [token]);
    else await pool.query("DELETE FROM hr_settings WHERE k='board_token'");
    await audit.log(req, 'hr', 'edit', 'board_link', null, { active: !!token }, 'رابط لوحة الشهر');
    res.json({ link: token });
  }));
  app.get('/api/board/public', wrap(async (req, res) => {
    const [[t]] = await pool.query("SELECT v FROM hr_settings WHERE k='board_token'");
    const a = Buffer.from(String(req.query.k || '')), z = Buffer.from(t?.v || '');
    if (!z.length || a.length !== z.length || !crypto.timingSafeEqual(a, z)) return fail(res, 403, 'الرابط مش شغّال. اطلبي رابط جديد');
    res.json(publicBoard(board(await load(pool), monthOf(req))));
  }));
}

module.exports = { init, routes, penalties, findCases, withDecisions, board, parseSheet, suggest };
