// صفحة التحليلات (للمدير بس) — قراءة فقط، ما بتعدّل ولا بتحذف أي إشي
// بتحسب كل الأرقام من العمليات المسجّلة (قياسات الإنتاجية)، ومن سجل الإنتاج اليومي إذا موجود
{
const DEPTS = ['تجليد ذكور', 'تجليد إناث', 'تجاري'];
const TARGET = 480; // الهدف اليومي بالنقاط (8 ساعات صافي)
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const r2 = n => (n == null || !isFinite(n) ? '—' : (Math.round(n * 100) / 100).toLocaleString('en-US'));
const r0 = n => (n == null || !isFinite(n) ? '—' : Math.round(n).toLocaleString('en-US'));
const pct = n => (n == null || !isFinite(n) ? '—' : Math.round(n * 100) + '%');
const avg = a => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
const med = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const day = d => (d ? new Date(d).toISOString().slice(0, 10) : '—');
// نفس اسم المرحلة حتى لو انكتب بفرق بسيط (مسافات، همزات، تاء مربوطة)
const norm = s => String(s || '').replace(/ـ/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
  .replace(/\s*-\s*/g, ' - ').replace(/\s+/g, ' ').trim().toLowerCase();

// كل قياس: النقاط للوحدة = 60 × عدد العمال ÷ إنتاج الكل بالساعة
function enrich(o) {
  const team = +o.team_output || (+o.rate * +o.workers);
  const perWorker = o.workers > 0 ? team / o.workers : 0;
  return { ...o, team, perWorker, ppu: team > 0 && o.workers > 0 ? (60 * o.workers) / team : null, cap: perWorker * 8 };
}

// على الموبايل الجداول بتصير كروت: كل خانة بتاخد اسم عمودها
window.labelTables = root => { for (const t of root.querySelectorAll('table.st')) {
  const h = [...t.querySelectorAll(':scope>thead th')].map(x => x.textContent.trim());
  for (const tr of t.querySelectorAll(':scope>tbody>tr')) [...tr.children].forEach((c, i) => { if (!c.colSpan || c.colSpan === 1) c.dataset.l = h[i] || ''; });
} };
let S = { ops: [], log: null, dept: 'الكل', range: 'all', sort: 'count', q: '', open: null, logOn: false };

async function get(path) {
  const r = await fetch('api/' + path, { credentials: 'same-origin' });
  let d = {}; try { d = await r.json(); } catch {}
  if (!r.ok) throw new Error(d.error || 'صار خطأ');
  return d;
}

window.loadStats = async function () {
  $('stBody').innerHTML = '<div class="empty">جاري الحساب…</div>';
  try {
    S.ops = (await get('operations')).operations.map(enrich).filter(o => o.ppu);
    // سجل الإنتاج اليومي اختياري: إذا السيرفر ما فيه هالخاصية، الصفحة بتشتغل بدونه
    try { S.log = (await get('stats/production')).rows; S.logOn = true; } catch { S.log = null; S.logOn = false; }
    draw();
  } catch (err) { $('stBody').innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
};

function inRange(d) {
  if (S.range === 'all') return true;
  return Date.now() - new Date(d).getTime() <= +S.range * 864e5;
}

function stageGroups(list) {
  const m = new Map();
  for (const o of list) {
    const k = norm(o.name) + '|' + o.unit;
    if (!m.has(k)) m.set(k, { key: k, names: new Map(), unit: o.unit, items: [] });
    const g = m.get(k); g.items.push(o); g.names.set(o.name, (g.names.get(o.name) || 0) + 1);
  }
  return [...m.values()].map(g => {
    const p = g.items.map(o => o.ppu), w = g.items.map(o => o.perWorker);
    const a = avg(p);
    return {
      ...g, name: [...g.names.entries()].sort((x, y) => y[1] - x[1])[0][0],
      n: p.length, min: Math.min(...p), max: Math.max(...p), avg: a, med: med(p),
      spread: p.length > 1 ? (Math.max(...p) - Math.min(...p)) / a : 0,
      wAvg: avg(w), capAvg: avg(g.items.map(o => o.cap)),
      wos: new Set(g.items.map(o => o.work_order).filter(Boolean)).size,
      depts: [...new Set(g.items.map(o => o.dept))],
      last: g.items.reduce((x, o) => (o.op_date > x ? o.op_date : x), ''),
    };
  });
}

function tile(label, value, note) {
  return `<div class="kpi"><span>${esc(label)}</span><strong>${value}</strong>${note ? `<small>${note}</small>` : ''}</div>`;
}

function bar(frac, label) {
  const f = Math.max(0, Math.min(1, frac || 0));
  return `<span class="hbar" title="${esc(label || '')}"><i style="inline-size:${(f * 100).toFixed(1)}%"></i></span>`;
}

// شريط المدى: من أقل لأعلى نقاط، والنقطة = المتوسط (المقياس مشترك لكل الجدول)
function range(g, top) {
  const s = v => ((v / top) * 100).toFixed(1) + '%';
  return `<span class="rng" title="أقل ${r2(g.min)} · متوسط ${r2(g.avg)} · أعلى ${r2(g.max)}">
    <i class="rl" style="inset-inline-start:${s(g.min)};inline-size:calc(${s(g.max)} - ${s(g.min)})"></i><b style="inset-inline-start:${s(g.avg)}"></b></span>`;
}

function draw() {
  const all = S.ops.filter(o => inRange(o.op_date || o.created_at));
  const list = all.filter(o => S.dept === 'الكل' || o.dept === S.dept);
  const ppu = list.map(o => o.ppu);
  const groups = stageGroups(list);
  const wos = new Set(list.map(o => o.work_order).filter(Boolean));
  const machine = list.filter(o => o.mode && o.mode !== 'يدوي').length;
  const wild = groups.filter(g => g.n > 1 && g.spread > 0.5);

  // ── أرقام سريعة ──
  let h = `<div class="kpis">
    ${tile('قياسات مسجّلة', r0(list.length), S.dept === 'الكل' ? '' : `${pct(list.length / (all.length || 1))} من كل الأقسام`)}
    ${tile('مراحل مختلفة', r0(groups.length), `${r0(groups.filter(g => g.n > 1).length)} منها انقاست أكثر من مرة`)}
    ${tile('أوامر عمل', r0(wos.size), wos.size ? `بمعدل ${r2(list.length / wos.size)} مرحلة للأمر` : '')}
    ${tile('متوسط النقاط للوحدة', r2(avg(ppu)), `الوسيط ${r2(med(ppu))} · من ${r2(Math.min(...ppu))} لـ ${r2(Math.max(...ppu))}`)}
    ${tile('العامل الواحد باليوم', r0(avg(list.map(o => o.cap))) + ' <small>وحدة</small>', `متوسط اللي بيقدر يخلّصه بـ ${TARGET} نقطة`)}
    ${tile('ماكينة أو يدوي+ماكينة', pct(machine / (list.length || 1)), `${r0(machine)} من ${r0(list.length)} قياس`)}
  </div>`;

  // ── مقارنة الأقسام ──
  if (S.dept === 'الكل') {
    const rows = DEPTS.map(d => {
      const L = all.filter(o => o.dept === d), p = L.map(o => o.ppu);
      return { d, L, p, n: L.length, wos: new Set(L.map(o => o.work_order).filter(Boolean)).size, st: new Set(L.map(o => norm(o.name))).size,
        workers: avg(L.map(o => o.workers)), a: avg(p), min: p.length ? Math.min(...p) : null, max: p.length ? Math.max(...p) : null,
        cap: avg(L.map(o => o.cap)), mach: L.length ? L.filter(o => o.mode && o.mode !== 'يدوي').length / L.length : null };
    });
    const maxN = Math.max(1, ...rows.map(r => r.n));
    h += `<section class="sbox"><h2>مقارنة الأقسام</h2>
      <div class="tw"><table class="st"><thead><tr><th>القسم</th><th>القياسات</th><th>الحصة</th><th>أوامر عمل</th><th>مراحل</th><th>متوسط العمال</th>
      <th>متوسط النقاط للوحدة</th><th>أقل</th><th>أعلى</th><th>العامل باليوم</th><th>ماكينة</th></tr></thead><tbody>
      ${rows.map(r => `<tr><th>${esc(r.d)}</th><td>${r0(r.n)} ${bar(r.n / maxN)}</td><td>${pct(r.n / (all.length || 1))}</td><td>${r0(r.wos)}</td><td>${r0(r.st)}</td>
        <td>${r2(r.workers)}</td><td><b>${r2(r.a)}</b></td><td>${r2(r.min)}</td><td>${r2(r.max)}</td><td>${r0(r.cap)}</td><td>${pct(r.mach)}</td></tr>`).join('')}
      </tbody></table></div>
      <p class="note">«العامل باليوم» = كم وحدة بيخلّص العامل الواحد بـ ${TARGET} نقطة (8 ساعات صافي)، بالمتوسط على كل مراحل القسم.</p></section>`;
  }

  // ── الإنتاج الفعلي (من سجل الإنتاج اليومي) ──
  h += S.logOn ? drawLog() : `<section class="sbox muted"><h2>الإنتاج الفعلي والساعات المنتجة</h2>
    <p>النظام لحد هلأ بيسجّل <b>سرعة</b> كل مرحلة (كم وحدة بالساعة)، بس ما بيسجّل <b>كم وحدة انعملت فعلياً</b> بكل يوم ولا كم ساعة اشتغلوا.
    عشان هيك ما في أرقام عن إنتاج كل قسم أو نسبة الإنجاز من ${TARGET} نقطة.</p></section>`;

  // ── المراحل: كل مرة انقاست فيها ──
  const qq = norm(S.q);
  let G = groups.filter(g => !qq || norm(g.name).includes(qq) || g.items.some(o => String(o.work_order).includes(S.q.trim())));
  const sorters = { count: (a, b) => b.n - a.n || b.avg - a.avg, spread: (a, b) => b.spread - a.spread, slow: (a, b) => b.avg - a.avg, fast: (a, b) => a.avg - b.avg };
  G.sort(sorters[S.sort]);
  const top = Math.max(0.01, ...G.map(g => g.max)) * 1.05;
  h += `<section class="sbox"><h2>المراحل: كل مرة انقاست فيها</h2>
    <div class="row stbar"><input type="text" id="stQ" placeholder="ابحث باسم المرحلة أو رقم أمر العمل…" value="${esc(S.q)}" autocomplete="off">
      <div class="tabs" id="stSort">${[['count', 'الأكثر تكرار'], ['spread', 'الأكثر تفاوت'], ['slow', 'الأبطأ'], ['fast', 'الأسرع']]
        .map(([k, t]) => `<button class="tab" data-s="${k}" aria-pressed="${S.sort === k}">${t}</button>`).join('')}</div></div>
    ${wild.length ? `<p class="hint">⚠ ${wild.length} مراحل الفرق بين أسرع وأبطأ قياس فيها أكثر من 50%. غالباً الظروف مختلفة (مقاس، منتج، عمال) أو في قياس بحاجة مراجعة.</p>` : ''}
    <div class="tw"><table class="st" id="stTbl"><thead><tr><th>المرحلة</th><th>مرات</th><th>أوامر عمل</th><th>أقل</th><th>متوسط</th><th>أعلى</th><th>التفاوت</th>
      <th class="rngh">المدى (نقاط للوحدة)</th><th>العامل بالساعة</th><th>العامل باليوم</th></tr></thead><tbody>
    ${G.map(g => `<tr class="grow${S.open === g.key ? ' on' : ''}" data-k="${esc(g.key)}" tabindex="0"><th>${esc(g.name)} <small>${esc(g.unit)}${S.dept === 'الكل' ? ' · ' + esc(g.depts.join('، ')) : ''}</small></th>
      <td>${g.n}</td><td>${g.wos}</td><td>${r2(g.min)}</td><td><b>${r2(g.avg)}</b></td><td>${r2(g.max)}</td>
      <td>${g.n > 1 ? `<span class="${g.spread > 0.5 ? 'warn' : ''}">${pct(g.spread)}</span>` : '<small>قياس واحد</small>'}</td>
      <td>${range(g, top)}</td><td>${r2(g.wAvg)}</td><td>${r0(g.capAvg)}</td></tr>
      ${S.open === g.key ? `<tr class="det"><td colspan="10">${detail(g)}</td></tr>` : ''}`).join('') || '<tr><td colspan="10" class="empty">ما في نتائج.</td></tr>'}
    </tbody></table></div>
    <p class="note">النقاط للوحدة = دقائق شغل لكل وحدة. أقل = أسرع. «التفاوت» = (أعلى − أقل) ÷ المتوسط. اضغط على أي مرحلة لتشوف كل القياسات تبعتها.</p></section>`;

  // ── المشرفين ──
  const ppl = new Map();
  for (const o of list) { if (!ppl.has(o.user_id)) ppl.set(o.user_id, { name: o.by_name, items: [] }); ppl.get(o.user_id).items.push(o); }
  const P = [...ppl.values()].sort((a, b) => b.items.length - a.items.length);
  h += `<section class="sbox"><h2>المشرفين</h2><div class="tw"><table class="st"><thead><tr><th>المشرف</th><th>قياسات</th><th>الحصة</th><th>أوامر عمل</th><th>الأقسام</th><th>آخر إدخال</th></tr></thead><tbody>
    ${P.map(p => `<tr><th>${esc(p.name)}</th><td>${p.items.length} ${bar(p.items.length / (P[0]?.items.length || 1))}</td><td>${pct(p.items.length / (list.length || 1))}</td>
      <td>${new Set(p.items.map(o => o.work_order).filter(Boolean)).size}</td><td>${esc([...new Set(p.items.map(o => o.dept))].join('، '))}</td>
      <td dir="ltr">${day(p.items.reduce((x, o) => (o.created_at > x ? o.created_at : x), ''))}</td></tr>`).join('')}
    </tbody></table></div></section>`;

  $('stBody').innerHTML = list.length || S.logOn ? h : '<div class="empty">ما في بيانات بهاي الفترة.</div>';
  // تفاصيل المرحلة بتنعرض بعرض الشاشة الظاهر، بشريط تمرير خاص فيها، عشان ما توسّع الجدول الكبير
  window.labelTables($('stBody'));
  const tw = $('stTbl')?.parentElement; if (tw) tw.style.setProperty('--tw', tw.clientWidth - 24 + 'px');
  const qi = $('stQ'); if (qi && S.focusQ) { qi.focus(); qi.setSelectionRange(qi.value.length, qi.value.length); S.focusQ = false; }
}

function detail(g) {
  const items = [...g.items].sort((a, b) => a.ppu - b.ppu);
  // الترتيب: الأهم أول (من اليمين) — النقاط والملاحظات جنب أمر العمل
  return `<div class="dw"><table class="st inner"><thead><tr><th>التاريخ</th><th>رقم أمر العمل</th><th>نقاط للوحدة</th><th>عن المتوسط</th><th>ملاحظات</th><th>المنتج</th><th>المقاس</th><th>يدوي/ماكينة</th><th>العمال</th><th>الكل بالساعة</th><th>العامل بالساعة</th><th>أضافها</th></tr></thead><tbody>
    ${items.map((o, i) => { const d = (o.ppu - g.avg) / g.avg; return `<tr class="orow" data-id="${o.id}" tabindex="0" title="اضغط لفتح النموذج كامل"><td dir="ltr">${esc(o.op_date)}</td><td dir="ltr">${esc(o.work_order)}</td>
      <td><b>${r2(o.ppu)}</b>${g.n > 1 && i === 0 ? ' <small class="tagg">الأسرع</small>' : ''}${g.n > 1 && i === items.length - 1 ? ' <small class="tagw">الأبطأ</small>' : ''}</td>
      <td dir="ltr">${g.n > 1 ? (d > 0 ? '+' : '') + Math.round(d * 100) + '%' : '—'}</td>
      <td class="ncol">${o.notes ? esc(o.notes) : '<small>—</small>'}</td><td>${esc(o.product)}</td><td>${esc(o.size)}</td><td>${esc(o.mode)}</td>
      <td>${o.workers}</td><td>${r2(o.team)}</td><td>${r2(o.perWorker)}</td><td>${esc(o.by_name)}</td></tr>`; }).join('')}
  </tbody></table></div>`;
}

// ── سجل الإنتاج اليومي (بيظهر بس لما السيرفر يكون فيه الجدول الجديد) ──
function drawLog() {
  const rows = S.log.filter(r => inRange(r.work_date) && (S.dept === 'الكل' || r.dept === S.dept));
  if (!rows.length) return `<section class="sbox muted"><h2>الإنتاج الفعلي والساعات المنتجة</h2><p>لسا ما في إنتاج مسجّل بهاي الفترة. بيظهر هون لما المشرف يعبّي خانتي «الكمية الكلية» و«عدد الساعات» بنموذج العملية.</p></section>`;
  // النقاط المكتسبة = الكمية × نقاط الوحدة · المتاح = العمال × الساعات × 60
  const by = new Map();
  for (const r of rows) {
    const k = S.dept === 'الكل' ? r.dept : r.work_date;
    if (!by.has(k)) by.set(k, { k, qty: 0, earned: 0, avail: 0, wd: 0, days: new Set() });
    const b = by.get(k); b.qty += +r.qty; b.earned += +r.qty * +r.ppu; b.avail += +r.workers * +r.hours * 60; b.wd += +r.workers * +r.hours / 8; b.days.add(r.work_date);
  }
  const tot = rows.reduce((t, r) => ({ qty: t.qty + +r.qty, earned: t.earned + r.qty * r.ppu, avail: t.avail + r.workers * r.hours * 60 }), { qty: 0, earned: 0, avail: 0 });
  const B = [...by.values()].sort((a, b) => (S.dept === 'الكل' ? DEPTS.indexOf(a.k) - DEPTS.indexOf(b.k) : b.k.localeCompare(a.k)));
  const days = new Set(rows.map(r => r.work_date)).size;
  return `<section class="sbox"><h2>الإنتاج الفعلي والساعات المنتجة</h2>
    <div class="kpis">${tile('وحدات انعملت', r0(tot.qty), `على ${days} يوم`)}${tile('ساعات منتجة', r0(tot.earned / 60), `من ${r0(tot.avail / 60)} ساعة عمل مسجّلة`)}
      ${tile('الكفاءة', pct(tot.earned / (tot.avail || 1)), 'النقاط المكتسبة ÷ دقائق العمل')}${tile('نقاط للعامل باليوم', r0(tot.earned / ((tot.avail / 60 / 8) || 1)), `الهدف ${TARGET}`)}</div>
    <div class="tw"><table class="st"><thead><tr><th>${S.dept === 'الكل' ? 'القسم' : 'اليوم'}</th><th>وحدات</th><th>ساعات منتجة</th><th>ساعات عمل</th><th>نقاط للعامل باليوم</th><th>من الهدف ${TARGET}</th></tr></thead><tbody>
    ${B.map(b => { const pw = b.earned / (b.wd || 1); return `<tr><th${S.dept === 'الكل' ? '' : ' dir="ltr"'}>${esc(b.k)}</th><td>${r0(b.qty)}</td><td>${r2(b.earned / 60)}</td><td>${r2(b.avail / 60)}</td>
      <td><b>${r0(pw)}</b></td><td>${pct(pw / TARGET)} ${bar(pw / TARGET)}</td></tr>`; }).join('')}
    </tbody></table></div>
    ${S.dept === 'الكل' ? dailyTable(rows) : ''}
    <p class="note">ساعات منتجة = مجموع (الكمية × نقاط الوحدة) ÷ 60. نقاط العامل باليوم = النقاط المكتسبة ÷ أيام-العمال (كل 8 ساعات عمل = يوم عامل).</p></section>`;
}

// مجموع النقاط لكل يوم (كل الأقسام سوا)
function dailyTable(rows) {
  const by = new Map();
  for (const r of rows) {
    if (!by.has(r.work_date)) by.set(r.work_date, { d: r.work_date, earned: 0, avail: 0 });
    const b = by.get(r.work_date); b.earned += +r.qty * +r.ppu; b.avail += +r.workers * +r.hours * 60;
  }
  const D = [...by.values()].sort((a, b) => b.d.localeCompare(a.d));
  return `<h2 style="margin-top:18px">مجموع النقاط حسب اليوم</h2><div class="tw"><table class="st"><thead><tr><th>اليوم</th><th>النقاط المكتسبة</th><th>ساعات منتجة</th><th>ساعات عمل</th><th>نقاط للعامل باليوم</th><th>من الهدف ${TARGET}</th></tr></thead><tbody>
    ${D.map(b => { const pw = b.earned / ((b.avail / 60 / 8) || 1); return `<tr><th dir="ltr">${esc(b.d)}</th><td><b>${r0(b.earned)}</b></td><td>${r2(b.earned / 60)}</td><td>${r2(b.avail / 60)}</td>
      <td>${r0(pw)}</td><td>${pct(pw / TARGET)} ${bar(pw / TARGET)}</td></tr>`; }).join('')}
  </tbody></table></div>`;
}

// ── التحكم ──
$('stDept').innerHTML = ['الكل', ...DEPTS].map(d => `<button class="tab" data-d="${esc(d)}" aria-pressed="${d === 'الكل'}">${esc(d)}</button>`).join('');
$('stDept').addEventListener('click', e => { const b = e.target.closest('.tab'); if (!b) return; S.dept = b.dataset.d; S.open = null;
  for (const x of $('stDept').children) x.setAttribute('aria-pressed', x === b); draw(); });
$('stRange').addEventListener('click', e => { const b = e.target.closest('.tab'); if (!b) return; S.range = b.dataset.r;
  for (const x of $('stRange').children) x.setAttribute('aria-pressed', x === b); draw(); });
$('stBody').addEventListener('click', e => {
  const s = e.target.closest('#stSort .tab'); if (s) { S.sort = s.dataset.s; return draw(); }
  // قياس واحد: بيفتح نموذج العملية كامل (للعرض أو التعديل)
  const o = e.target.closest('tr.orow'); if (o) { const op = S.ops.find(x => x.id === +o.dataset.id); if (op) window.openOpForm?.(op); return; }
  const r = e.target.closest('tr.grow'); if (r) { S.open = S.open === r.dataset.k ? null : r.dataset.k; draw(); }
});
$('stBody').addEventListener('keydown', e => { const r = e.target.closest('tr.grow, tr.orow'); if (r && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); r.click(); } });
$('stBody').addEventListener('input', e => { if (e.target.id === 'stQ') { S.q = e.target.value; S.focusQ = true; draw(); } });
}
