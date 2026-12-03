// Shared site interactions (nav, dropdown, contact form, UTM capture)

(function () {
  const API = (window.MAGIS_API || '') + '/api/public';

  // ----- Mobile nav -----
  const nav = document.getElementById('nav');
  const burger = nav && nav.querySelector('.nav__burger');
  if (burger) {
    burger.addEventListener('click', () => {
      const open = nav.classList.toggle('is-open');
      burger.setAttribute('aria-expanded', String(open));
    });
    nav.querySelectorAll('.nav__mobile a').forEach(a =>
      a.addEventListener('click', () => {
        nav.classList.remove('is-open');
        burger.setAttribute('aria-expanded', 'false');
      })
    );
  }

  // ----- Sizes dropdown -----
  const trigger = nav && nav.querySelector('.nav__drop-trigger');
  const drop = nav && nav.querySelector('.drop');
  if (trigger && drop) {
    let hoverTimer;
    const open = () => { nav.classList.add('drop-open'); trigger.setAttribute('aria-expanded', 'true'); };
    const close = () => { nav.classList.remove('drop-open'); trigger.setAttribute('aria-expanded', 'false'); };
    if (window.matchMedia('(hover: hover)').matches) {
      [trigger.parentElement].forEach(el => {
        el.addEventListener('mouseenter', () => { clearTimeout(hoverTimer); open(); });
        el.addEventListener('mouseleave', () => { hoverTimer = setTimeout(close, 180); });
      });
    }
    trigger.addEventListener('click', (e) => { e.preventDefault(); nav.classList.contains('drop-open') ? close() : open(); });
    document.addEventListener('click', (e) => { if (!nav.contains(e.target)) close(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  }

  // ----- Attribution comes from track.js (window.magisCtx); keep a safe fallback if it didn't load -----
  const ctx = () => (window.magisCtx ? window.magisCtx() : {});

  // ----- Contact / bulk inquiry form -----
  const form = document.getElementById('contactForm');
  if (form) {
    const hp = document.createElement('input');
    hp.type = 'text'; hp.name = 'website'; hp.tabIndex = -1; hp.autocomplete = 'off';
    hp.style.cssText = 'position:absolute;left:-9999px;opacity:0;height:0';
    form.prepend(hp);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = form.querySelector('button[type=submit]');
      btn.disabled = true; btn.textContent = 'Sending…';
      const data = Object.assign(Object.fromEntries(new FormData(form).entries()), ctx());
      try {
        const r = await fetch(API + '/contact', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || 'Something went wrong.');
        if (window.magisTrack) magisTrack('contact_submitted', { topic: data.topic || '' });
        form.innerHTML = `<div class="quote-form__success">Thanks, ${(data.name || '').split(' ')[0]}! We got your message and we'll reply to ${data.email} within 1 business day.</div>`;
        form.classList.add('is-sent');
      } catch (err) {
        btn.disabled = false; btn.textContent = 'Send Message';
        alert(err.message);
      }
    });
  }

  // ----- Live prices on the home page (keeps HTML in sync with catalog.js) -----
  document.querySelectorAll('[data-price-for]').forEach(async el => {
    try {
      const cat = window.MAGIS_CATALOG || (window.MAGIS_CATALOG = await fetch(API + '/catalog').then(r => r.json()));
      const b = cat.bundles.find(x => x.key === el.dataset.priceFor);
      if (!b) return;
      const fmt = c => '$' + (c / 100).toFixed(2).replace(/\.00$/, '');
      const tiersEl = el.querySelector('[data-tiers]');
      if (tiersEl) tiersEl.innerHTML = b.tiers.map(t => `<li><b>${t.qty}</b><span>${fmt(t.cents)}</span><small>${fmt(t.each_cents)} ea</small></li>`).join('');
      const fromEl = el.querySelector('[data-from]');
      if (fromEl) fromEl.textContent = 'from ' + fmt(b.tiers[0].cents);
    } catch (_) {}
  });

  // ----- Footer year -----
  const y = document.getElementById('year');
  if (y) y.textContent = new Date().getFullYear();
})();
