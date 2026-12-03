// First-party attribution + journey tracking. Nothing is shared with third parties.
// Identity: a `magis_vid` cookie (set by the server too) + localStorage copy. Session = 30 min idle.
// Exposes window.magisTrack(name, props) and window.magisCtx() for the builder / forms.
(function () {
  const LS = window.localStorage, SS = window.sessionStorage;
  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  const get = (store, k) => { try { return store.getItem(k); } catch (_) { return null; } };
  const set = (store, k, v) => { try { store.setItem(k, v); } catch (_) {} };
  const json = (store, k) => { try { return JSON.parse(get(store, k) || 'null'); } catch (_) { return null; } };
  const cookie = n => { const m = document.cookie.match(new RegExp('(?:^|; )' + n + '=([^;]*)')); return m ? decodeURIComponent(m[1]) : null; };

  // visitor id: cookie wins (it's the older identity), then localStorage, else new. Write both.
  let vid = cookie('magis_vid') || get(LS, 'magis_vid'); if (!/^[a-z0-9_-]{6,64}$/i.test(vid || '')) vid = uid();
  set(LS, 'magis_vid', vid);
  try { document.cookie = 'magis_vid=' + vid + '; max-age=' + 400 * 86400 + '; path=/; samesite=lax' + (location.protocol === 'https:' ? '; secure' : ''); } catch (_) {}
  const now = Date.now(), last = Number(get(SS, 'magis_last') || 0);
  let sid = get(SS, 'magis_sid');
  if (!sid || now - last > 30 * 60 * 1000) { sid = uid(); set(SS, 'magis_sid', sid); }
  set(SS, 'magis_last', String(now));

  // touch = utm_* + click ids + referrer + landing, captured on this page load
  const p = new URLSearchParams(location.search);
  const touch = {};
  [['utm_source', 'source'], ['utm_medium', 'medium'], ['utm_campaign', 'campaign'], ['utm_term', 'term'], ['utm_content', 'content'], ['gclid', 'gclid'], ['fbclid', 'fbclid'], ['ttclid', 'ttclid'], ['msclkid', 'msclkid']]
    .forEach(([k, n]) => { const v = p.get(k); if (v) touch[n] = v.slice(0, 150); });
  let ref = '';
  try { if (document.referrer && new URL(document.referrer).hostname !== location.hostname) ref = document.referrer.slice(0, 300); } catch (_) {}
  const tagged = Object.keys(touch).length > 0 || !!ref;
  touch.landing = (location.pathname + location.search).slice(0, 250);
  touch.referrer = ref || null;
  touch.at = new Date().toISOString();
  if (!json(LS, 'magis_ft')) set(LS, 'magis_ft', JSON.stringify(touch));
  if (tagged || !json(LS, 'magis_lt')) set(LS, 'magis_lt', JSON.stringify(touch));

  const device = /iPad|Tablet/i.test(navigator.userAgent) ? 'tablet' : /Mobi|Android/i.test(navigator.userAgent) ? 'mobile' : 'desktop';
  const ctx = () => ({ vid, sid, ft: json(LS, 'magis_ft'), lt: json(LS, 'magis_lt'), device, page: location.pathname });

  // browser-reported details, sent once per page view (language, screen, viewport, cores, memory, touch, connection…)
  function hints() {
    const n = navigator, c = n.connection || {}, d = n.userAgentData || {};
    const h = {
      lang: n.language || null, langs: (n.languages || []).slice(0, 4).join(','), tz: (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (_) { return null; } })(),
      screen: screen.width + 'x' + screen.height, viewport: window.innerWidth + 'x' + window.innerHeight, depth: screen.colorDepth, dpr: Math.round((window.devicePixelRatio || 1) * 100) / 100,
      cores: n.hardwareConcurrency || null, memory: n.deviceMemory || null, touch: (n.maxTouchPoints || 0) > 0, platform: d.platform || n.platform || null,
      brands: (d.brands || []).filter(b => !/Not.A.Brand/i.test(b.brand)).map(b => b.brand + ' ' + b.version).join(', ') || null, mobile: typeof d.mobile === 'boolean' ? d.mobile : null,
      net: c.effectiveType || null, downlink: c.downlink || null, dnt: n.doNotTrack === '1' || window.doNotTrack === '1', cookies: n.cookieEnabled
    };
    Object.keys(h).forEach(k => { if (h[k] == null || h[k] === '') delete h[k]; });
    return h;
  }

  function send(name, props) {
    const body = JSON.stringify(Object.assign(ctx(), { name, props: props || null }));
    try {
      if (navigator.sendBeacon && navigator.sendBeacon('/api/public/events', new Blob([body], { type: 'text/plain' }))) return;
      fetch('/api/public/events', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body, keepalive: true, credentials: 'same-origin' }).catch(() => {});
    } catch (_) {}
  }
  window.magisTrack = send;
  window.magisCtx = ctx;
  send('page_view', { title: document.title.slice(0, 80), hints: hints() });

  // time on page: sent when the tab is hidden / page unloads (can fire more than once per page; the journey sums them)
  let since = Date.now(), hidden = false;
  const leave = () => { if (hidden) return; hidden = true; const s = Math.round((Date.now() - since) / 1000); if (s >= 1) send('page_leave', { seconds: s, scroll: Math.round(100 * (window.scrollY + window.innerHeight) / Math.max(1, document.documentElement.scrollHeight)) }); };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') leave(); else { hidden = false; since = Date.now(); } });
  window.addEventListener('pagehide', leave);
})();
