// سجل الإنتاج اليومي — المشرف بيسجّل كم وحدة انعملت بكل مرحلة، وكم عامل وكم ساعة
{
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const r2 = n => (Math.round(n * 100) / 100).toLocaleString('en-US');
const today = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const ppuOf = o => { const t = +o.team_output || +o.rate * +o.workers; return t > 0 && o.workers > 0 ? (60 * o.workers) / t : 0; };

let me = null, ops = [], rows = [], days = 30, edit = null, pick = null;

const toast = t => { const e = $('toast'); e.textContent = t; e.style.display = 'none'; void e.offsetWidth; e.style.display = 'block'; clearTimeout(toast.t); toast.t = setTimeout(() => (e.style.display = 'none'), 2600); };
async function api(path, opts = {}) {
  const r = await fetch('api/' + path, { method: opts.method || 'GET', credentials: 'same-origin',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {}, body: opts.body ? JSON.stringify(opts.body) : undefined });
  let d = {}; try { d = await r.json(); } catch {}
  if (!r.ok) throw new Error(d.error || 'صار خطأ');
  return d;
}
const admin = () => me?.role === 'admin';

window.loadProd = async function () {
  $('plist').innerHTML = '<div class="empty">جاري التحميل…</div>';
  try {
    [me, ops, rows] = await Promise.all([api('me').then(d => d.user), api('operations').then(d => d.operations), api('production?days=' + days).then(d => d.rows)]);
    render();
  } catch (err) { $('plist').innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
};

function render() {
  if (!rows.length) { $('plist').innerHTML = '<div class="empty">لسا ما في إنتاج مسجّل بهاي الفترة.<br>اضغط «+ تسجيل إنتاج» وابدأ.</div>'; return; }
  const byDay = new Map();
  for (const r of rows) { if (!byDay.has(r.work_date)) byDay.set(r.work_date, []); byDay.get(r.work_date).push(r); }
  $('plist').innerHTML = [...byDay.entries()].map(([d, L]) => {
    const earned = L.reduce((s, r) => s + r.qty * r.ppu, 0), avail = L.reduce((s, r) => s + r.workers * r.hours * 60, 0);
    return `<section class="sbox"><h2 dir="ltr" style="text-align:end">${esc(d)}</h2>
      ${admin() ? `<p class="note" style="margin:-6px 0 10px">ساعات منتجة ${r2(earned / 60)} من ${r2(avail / 60)} ساعة عمل · الكفاءة <bdi>${Math.round((earned / (avail || 1)) * 100)}%</bdi></p>` : ''}
      <div class="tw"><table class="st"><thead><tr><th>المرحلة</th><th>أمر العمل</th><th>القسم</th><th>الكمية</th><th>العمال</th><th>الساعات</th>
        ${admin() ? '<th>ساعات منتجة</th><th>الكفاءة</th>' : ''}<th>سجّلها</th><th></th></tr></thead><tbody>
      ${L.map(r => { const e = r.qty * r.ppu, a = r.workers * r.hours * 60, mine = r.user_id === me.id;
        return `<tr><th>${esc(r.name)}${r.notes ? `<small>${esc(r.notes)}</small>` : ''}</th><td dir="ltr">${esc(r.work_order)}</td><td>${esc(r.dept)}</td>
        <td>${r2(r.qty)} <small>${esc(r.unit)}</small></td><td>${r.workers}</td><td>${r2(r.hours)}</td>
        ${admin() ? `<td>${r2(e / 60)}</td><td><b>${Math.round((e / (a || 1)) * 100)}%</b></td>` : ''}
        <td>${mine ? 'إنت' : esc(r.by_name)}</td><td>${admin() || mine ? `<button class="tab" data-e="${r.id}">تعديل</button>` : ''}</td></tr>`; }).join('')}
      </tbody></table></div></section>`;
  }).join('');
  window.labelTables?.($('plist'));
}

// ── النموذج ──
function choose(o) {
  pick = o;
  $('prSel').hidden = !o;
  $('prSel').innerHTML = o ? `✓ ${esc(o.name)} · أمر عمل ${esc(o.work_order)} · ${esc(o.dept)}${o.product ? ' · ' + esc(o.product) : ''}` : '';
  $('prPicks').innerHTML = '';
  if (o && !$('prWorkers').value) $('prWorkers').value = o.workers;
  live();
}
function findOps() {
  const q = $('prFind').value.trim().toLowerCase();
  if (!q) { $('prPicks').innerHTML = ''; return; }
  const L = ops.filter(o => String(o.work_order).toLowerCase().includes(q) || o.name.toLowerCase().includes(q) || String(o.product).toLowerCase().includes(q)).slice(0, 12);
  $('prPicks').innerHTML = L.map(o => `<button type="button" data-o="${o.id}">${esc(o.name)} <small>· أمر عمل ${esc(o.work_order)} · ${esc(o.dept)} · ${esc(o.product)}</small></button>`).join('')
    || '<div class="note">ما في مرحلة بهالاسم. لازم تنضاف المرحلة بصفحة «العمليات» أول.</div>';
}
function live() {
  const q = +$('prQty').value, w = +$('prWorkers').value, h = +$('prHours').value;
  if (!admin() || !pick || !(q > 0 && w > 0 && h > 0)) { $('prRes').innerHTML = ''; return; }
  const e = q * ppuOf(pick), a = w * h * 60;
  $('prRes').innerHTML = `ساعات منتجة <strong>${r2(e / 60)}</strong> من ${r2(a / 60)} · الكفاءة <strong>${Math.round((e / a) * 100)}%</strong>`;
}
function open(r) {
  edit = r ? r.id : null;
  $('prTitle').textContent = r ? 'تعديل تسجيل الإنتاج' : 'تسجيل إنتاج';
  $('prFind').value = ''; $('prPicks').innerHTML = '';
  $('prDate').value = r?.work_date || today(); $('prDate').max = today();
  $('prQty').value = r?.qty ?? ''; $('prWorkers').value = r?.workers ?? ''; $('prHours').value = r?.hours ?? ''; $('prNotes').value = r?.notes || '';
  $('prDel').hidden = !r;
  const o = r ? ops.find(x => x.id === r.op_id) : null;
  choose(o || null);
  if (r && !o) { $('prSel').hidden = false; $('prSel').textContent = '⚠ المرحلة الأصلية انحذفت من العمليات. اختار مرحلة لتحفظ التعديل.'; }
  $('prOver').classList.add('on');
}
$('addProd').onclick = () => open();
$('prCancel').onclick = () => $('prOver').classList.remove('on');
$('prFind').addEventListener('input', findOps);
$('prPicks').addEventListener('click', e => { const b = e.target.closest('[data-o]'); if (b) { choose(ops.find(o => o.id === +b.dataset.o)); $('prFind').value = ''; } });
for (const id of ['prQty', 'prWorkers', 'prHours']) $(id).addEventListener('input', live);
$('plist').addEventListener('click', e => { const b = e.target.closest('[data-e]'); if (b) open(rows.find(r => r.id === +b.dataset.e)); });
$('pRange').addEventListener('click', e => { const b = e.target.closest('.tab'); if (!b) return; days = +b.dataset.r;
  for (const x of $('pRange').children) x.setAttribute('aria-pressed', x === b); window.loadProd(); });

$('prForm').addEventListener('submit', async e => {
  e.preventDefault();
  if (!pick) return toast('اختار المرحلة');
  const body = { op_id: pick.id, work_date: $('prDate').value, qty: $('prQty').value, workers: $('prWorkers').value, hours: $('prHours').value, notes: $('prNotes').value };
  $('prSave').disabled = true;
  try { await api(edit ? 'production/' + edit : 'production', { method: edit ? 'PUT' : 'POST', body }); $('prOver').classList.remove('on'); toast('انحفظ ✓'); await window.loadProd(); }
  catch (err) { toast(err.message); }
  $('prSave').disabled = false;
});
$('prDel').onclick = async () => {
  if ($('prDel').dataset.sure !== '1') { $('prDel').dataset.sure = '1'; $('prDel').textContent = 'متأكد؟ اضغط مرة ثانية'; setTimeout(() => { $('prDel').dataset.sure = ''; $('prDel').textContent = 'حذف'; }, 4000); return; }
  $('prDel').dataset.sure = ''; $('prDel').textContent = 'حذف';
  try { await api('production/' + edit, { method: 'DELETE' }); $('prOver').classList.remove('on'); toast('انحذف'); await window.loadProd(); }
  catch (err) { toast(err.message); }
};
}
