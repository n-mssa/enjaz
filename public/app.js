{
const DEPTS = ['تجليد ذكور', 'تجليد إناث', 'تجاري'];
const OPT = {
  dept: DEPTS, unit: ['علبة', 'كيس'], pieces: ['قطعة', 'قطعتين'], reinf: ['مع تقوية', 'بدون تقوية'], handle: ['شبر', 'حبل عادي', 'حبل مبروم', 'حبل تربيط', 'كرفت يدوي', 'كرفت ماكينة', 'بدون يد'],
  bottom: ['عادي', 'قالب'], size: ['صغير جداً', 'صغير', 'وسط', 'كبير', 'كبير جداً'], mode: ['يدوي', 'ماكينة', 'يدوي + ماكينة'],
};
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// النقاط للوحدة = 60 دقيقة ÷ إنتاج العامل الواحد بالساعة = 60 × عدد العمال ÷ إنتاج الكل
const pts = (team, workers) => (team > 0 && workers > 0 ? Math.round((6000 * workers) / team) / 100 : null);
const teamOf = o => +o.team_output || Math.round(o.rate * o.workers * 100) / 100;

let q = '', me = null, ops = [], users = [], permList = [], sectionList = [], filter = 'الكل', person = 'all', edit = null, F = {}, view = 'ops', uEdit = null, uRole = 'supervisor';

const toast = t => { const e = $('toast'); e.textContent = t; e.style.display = 'none'; void e.offsetWidth; e.style.display = 'block'; clearTimeout(toast.t); toast.t = setTimeout(() => (e.style.display = 'none'), 2600); };
const isAdmin = () => me?.role === 'admin';
const canTouch = o => isAdmin() || o.user_id === me?.id;

async function api(path, opts = {}) {
  const r = await fetch('api/' + path, {
    method: opts.method || 'GET', credentials: 'same-origin',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = {};
  try { data = await r.json(); } catch {}
  if (r.status === 401 && path !== 'login' && path !== 'me/password') { showLogin(); throw new Error(data.error || 'لازم تسجّل دخول'); }
  if (!r.ok) throw new Error(data.error || 'صار خطأ');
  return data;
}

// ── الدخول ──
function showLogin() {
  me = null;
  $('vApp').classList.add('hidden'); $('vLogin').classList.remove('hidden');
  for (const o of document.querySelectorAll('.over')) o.classList.remove('on');
  setTimeout(() => $('lu').focus(), 50);
}
async function enterApp(user) {
  const can = k => (user.perms || []).some(p => p.startsWith(k));
  // حساب «صفحات محددة» بيروح لصفحته مباشرة
  if (user.role === 'hours') { location.href = can('hr') ? 'hr.html' : can('hours_') ? 'hours.html' : can('daily_') || !can('board_') ? 'daily.html' : 'board.html'; return; }
  if (user.role === 'machine') { location.href = 'machine.html'; return; }
  me = user;
  $('vLogin').classList.add('hidden'); $('vApp').classList.remove('hidden');
  $('who').textContent = me.full_name + ' · ' + (isAdmin() ? 'مدير النظام' : 'مشرف');
  for (const e of document.querySelectorAll('.adm')) e.classList.toggle('hidden', !isAdmin());
  // أزرار الصفحات حسب الصلاحيات المعلّمة بصفحة المستخدمين
  document.querySelector('#nav [data-v=hours]').classList.toggle('hidden', !can('hours_'));
  document.querySelector('#nav [data-v=daily]').classList.toggle('hidden', !can('daily_'));
  document.querySelector('#nav [data-v=hr]').classList.toggle('hidden', !can('hr'));
  document.querySelector('#nav [data-v=board]').classList.toggle('hidden', !can('hr') && !can('board_'));
  setView('ops');
  await loadOps();
}
$('loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  $('loginMsg').textContent = ''; $('loginBtn').disabled = true;
  try { const d = await api('login', { method: 'POST', body: { username: $('lu').value, password: $('lp').value } }); $('lp').value = ''; await enterApp(d.user); }
  catch (err) { $('loginMsg').textContent = err.message; }
  $('loginBtn').disabled = false;
});

// ── التنقل ──
function setView(v) {
  view = v;
  for (const b of $('nav').querySelectorAll('[data-v=ops],[data-v=users],[data-v=stats]')) b.setAttribute('aria-current', b.dataset.v === v);
  $('secOps').classList.toggle('hidden', v !== 'ops');
  $('secUsers').classList.toggle('hidden', v !== 'users');
  $('secStats').classList.toggle('hidden', v !== 'stats');
  $('opsBtns').classList.toggle('hidden', v !== 'ops');
  $('addFab').classList.toggle('hidden', v !== 'ops');
}
$('nav').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  const v = b.dataset.v;
  if (v === 'out') { await api('logout', { method: 'POST' }).catch(() => {}); return showLogin(); }
  if (v === 'hours') { location.href = 'hours.html'; return; }
  if (v === 'daily') { location.href = 'daily.html'; return; }
  if (v === 'hr') { location.href = 'hr.html'; return; }
  if (v === 'board') { location.href = 'board.html'; return; }
  if (v === 'audit') { location.href = 'audit.html'; return; }
  if (v === 'pw') { $('pCur').value = $('pNew').value = ''; $('pMsg').textContent = ''; $('pOver').classList.add('on'); return; }
  setView(v);
  if (v === 'users') loadUsers(); else if (v === 'stats') window.loadStats?.(); else loadOps();
});

// ── العمليات ──
async function loadOps() {
  try { ops = (await api('operations')).operations; render(); }
  catch (err) { if (me) $('list').innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
}

for (const box of document.querySelectorAll('.chips[data-f]')) {
  const k = box.dataset.f;
  box.innerHTML = OPT[k].map(v => `<button type="button" class="chip" data-v="${esc(v)}" aria-pressed="false">${esc(v)}</button>`).join('');
  box.addEventListener('click', e => {
    const b = e.target.closest('.chip'); if (!b) return; F[k] = F[k] === b.dataset.v ? '' : b.dataset.v;
    // تنبيه: أمر العمل مسجّل بوحدة تانية (نادر يكون فيه علبة وكيس مع بعض) — بس مسموح يغيّر
    if (k === 'unit' && orderInfo && orderInfo.spec.unit && F.unit && F.unit !== orderInfo.spec.unit)
      toast(`انتبه: أمر العمل ${$('wo').value.trim()} مسجّل «${orderInfo.spec.unit}». إذا فيه ${F.unit} كمان، كمّل عادي`);
    syncForm();
  });
}
function syncForm() {
  for (const box of document.querySelectorAll('.chips[data-f]')) for (const b of box.children) b.setAttribute('aria-pressed', F[box.dataset.f] === b.dataset.v);
  $('bag').style.display = F.unit === 'كيس' ? 'block' : 'none';
  const u = F.unit || 'قطعة';
  const t = parseFloat($('team').value), w = parseInt($('workers').value);
  const r = t > 0 && w > 0 ? Math.round((t / w) * 100) / 100 : 0, p = pts(t, w);
  const html = !isAdmin() ? '' : p ? `العامل الواحد = <strong>${r}</strong> ${esc(u)} بالساعة · كل ${esc(u)} = <strong>${p}</strong> نقطة` : 'عبّي عدد العمال وإنتاجهم بالساعة';
  if ($('res').innerHTML !== html) $('res').innerHTML = html;
}
// أول ما يعبّي الخانة الحمرا، بيروح اللون الأحمر عنها
const unmark = e => { const f = e.target.closest('#form .f.bad'); if (f) f.classList.remove('bad'); };
$('form').addEventListener('input', unmark); $('form').addEventListener('click', e => { if (e.target.closest('.chip,[data-st]')) unmark(e); });
$('team').addEventListener('input', syncForm); $('workers').addEventListener('input', syncForm);
for (const b of document.querySelectorAll('[data-st]')) b.addEventListener('click', () => {
  const i = $(b.dataset.st), min = 0;
  const v = Math.max(min, (parseFloat(i.value) || 0) + +b.dataset.d); i.value = v || ''; syncForm();
});

let orderInfo = null;
// رقم أمر عمل معروف: المنتج والتصنيف والمقاس وتفاصيل الكيس بيتعبّوا لحالهم (كل عملية جديدة لنفس الأمر بتاخدهم)
async function fillFromOrder() {
  const wo = $('wo').value.trim();
  orderInfo = null; $('woHint').textContent = '';
  if (!wo) return;
  let o; try { o = await api('orders/' + encodeURIComponent(wo)); } catch { return; }
  if (wo !== $('wo').value.trim() || !o.found) return;
  orderInfo = o;
  if (edit) return; // التعديل: ما بنغيّر اشي، بس بنعرف الوحدة للتنبيه
  if (!$('product').value.trim() && o.product_ops) $('product').value = o.product_ops;
  for (const k of ['unit', 'size', 'pieces', 'reinf', 'bottom', 'handle']) if (o.spec[k]) F[k] = o.spec[k];
  $('woHint').textContent = o.units.length > 1 ? `✓ تعبّت من أمر العمل. انتبه: هاد الأمر فيه ${o.units.join(' و')}، اختار الصح` : '✓ تعبّت من أمر العمل، وبتقدر تغيّرها';
  syncForm();
}
$('wo').addEventListener('change', fillFromOrder);

function openForm(op) {
  edit = op ? op.id : null; orderInfo = null; $('woHint').textContent = '';
  // نوع يد قديم (حبل، إيد كرفت) ما بيطلع بالخيارات الجديدة: بينطلب اختيار نوع جديد عند التعديل
  F = { dept: op?.dept || (DEPTS.includes(filter) ? filter : ''), unit: op?.unit || '', pieces: op?.pieces || '', reinf: op?.reinf || '', handle: OPT.handle.includes(op?.handle) ? op.handle : '', bottom: op?.bottom || '', size: OPT.size.includes(op?.size) ? op.size : '', mode: op?.mode || '' };
  { const t = new Date(); t.setMinutes(t.getMinutes() - t.getTimezoneOffset()); $('opDate').max = t.toISOString().slice(0, 10); $('opDate').value = op?.op_date || $('opDate').max; }
  $('wo').value = op?.work_order || ''; $('name').value = op?.name || ''; $('product').value = op?.product || ''; $('notes').value = op?.notes || '';
  $('team').value = op ? teamOf(op) : ''; $('workers').value = op?.workers || '';
  $('pQty').value = op?.prod_qty ?? ''; $('pHours').value = op?.prod_hours ?? '';
  $('names').innerHTML = [...new Set(ops.map(o => o.name))].sort().map(n => `<option value="${esc(n)}">`).join('');
  $('ftitle').textContent = op ? 'تعديل العملية' : 'عملية جديدة';
  $('delBtn').hidden = !op;
  for (const f of document.querySelectorAll('.f.bad')) f.classList.remove('bad');
  syncForm(); $('over').classList.add('on'); $('over').scrollTop = 0;
  if (op) fillFromOrder();
}
const closeForm = () => $('over').classList.remove('on');
window.openOpForm = openForm; // صفحة التحليلات بتفتح نفس النموذج
$('addTop').onclick = $('addFab').onclick = () => openForm();
$('cancel').onclick = closeForm;

$('form').addEventListener('submit', async e => {
  e.preventDefault();
  const team = parseFloat($('team').value) || 0, workers = parseInt($('workers').value) || 0;
  const opDate = $('opDate').value;
  const name = $('name').value.trim(), wo = $('wo').value.trim(), product = $('product').value.trim(), bag = F.unit === 'كيس';
  const bad = { wo: !wo, date: !opDate, product: !product, dept: !F.dept, name: !name, unit: !F.unit, pieces: bag && !F.pieces, reinf: bag && !F.reinf, handle: bag && !F.handle, bottom: bag && !F.bottom,
    size: !F.size, mode: !F.mode, workers: !(workers >= 1), team: !(team > 0) };
  const pq = $('pQty').value.trim(), ph = $('pHours').value.trim();
  bad.prod = (!!pq !== !!ph) || (pq && !(+pq > 0)) || (ph && !(+ph > 0 && +ph <= 24));
  let first = null;
  for (const f of document.querySelectorAll('#form [data-k]')) { const b = bad[f.dataset.k]; f.classList.toggle('bad', b); if (b && !first) first = f; }
  if (first) { first.scrollIntoView({ behavior: 'smooth', block: 'center' }); const n = Object.values(bad).filter(Boolean).length; toast(n > 1 ? `في ${n} خانات ناقصة، معلّمة بالأحمر` : 'في خانة ناقصة، معلّمة بالأحمر'); return; }
  const body = { ...F, op_date: opDate, work_order: wo, name, product, team_output: team, workers, notes: $('notes').value, prod_qty: pq, prod_hours: ph };
  $('saveBtn').disabled = true;
  try {
    await api(edit ? 'operations/' + edit : 'operations', { method: edit ? 'PUT' : 'POST', body });
    closeForm(); toast('انحفظت ✓'); await loadOps(); if (view === 'stats') window.loadStats?.();
  } catch (err) { toast(err.message); }
  $('saveBtn').disabled = false;
});

$('delBtn').onclick = () => { const o = ops.find(x => x.id === edit); $('confTxt').textContent = `رح تنحذف «${o?.name || ''}» من القائمة.`; $('conf').classList.add('on'); };
$('noDel').onclick = () => $('conf').classList.remove('on');
$('yesDel').onclick = async () => {
  try { await api('operations/' + edit, { method: 'DELETE' }); toast('انحذفت'); closeForm(); await loadOps(); if (view === 'stats') window.loadStats?.(); }
  catch (err) { toast(err.message); }
  $('conf').classList.remove('on');
};

function render() {
  const pool = ops.filter(o => person === 'all' || o.user_id === +person);
  const counts = { 'الكل': pool.length }; for (const d of DEPTS) counts[d] = pool.filter(o => o.dept === d).length;
  $('tabs').innerHTML = ['الكل', ...DEPTS].map(t => `<button class="tab" data-t="${esc(t)}" aria-pressed="${t === filter}">${esc(t)}<b>${counts[t]}</b></button>`).join('');
  const ppl = [...new Map(ops.map(o => [o.user_id, o.by_name])).entries()];
  $('people').classList.toggle('hidden', ppl.length < 2);
  $('people').innerHTML = `<button class="tab" data-p="all" aria-pressed="${person === 'all'}">كل المشرفين<b>${ops.length}</b></button>` +
    ppl.map(([id, n]) => `<button class="tab" data-p="${id}" aria-pressed="${person === String(id)}">${esc(n)}<b>${ops.filter(o => o.user_id === id).length}</b></button>`).join('');
  $('sub').textContent = isAdmin() ? `${ops.length} عملية مسجّلة · الهدف اليومي 480 نقطة (8 ساعات صافي)` : `${ops.length} عملية مسجّلة`;
  const qq = q.trim().toLowerCase();
  const list = pool.filter(o => (filter === 'الكل' || o.dept === filter) && (!qq || String(o.work_order).toLowerCase().includes(qq) || o.name.toLowerCase().includes(qq)));
  if (!list.length) { $('list').innerHTML = qq ? `<div class="empty">ما في نتائج لـ «${esc(q.trim())}».</div>` : `<div class="empty">لسا ما في مراحل مسجّلة${filter !== 'الكل' ? ' بهاد القسم' : ''}.<br>اضغط «+ إضافة عملية» وابدأ.</div>`; return; }
  $('list').innerHTML = list.map((o, i) => {
    const tags = [o.product, o.size, o.mode, o.pieces, o.reinf, o.handle, o.bottom].filter(Boolean).map(t => `<span class="tag">${esc(t)}</span>`).join('');
    const p = pts(teamOf(o), o.workers), mine = o.user_id === me.id;
    return `<button class="card" style="--i:${Math.min(i, 12)}" data-id="${o.id}"><div><div class="dept">${esc(o.dept)}${o.work_order ? `<span class="wo">رقم أمر العمل ${esc(o.work_order)}</span>` : ''}</div><h3>${esc(o.name)}</h3></div>
      ${tags ? `<div class="tags">${tags}</div>` : ''}
      ${isAdmin() ? `<div class="pts"><strong>${p ?? '—'}</strong><span>نقطة لكل ${esc(o.unit)}</span></div>` : ''}
      <div class="meta"><span>${esc(o.workers)} عامل · ${esc(teamOf(o))} ${esc(o.unit)} بالساعة للكل</span><span>العامل الواحد: ${esc(o.rate)} ${esc(o.unit)} بالساعة</span></div>
      <div class="by"><span dir="ltr">${esc(o.op_date || '')}</span> · ${mine ? 'أضفتها إنت' : 'أضافها: ' + esc(o.by_name)}${canTouch(o) ? '' : ' · <span class="lock">للعرض فقط</span>'}</div></button>`;
  }).join('');
}
$('q').addEventListener('input', e => { q = e.target.value; render(); });
$('tabs').addEventListener('click', e => { const b = e.target.closest('.tab'); if (b) { filter = b.dataset.t; render(); } });
$('people').addEventListener('click', e => { const b = e.target.closest('.tab'); if (b) { person = b.dataset.p; render(); } });
$('list').addEventListener('click', e => {
  const c = e.target.closest('.card'); if (!c) return;
  const o = ops.find(x => x.id === +c.dataset.id); if (!o) return;
  if (!canTouch(o)) return toast('بس المدير أو صاحب العملية بيقدر يعدّلها');
  openForm(o);
});

// ── المستخدمين (للمدير) ──
async function loadUsers() {
  try { const d = await api('users'); users = d.users; permList = d.perms; sectionList = d.sections; renderUsers(); }
  catch (err) { $('ulist').innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
}
function renderUsers() {
  $('ulist').innerHTML = users.map((u, i) => `<div class="ucard" style="--i:${i}"><div>
      <h3>${esc(u.full_name)} <span class="badge ${u.role === 'admin' ? 'ad' : ''}">${{ admin: 'مدير', hours: 'صفحات محددة', machine: 'نموذج قسم بس' }[u.role] || 'مشرف'}</span>${u.active ? '' : ' <span class="badge off">موقوف</span>'}</h3>
      <div class="meta"><span dir="ltr">${esc(u.username)}</span>${u.role === 'hours' || u.role === 'machine' ? '' : `<span>${u.ops_count} عملية</span>`}</div>
      ${u.role === 'machine' ? `<div class="meta"><span class="tag">${esc(sectionList.find(x => u.sections.includes(x.id))?.name || '')}</span>${u.machine ? `<span class="tag">${u.machine === '*' ? 'كل الماكينات' : esc(u.machine)}</span>` : ''}${u.perms.includes('hours_edit') ? '<span class="tag">ساعات العمل</span>' : ''}${u.perms.includes('daily_view') ? '<span class="tag">يشوف تقارير قسمه</span>' : ''}</div>` : u.role === 'admin' ? '' : `<div class="meta">${permList.filter(p => u.perms.includes(p.key)).map(p => `<span class="tag">${esc(p.label)}</span>`).join('') || '<span>بدون صفحات إضافية</span>'}</div>`}</div>
    <div class="ubtns"><button data-a="edit" data-id="${u.id}">تعديل</button>${u.id === me.id ? '' : `<button data-a="toggle" data-id="${u.id}">${u.active ? 'إيقاف' : 'تفعيل'}</button>`}</div></div>`).join('');
}
function setRole(r) {
  uRole = r; for (const b of $('uRole').children) b.setAttribute('aria-pressed', b.dataset.r === r);
  $('uPermsF').classList.toggle('hidden', r === 'admin' || r === 'machine'); // المدير عنده كل الصفحات
  $('uFormF').classList.toggle('hidden', r !== 'machine'); // حساب نموذج: قسم واحد (وبسراج ماكينة وحدة)
  machVis();
}
// مربعات الصلاحيات والأقسام
function renderPermBoxes(u) {
  $('uPerms').innerHTML = permList.map(p => `<label class="tick"><input type="checkbox" value="${p.key}" ${(u ? u.perms.includes(p.key) : p.key === 'daily_view') ? 'checked' : ''}><span>${esc(p.label)}</span></label>`).join('');
  $('uSecs').innerHTML = sectionList.filter(s => s.active).map(s => `<label class="tick"><input type="checkbox" value="${s.id}" ${u?.sections.includes(s.id) ? 'checked' : ''}><span>${esc(s.name)}</span></label>`).join('');
}
const ticked = box => [...$(box).querySelectorAll('input:checked')].map(i => i.value);
let machineMap = {}; // { القسم: [الماكينات] }
function machVis() {
  const list = machineMap[sectionList.find(s => s.id === +$('uSec1').value)?.name];
  $('uMachF').classList.toggle('hidden', !list);
  if (!list) return;
  const cur = $('uMach').value || $('uMach').dataset.cur || '';
  $('uMach').innerHTML = '<option value="">اختار الماكينة…</option><option value="*">كل ماكينات القسم (بيختار الماكينة بالنموذج)</option>' + list.map(m => `<option>${esc(m)}</option>`).join('');
  $('uMach').value = cur === '*' || list.includes(cur) ? cur : '';
}
$('uSec1').onchange = () => { $('uMach').value = ''; $('uMach').dataset.cur = ''; machVis(); };
$('uRole').addEventListener('click', e => { const b = e.target.closest('[data-r]'); if (b) setRole(b.dataset.r); });
function openUser(u) {
  uEdit = u ? u.id : null;
  $('uTitle').textContent = u ? 'تعديل ' + u.full_name : 'مستخدم جديد';
  $('uName').value = u?.full_name || ''; $('uUser').value = u?.username || ''; $('uPass').value = '';
  $('uUserF').classList.toggle('hidden', !!u);
  $('uPassL').textContent = u ? 'كلمة سر جديدة (اتركها فاضية إذا ما بدك تغيّرها)' : 'كلمة السر';
  $('uRole').parentElement.classList.toggle('hidden', !!u && u.id === me.id);
  renderPermBoxes(u); setRole(u?.role || 'supervisor'); $('uMsg').textContent = '';
  $('uSec1').innerHTML = '<option value="">اختار القسم…</option>' + sectionList.filter(s => s.active).map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join('');
  $('uSec1').value = u?.role === 'machine' ? String(u.sections[0] || '') : ''; machVis();
  $('uHoursOk').checked = u?.role === 'machine' && u.perms.includes('hours_edit');
  $('uDailyOk').checked = u?.role === 'machine' && u.perms.includes('daily_view');
  $('uMach').innerHTML = ''; $('uMach').dataset.cur = u?.machine || '';
  api('daily/machines').then(m => { machineMap = m; machVis(); }).catch(() => {});
  $('uOver').classList.add('on');
}
$('addUser').onclick = () => openUser();
$('uCancel').onclick = () => $('uOver').classList.remove('on');
$('ulist').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  const u = users.find(x => x.id === +b.dataset.id); if (!u) return;
  if (b.dataset.a === 'edit') return openUser(u);
  try { await api('users/' + u.id, { method: 'PUT', body: { active: !u.active } }); toast(u.active ? 'انوقف الحساب' : 'انفعّل الحساب'); loadUsers(); }
  catch (err) { toast(err.message); }
});
$('uForm').addEventListener('submit', async e => {
  e.preventDefault(); $('uMsg').textContent = '';
  const body = { full_name: $('uName').value, role: uRole, perms: ticked('uPerms'), sections: ticked('uSecs').map(Number) };
  if (uRole === 'machine') { body.sections = $('uSec1').value ? [+$('uSec1').value] : []; body.machine = $('uMach').value; body.perms = [...($('uHoursOk').checked ? ['hours_edit'] : []), ...($('uDailyOk').checked ? ['daily_view'] : [])]; }
  if ($('uPass').value) body.password = $('uPass').value;
  if (!uEdit) { body.username = $('uUser').value; body.password = $('uPass').value; }
  if (uEdit === me.id) delete body.role;
  try {
    await api(uEdit ? 'users/' + uEdit : 'users', { method: uEdit ? 'PUT' : 'POST', body });
    $('uOver').classList.remove('on'); toast('انحفظ ✓');
    if (uEdit === me.id) { me.full_name = body.full_name.trim(); $('who').textContent = me.full_name + ' · مدير النظام'; }
    loadUsers();
  } catch (err) { $('uMsg').textContent = err.message; }
});

// ── كلمة السر ──
$('pCancel').onclick = () => $('pOver').classList.remove('on');
$('pForm').addEventListener('submit', async e => {
  e.preventDefault(); $('pMsg').textContent = '';
  try { await api('me/password', { method: 'POST', body: { current: $('pCur').value, next: $('pNew').value } }); $('pOver').classList.remove('on'); toast('تغيّرت كلمة السر ✓'); }
  catch (err) { $('pMsg').textContent = err.message; }
});

// الضغط برّا النافذة بيسكّرها (نفس زر الإلغاء/الإغلاق تبعها). لازم الضغطة تبلش وتخلص برّا، عشان تحديد نص يطلع لبرّا ما يسكّرها.
let downOn = null;
document.addEventListener('mousedown', e => { downOn = e.target; });
document.addEventListener('click', e => {
  const o = e.target;
  if (!o.classList?.contains('over') || !o.classList.contains('on') || downOn !== o) return;
  const btn = o.querySelector('#cancel,[id$="Cancel"],[id$="Close"],#cNo,#noDel');
  if (btn) btn.click(); else o.classList.remove('on');
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') { $('conf').classList.remove('on'); for (const o of document.querySelectorAll('.over')) o.classList.remove('on'); } });

api('me').then(d => enterApp(d.user)).catch(() => showLogin());
}
