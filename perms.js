// صلاحيات الصفحات — المدير بيعلّمها من صفحة المستخدمين (بدل HOURS_VIEWERS و HOURS_USER بملف .env)
// المدير عنده كل الصلاحيات دايماً. الصلاحيات محفوظة بعمود users.perms كأسماء مفصولة بفاصلة.
const PERMS = [
  { key: 'hours_edit', label: 'ساعات العمل: تسجيل' },
  { key: 'hours_view', label: 'ساعات العمل: عرض وتنزيل الشيت' },
  { key: 'daily_edit', label: 'التقرير اليومي: إدخال' },
  { key: 'daily_view', label: 'التقرير اليومي: عرض' },
  { key: 'daily_approve', label: 'التقرير اليومي: اعتماد' },
];
const KEYS = PERMS.map(p => p.key);

const permsOf = u => (u.role === 'admin' ? KEYS.slice() : String(u.perms || '').split(',').filter(k => KEYS.includes(k)));
const has = (u, ...keys) => { const mine = permsOf(u); return keys.some(k => mine.includes(k)); };
const cleanPerms = list => (Array.isArray(list) ? KEYS.filter(k => list.includes(k)) : []).join(',');

async function init(pool, { HOURS_VIEWERS = '' }) {
  const [[{ c }]] = await pool.query(
    "SELECT COUNT(*) c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='perms'");
  if (c === 0) {
    await pool.query("ALTER TABLE users ADD COLUMN perms VARCHAR(255) NOT NULL DEFAULT '' AFTER role");
    // أول مرة بس: الصلاحيات اللي كانت بملف .env بتنتقل لصفحة المستخدمين، وبعدها بتتعدّل من هناك
    await pool.query("UPDATE users SET perms='hours_edit,hours_view,daily_edit,daily_view' WHERE role='hours'");
    const viewers = String(HOURS_VIEWERS).split(',').map(x => x.trim()).filter(Boolean);
    if (viewers.length)
      await pool.query("UPDATE users SET perms='hours_view,daily_view,daily_approve' WHERE role='supervisor' AND username IN (?)", [viewers]);
    console.log('✓ انضاف عمود الصلاحيات، وانقلت صلاحيات ساعات العمل من ملف .env');
  }
  // الأقسام اللي بيشتغل عليها المستخدم بالتقرير اليومي (أرقام مفصولة بفاصلة، فاضي = كل الأقسام)
  const [[{ s }]] = await pool.query(
    "SELECT COUNT(*) s FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='sections'");
  if (s === 0) await pool.query("ALTER TABLE users ADD COLUMN sections VARCHAR(255) NOT NULL DEFAULT '' AFTER perms");
}

module.exports = { PERMS, KEYS, permsOf, has, cleanPerms, init };
