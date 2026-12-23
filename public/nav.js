// القائمة الجانبية: نفسها بكل الصفحات. كل واحد بيشوف الصفحات المسموحة إله بس (والسيرفر بيتأكد من الصلاحية كمان).
// حساب «نموذج قسم بس» واللي إله صفحة وحدة بيضلوا بدون قائمة، والأزرار فوق بتضل زي ما هي.
// اسم الحساب المفتوح بيطلع دايماً: بالقائمة على الكمبيوتر، وفوق الصفحة على الموبايل ولما ما في قائمة.
window.Nav = (() => {
  const css = document.createElement('style');
  css.textContent = `
#side{position:fixed;inset-block:0;inset-inline-start:0;width:224px;z-index:9;background:#2f4a57;color:#fff;display:flex;flex-direction:column;gap:4px;padding:16px 10px;overflow-y:auto;font-size:16px}
#side .lg{height:52px;margin:0 8px 12px;align-self:flex-start}
#side a{display:block;color:#fff;text-decoration:none;border-radius:10px;padding:10px 14px}
#side a:hover{background:#ffffff1a}
#side a[aria-current]{background:#fff;color:#2a3f49;font-weight:500}
#side a:focus-visible,#menuBtn:focus-visible{outline:3px solid #ffb4a5;outline-offset:-3px}
#side .sep{border-top:1px solid #ffffff33;margin:8px 6px}
#side .me{background:#ffffff14;border-radius:10px;padding:8px 14px;margin-bottom:10px;font-weight:500;overflow-wrap:anywhere}
#side .me small{display:block;font-weight:300;font-size:13px;opacity:.85}
#side .end{margin-top:auto}
#menuBtn,#sideBack{display:none}
#whoami{font-size:14px;margin-bottom:8px;overflow-wrap:anywhere}
#whoami small{font-size:13px;opacity:.85}
@media(min-width:1000px){body.hasnav #whoami{display:none}}
body.hasnav{padding-inline-start:224px}
body.hasnav [data-nav]{display:none!important}
@media(max-width:999px){
  body.hasnav{padding-inline-start:0}
  body.hasnav header{position:relative}
  body.hasnav .top,body.hasnav #whoami{padding-inline-end:56px}
  body.hasnav #menuBtn{display:grid;place-items:center;position:absolute;top:12px;inset-inline-end:12px;width:46px;height:46px;border:0;border-radius:10px;background:#ffffff22;color:#fff;font-size:24px;line-height:1;cursor:pointer}
  #side{width:min(280px,82vw);z-index:31;visibility:hidden;transform:translateX(100%);transition:transform .2s,visibility .2s}
  #side a{padding:12px 14px}
  body.navopen{overflow:hidden}
  body.navopen #side{visibility:visible;transform:none}
  body.navopen #sideBack{display:block;position:fixed;inset:0;z-index:30;background:#0007}
}
@media(prefers-reduced-motion:reduce){#side{transition:none}}
@media print{#whoami,#side,#menuBtn,#sideBack{display:none!important}body.hasnav{padding:0}}`;
  document.head.append(css);

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const page = () => location.pathname.split('/').pop().replace(/^index\.html$/, '') || './';
  let side = null;

  function links(u) {
    const can = k => (u.perms || []).some(p => p.startsWith(k)), admin = u.role === 'admin', full = admin || u.role === 'supervisor';
    return [
      full && ['./', 'العمليات'], admin && ['./#stats', 'التحليلات'],
      can('hours_') && ['hours.html', 'ساعات العمل'], can('daily_') && ['daily.html', 'التقرير اليومي'],
      can('hr') && ['hr.html', 'الموارد البشرية'], (can('hr') || can('board_')) && ['board.html', 'لوحة الشهر'],
      admin && ['', ''], admin && ['./#users', 'المستخدمين'], admin && ['audit.html', 'سجل التغييرات'], admin && ['settings.html', 'الإعدادات'],
    ].filter(Boolean);
  }
  function mark() {
    if (!side) return;
    const at = page() + (page() === './' && /^#(stats|users)$/.test(location.hash) ? location.hash : '');
    for (const a of side.querySelectorAll('a')) if (a.dataset.out === undefined && a.getAttribute('href') === at) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  function open(on) {
    document.body.classList.toggle('navopen', on);
    document.getElementById('menuBtn')?.setAttribute('aria-expanded', on);
    if (on) side.querySelector('a').focus();
  }
  function hide() {
    try { sessionStorage.removeItem('nav'); } catch {}
    document.getElementById('whoami')?.remove();
    dropSide();
  }
  function dropSide() {
    document.body.classList.remove('hasnav', 'navopen');
    for (const id of ['side', 'sideBack', 'menuBtn']) document.getElementById(id)?.remove();
    side = null;
  }
  function show(u) {
    const list = links(u);
    try { sessionStorage.setItem('nav', JSON.stringify({ role: u.role, perms: u.perms, full_name: u.full_name, username: u.username })); } catch {}
    document.getElementById('whoami')?.remove();
    document.querySelector('header')?.insertAdjacentHTML('afterbegin', `<div id="whoami">${esc(u.full_name)} <small>(<bdi dir="ltr">${esc(u.username)}</bdi>)</small></div>`);
    if (u.role === 'machine' || list.length < 2) return dropSide();
    if (!side) {
      document.body.insertAdjacentHTML('afterbegin', '<nav id="side" aria-label="القائمة الرئيسية"></nav><div id="sideBack"></div>');
      side = document.getElementById('side');
      (document.querySelector('header') || document.body).insertAdjacentHTML('beforeend', '<button type="button" id="menuBtn" aria-label="القائمة" aria-controls="side" aria-expanded="false">☰</button>');
      document.getElementById('menuBtn').onclick = () => open(true);
      document.getElementById('sideBack').onclick = () => open(false);
      side.onclick = async e => {
        const a = e.target.closest('a'); if (!a) return;
        open(false);
        if (a.dataset.out === undefined) return;
        e.preventDefault();
        await fetch('api/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
        hide(); location.replace('./');
      };
    }
    side.innerHTML = '<img class="lg" src="logo_white.svg" alt="المصنع الوطني">'
      + `<div class="me">${esc(u.full_name)}<small><bdi dir="ltr">${esc(u.username)}</bdi></small></div>`
      + list.map(([h, t]) => (h ? `<a href="${h}">${t}</a>` : '<div class="sep"></div>')).join('')
      + `<div class="end"></div>${u.role === 'hours' ? '' : '<a href="./#pw">تغيير كلمة السر</a>'}<a href="./" data-out>خروج</a>`;
    document.body.classList.add('hasnav');
    mark();
  }
  // الصفحات التانية: من آخر مرة على طول (عشان الصفحة ما تنط)، وبعدها من السيرفر
  async function load() {
    try { const c = JSON.parse(sessionStorage.getItem('nav')); if (c) show(c); } catch {}
    const r = await fetch('api/me', { credentials: 'same-origin' }).catch(() => null);
    if (r?.ok) show((await r.json()).user); else if (r?.status === 401) hide();
  }
  addEventListener('hashchange', mark);
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && document.body.classList.contains('navopen')) { open(false); document.getElementById('menuBtn').focus(); } });
  return { show, hide, load };
})();
