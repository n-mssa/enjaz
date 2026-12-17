// سجل التغييرات: كل إضافة وتعديل وحذف، مين عمله ومتى، والقيم قبل وبعد. للمدير بس.
// جدول جديد بس، ما بيلمس أي جدول موجود. الكتابة فيه ما بتوقف العملية الأصلية لو فشلت.
let pool = null;

async function init(p) {
  pool = p;
  await pool.query(`CREATE TABLE IF NOT EXISTS audit_log (
    id INT AUTO_INCREMENT PRIMARY KEY,
    at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    user_id INT NULL,
    user_name VARCHAR(100) NOT NULL DEFAULT '',
    area VARCHAR(20) NOT NULL,          -- daily / day / hours / notes / ops / prod / users / sections
    action VARCHAR(20) NOT NULL,        -- add / edit / delete / submit / approve / return / move
    record_id VARCHAR(60) NOT NULL DEFAULT '',
    label VARCHAR(255) NOT NULL DEFAULT '',
    before_json MEDIUMTEXT NULL,
    after_json MEDIUMTEXT NULL,
    INDEX (at), INDEX (area), INDEX (user_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

const HIDE = new Set(['password_hash', 'created_at', 'updated_at', 'updated_by', 'created_by']);
function clean(o) {
  if (!o) return null;
  const x = {};
  for (const [k, v] of Object.entries(o)) {
    if (HIDE.has(k)) continue;
    x[k] = v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === 'object' && v !== null && !Array.isArray(v) ? String(v) : v;
  }
  return x;
}

async function log(req, area, action, id, before, after, label = '') {
  if (!pool) return;
  try {
    const u = req.user || {};
    await pool.query('INSERT INTO audit_log (user_id, user_name, area, action, record_id, label, before_json, after_json) VALUES (?,?,?,?,?,?,?,?)', [
      u.id || null, String(u.full_name || u.username || '').slice(0, 100), area, action, String(id ?? '').slice(0, 60), String(label || '').slice(0, 255),
      before ? JSON.stringify(clean(before)) : null, after ? JSON.stringify(clean(after)) : null,
    ]);
  } catch (e) { console.error('audit_log:', e.message); }
}

function routes(app, { auth, adminOnly, wrap }) {
  app.get('/api/audit', auth, adminOnly, wrap(async (req, res) => {
    const q = req.query, where = [], args = [];
    const isDate = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
    if (q.area) { where.push('area=?'); args.push(String(q.area)); }
    if (q.action) { where.push('action=?'); args.push(String(q.action)); }
    if (+q.user) { where.push('user_id=?'); args.push(+q.user); }
    if (isDate(q.from)) { where.push('at >= ?'); args.push(q.from + ' 00:00:00'); }
    if (isDate(q.to)) { where.push('at < ? + INTERVAL 1 DAY'); args.push(q.to); }
    if (q.q) { where.push('(label LIKE ? OR record_id LIKE ? OR before_json LIKE ? OR after_json LIKE ?)'); const s = '%' + String(q.q).slice(0, 60) + '%'; args.push(s, s, s, s); }
    const limit = Math.min(Math.max(+q.limit || 300, 1), 2000);
    const [rows] = await pool.query(`SELECT id, UNIX_TIMESTAMP(at) ts, user_id, user_name, area, action, record_id, label, before_json, after_json
      FROM audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`, [...args, limit]);
    const [users] = await pool.query('SELECT DISTINCT user_id id, user_name name FROM audit_log WHERE user_id IS NOT NULL ORDER BY user_name');
    res.json({
      rows: rows.map(r => ({ ...r, before: r.before_json ? JSON.parse(r.before_json) : null, after: r.after_json ? JSON.parse(r.after_json) : null,
        before_json: undefined, after_json: undefined })),
      users,
    });
  }));
}

module.exports = { init, log, routes };
