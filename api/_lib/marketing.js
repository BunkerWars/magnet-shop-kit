// Marketing: attribution normalisation, visitor identity + journeys, ROI reporting.
const crypto = require('crypto');
const { all, one, run } = require('./db');

// ---- attribution ----
const SEARCH = /google|bing|yahoo|duckduckgo|ecosia|baidu|yandex/i;
const SOCIAL = /facebook|instagram|fb\.|tiktok|pinterest|twitter|x\.com|t\.co|reddit|youtube|snapchat|linkedin|threads/i;
const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

// Turn a raw touch {source, medium, campaign, gclid, fbclid, ttclid, referrer, landing} into a normalised one.
function normTouch(t) {
  t = t && typeof t === 'object' ? t : {};
  const clean = v => (v == null ? null : String(v).trim().toLowerCase().slice(0, 120)) || null;
  let source = clean(t.source), medium = clean(t.medium);
  const campaign = t.campaign ? String(t.campaign).trim().slice(0, 120) : null;
  const ref = t.referrer ? String(t.referrer).slice(0, 300) : null;
  const h = host(ref || '');
  if (!source) {
    if (t.gclid) { source = 'google'; medium = medium || 'cpc'; }
    else if (t.ttclid) { source = 'tiktok'; medium = medium || 'paid_social'; }
    else if (t.fbclid) { source = 'facebook'; medium = medium || 'social'; }
    else if (h && SEARCH.test(h)) { source = h.split('.')[0]; medium = medium || 'organic'; }
    else if (h && SOCIAL.test(h)) { source = h.replace(/\.(com|co|net)$/, ''); medium = medium || 'social'; }
    else if (h) { source = h; medium = medium || 'referral'; }
    else { source = '(direct)'; medium = medium || '(none)'; }
  }
  if (!medium) medium = '(not set)';
  return { source, medium, campaign, term: t.term ? String(t.term).slice(0, 120) : null, content: t.content ? String(t.content).slice(0, 120) : null,
    gclid: t.gclid ? String(t.gclid).slice(0, 200) : null, fbclid: t.fbclid ? String(t.fbclid).slice(0, 200) : null, ttclid: t.ttclid ? String(t.ttclid).slice(0, 200) : null,
    referrer: ref, landing: t.landing ? String(t.landing).slice(0, 300) : null };
}
function channelOf(source, medium) {
  source = String(source || '').toLowerCase(); medium = String(medium || '').toLowerCase();
  const paid = /cpc|ppc|paid|ads?$|display|retarget/.test(medium);
  if (paid) return SEARCH.test(source) ? 'Paid Search' : 'Paid Social';
  if (/organic/.test(medium) || (SEARCH.test(source) && !medium)) return 'Organic Search';
  if (/social/.test(medium) || SOCIAL.test(source)) return 'Organic Social';
  if (/email|newsletter/.test(medium)) return 'Email';
  if (/sms|text/.test(medium)) return 'SMS';
  if (/referral/.test(medium)) return 'Referral';
  if (source === '(direct)' || !source) return 'Direct';
  return 'Other';
}
function platformOf(source) {
  source = String(source || '').toLowerCase();
  if (/google|youtube/.test(source)) return 'google';
  if (/facebook|instagram|meta|^fb$|^ig$/.test(source)) return 'meta';
  if (/tiktok/.test(source)) return 'tiktok';
  if (/pinterest/.test(source)) return 'pinterest';
  if (/bing|microsoft/.test(source)) return 'microsoft';
  return 'other';
}
const PLATFORMS = ['google', 'meta', 'tiktok', 'pinterest', 'microsoft', 'other'];

// ---- identity: cookie + localStorage id, server fingerprint, IP, geo (Vercel headers), browser/OS ----
const validVid = v => typeof v === 'string' && /^[a-z0-9_-]{6,64}$/i.test(v);
const isBot = ua => /bot|crawl|spider|headless|lighthouse|preview|facebookexternalhit|slurp|python-requests|curl\//i.test(ua || '');
function parseUA(ua = '') {
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung' : /CriOS/.test(ua) ? 'Chrome' : /FxiOS/.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : ua ? 'Other' : null;
  const os = /iPhone|iPod/.test(ua) ? 'iOS' : /iPad/.test(ua) ? 'iPadOS' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : ua ? 'Other' : null;
  return { browser, os };
}
// Coarse server-side fingerprint (IP + UA + language + encoding + client hints). Only used to re-link a visitor whose cookie
// and localStorage were both cleared. Never client-side canvas/font probing.
const FP_SALT = process.env.SESSION_SECRET || 'dev-secret';
function fingerprintOf(h, ip) {
  const parts = [ip || '', h['user-agent'] || '', h['accept-language'] || '', h['accept-encoding'] || '', h['sec-ch-ua-platform'] || '', h['sec-ch-ua-mobile'] || ''];
  return crypto.createHmac('sha256', FP_SALT).update(parts.join('|')).digest('hex').slice(0, 32);
}
// Everything we know about the request itself. On Vercel the x-vercel-ip-* headers give approximate location.
function requestMeta(req) {
  const h = req.headers || {};
  const dec = v => { try { return v ? decodeURIComponent(String(v)).slice(0, 80) : null; } catch { return String(v).slice(0, 80); } };
  const ip = (String(h['x-forwarded-for'] || '').split(',')[0].trim() || h['x-real-ip'] || req.socket?.remoteAddress || '').replace(/^::ffff:/, '').slice(0, 45) || null;
  return {
    ua: String(h['user-agent'] || '').slice(0, 300), ip, cookieVid: req.cookies?.magis_vid || null, fingerprint: fingerprintOf(h, ip),
    country: h['x-vercel-ip-country'] ? String(h['x-vercel-ip-country']).slice(0, 4) : null, region: dec(h['x-vercel-ip-country-region']), city: dec(h['x-vercel-ip-city']),
    latitude: Number(h['x-vercel-ip-latitude']) || null, longitude: Number(h['x-vercel-ip-longitude']) || null, timezone: dec(h['x-vercel-ip-timezone']),
    acceptLanguage: String(h['accept-language'] || '').split(',')[0].trim().slice(0, 20) || null
  };
}

// Resolve who this hit belongs to. cookie (exact) > known body vid > fingerprint match within 60 days (cookie was cleared) > body vid (new).
async function resolveIdentity(b, meta) {
  if (validVid(meta?.cookieVid)) return { vid: meta.cookieVid, relinked: false };
  const bodyVid = validVid(b?.vid) ? b.vid : null;
  if (bodyVid && await one(`SELECT 1 x FROM visitors WHERE vid = ?`, [bodyVid])) return { vid: bodyVid, relinked: false };
  if (meta?.fingerprint && meta.ip) {
    const fp = await one(`SELECT vid FROM visitors WHERE fingerprint = ? AND datetime(last_seen_at) >= datetime('now','-60 days') ORDER BY last_seen_at DESC LIMIT 1`, [meta.fingerprint]);
    if (fp) return { vid: fp.vid, relinked: true };
  }
  return { vid: bodyVid, relinked: false };
}
const resolveVid = async (b, meta) => (await resolveIdentity(b, meta)).vid;

// Optional ISP / ASN enrichment via ipinfo.io (IPINFO_TOKEN). Cached per IP in ip_info.
async function ipLookup(ip) {
  if (!ip || /^(10\.|192\.168\.|127\.|::1|fc|fd|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) return null;
  const cached = await one(`SELECT * FROM ip_info WHERE ip = ?`, [ip]);
  if (cached) return cached;
  const token = process.env.IPINFO_TOKEN;
  if (!token) return null;
  try {
    const r = await fetch(`https://ipinfo.io/${ip}?token=${token}`, { signal: AbortSignal.timeout(2500) });
    if (!r.ok) return null;
    const j = await r.json();
    const asn = (j.org || '').match(/^AS\d+/)?.[0] || null, org = (j.org || '').replace(/^AS\d+\s*/, '') || null;
    await run(`INSERT INTO ip_info (ip, org, asn, city, region, country, loc, timezone, hostname) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(ip) DO UPDATE SET org = excluded.org, asn = excluded.asn, fetched_at = datetime('now')`,
      [ip, org, asn, j.city || null, j.region || null, j.country || null, j.loc || null, j.timezone || null, j.hostname || null]);
    return { ip, org, asn, city: j.city || null, region: j.region || null, country: j.country || null, loc: j.loc || null, timezone: j.timezone || null, hostname: j.hostname || null };
  } catch (e) { console.error('ipinfo', e.message); return null; }
}

// ---- ingestion ----
// meta = requestMeta(req) (or { ua } for server-side calls). Returns { vid, relinked } or null.
async function recordEvent(b, meta = {}) {
  if (typeof meta === 'string') meta = { ua: meta };
  if (isBot(meta.ua)) return null;
  const { vid, relinked } = await resolveIdentity(b, meta);
  const sid = String(b.sid || '').slice(0, 64) || null, name = String(b.name || '').slice(0, 40);
  if (!vid || !name || !/^[a-z_]+$/.test(name)) return null;
  const ft = normTouch(b.ft), lt = normTouch(b.lt || b.ft);
  const device = ['mobile', 'desktop', 'tablet'].includes(b.device) ? b.device : null;
  const { browser, os } = parseUA(meta.ua);
  const page = b.page ? String(b.page).slice(0, 200) : null;
  // browser-reported details ride along on page_view props.hints; keep them on the visitor, not on every event
  let props = b.props && typeof b.props === 'object' ? { ...b.props } : null;
  let hints = null, language = null, screen = null, tz = meta.timezone || null;
  if (props && props.hints && typeof props.hints === 'object') {
    hints = Object.fromEntries(Object.entries(props.hints).slice(0, 30).map(([k, v]) => [String(k).slice(0, 40), typeof v === 'string' ? v.slice(0, 120) : (typeof v === 'number' || typeof v === 'boolean' ? v : String(v).slice(0, 120))]));
    language = typeof hints.lang === 'string' ? hints.lang : null; screen = typeof hints.screen === 'string' ? hints.screen : null; tz = typeof hints.tz === 'string' ? hints.tz : tz;
    delete props.hints;
  }
  language = language || meta.acceptLanguage || null;
  await run(`INSERT INTO visitors (vid, last_session, device, first_source, first_medium, first_campaign, first_term, first_content, first_referrer, first_landing, last_source, last_medium, last_campaign, last_term, last_content, last_referrer, last_landing, gclid, fbclid, ttclid,
      ip, first_ip, country, region, city, latitude, longitude, timezone, language, screen, hints, ua, browser, os, fingerprint, page_views, last_page, checkouts, relinks)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(vid) DO UPDATE SET last_seen_at = datetime('now'), device = COALESCE(excluded.device, visitors.device),
      sessions = visitors.sessions + (CASE WHEN excluded.last_session IS NOT NULL AND excluded.last_session IS NOT visitors.last_session THEN 1 ELSE 0 END),
      last_session = COALESCE(excluded.last_session, visitors.last_session),
      last_source = excluded.last_source, last_medium = excluded.last_medium, last_campaign = excluded.last_campaign, last_term = excluded.last_term, last_content = excluded.last_content, last_referrer = excluded.last_referrer, last_landing = excluded.last_landing,
      gclid = COALESCE(excluded.gclid, visitors.gclid), fbclid = COALESCE(excluded.fbclid, visitors.fbclid), ttclid = COALESCE(excluded.ttclid, visitors.ttclid),
      ip = COALESCE(excluded.ip, visitors.ip), first_ip = COALESCE(visitors.first_ip, excluded.ip),
      country = COALESCE(excluded.country, visitors.country), region = COALESCE(excluded.region, visitors.region), city = COALESCE(excluded.city, visitors.city),
      latitude = COALESCE(excluded.latitude, visitors.latitude), longitude = COALESCE(excluded.longitude, visitors.longitude), timezone = COALESCE(excluded.timezone, visitors.timezone),
      language = COALESCE(excluded.language, visitors.language), screen = COALESCE(excluded.screen, visitors.screen), hints = COALESCE(excluded.hints, visitors.hints),
      ua = COALESCE(excluded.ua, visitors.ua), browser = COALESCE(excluded.browser, visitors.browser), os = COALESCE(excluded.os, visitors.os), fingerprint = COALESCE(excluded.fingerprint, visitors.fingerprint),
      page_views = visitors.page_views + excluded.page_views, last_page = COALESCE(excluded.last_page, visitors.last_page), checkouts = visitors.checkouts + excluded.checkouts, relinks = visitors.relinks + excluded.relinks`,
    [vid, sid, device, ft.source, ft.medium, ft.campaign, ft.term, ft.content, ft.referrer, ft.landing, lt.source, lt.medium, lt.campaign, lt.term, lt.content, lt.referrer, lt.landing, lt.gclid || ft.gclid, lt.fbclid || ft.fbclid, lt.ttclid || ft.ttclid,
     meta.ip || null, meta.ip || null, meta.country || null, meta.region || null, meta.city || null, meta.latitude || null, meta.longitude || null, tz, language, screen, hints ? JSON.stringify(hints) : null, meta.ua || null, browser, os, meta.ip ? meta.fingerprint || null : null,
     name === 'page_view' ? 1 : 0, name === 'page_view' ? page : null, name === 'checkout_started' ? 1 : 0, relinked ? 1 : 0]);
  await run(`INSERT INTO events (vid, session_id, name, page, props, source, medium, campaign, device, order_id, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [vid, sid, name, page, props && Object.keys(props).length ? JSON.stringify(props).slice(0, 1000) : null, lt.source, lt.medium, lt.campaign, device, b.order_id ? Number(b.order_id) : null, meta.ip || null]);
  // ISP / ASN once per (visitor, ip)
  if (meta.ip && process.env.IPINFO_TOKEN) {
    const v = await one(`SELECT ip, isp FROM visitors WHERE vid = ?`, [vid]);
    if (v && (!v.isp || v.ip !== meta.ip)) { const info = await ipLookup(meta.ip); if (info) await run(`UPDATE visitors SET isp = ?, asn = ?, city = COALESCE(city, ?), region = COALESCE(region, ?), country = COALESCE(country, ?), timezone = COALESCE(timezone, ?) WHERE vid = ?`, [info.org, info.asn, info.city, info.region, info.country, info.timezone, vid]); }
  }
  return { vid, relinked };
}

// Attach a real person to a visitor id (order placed, contact form sent). If that email already belongs to another
// visitor record, the two are merged (older survives) so one person = one profile.
async function identify(vid, { email, name } = {}) {
  if (!validVid(vid)) return vid;
  email = email ? String(email).trim().toLowerCase().slice(0, 200) : null; name = name ? String(name).trim().slice(0, 120) : null;
  await run(`INSERT INTO visitors (vid, email, name) VALUES (?, ?, ?) ON CONFLICT(vid) DO UPDATE SET email = COALESCE(excluded.email, visitors.email), name = COALESCE(excluded.name, visitors.name), last_seen_at = datetime('now')`, [vid, email, name]);
  if (!email) return vid;
  const other = await one(`SELECT vid, created_at FROM visitors WHERE lower(email) = ? AND vid != ? ORDER BY created_at LIMIT 1`, [email, vid]);
  if (!other) return vid;
  const me = await one(`SELECT vid, created_at FROM visitors WHERE vid = ?`, [vid]);
  const [survivor, loser] = other.created_at <= me.created_at ? [other.vid, vid] : [vid, other.vid];
  await mergeVisitors(survivor, loser, `shared email ${email}`);
  return survivor;
}
async function mergeVisitors(survivor, loser, reason) {
  if (survivor === loser) return;
  const L = await one(`SELECT * FROM visitors WHERE vid = ?`, [loser]);
  if (!L) return;
  for (const t of ['events', 'orders', 'inquiries']) await run(`UPDATE ${t} SET vid = ? WHERE vid = ?`, [survivor, loser]);
  await run(`UPDATE visitors SET page_views = page_views + ?, sessions = sessions + ?, checkouts = checkouts + ?, relinks = relinks + ?,
      email = COALESCE(email, ?), name = COALESCE(name, ?), first_ip = COALESCE(first_ip, ?), ip = COALESCE(?, ip), isp = COALESCE(isp, ?), hints = COALESCE(hints, ?), fingerprint = COALESCE(fingerprint, ?),
      last_seen_at = MAX(last_seen_at, ?), created_at = MIN(created_at, ?) WHERE vid = ?`,
    [L.page_views, L.sessions, L.checkouts || 0, L.relinks || 0, L.email, L.name, L.first_ip || L.ip, L.ip, L.isp, L.hints, L.fingerprint, L.last_seen_at, L.created_at, survivor]);
  await run(`DELETE FROM visitors WHERE vid = ?`, [loser]);
  await run(`INSERT INTO visitor_merges (survivor, merged, reason) VALUES (?, ?, ?)`, [survivor, loser, reason]);
}

// Attribution columns to stamp on an order/inquiry from the client's context
function attributionFor(b) {
  const ft = normTouch(b.ft), lt = normTouch(b.lt || b.ft);
  return {
    utm_source: lt.source, utm_medium: lt.medium, utm_campaign: lt.campaign, utm_term: lt.term, utm_content: lt.content,
    gclid: lt.gclid || ft.gclid, fbclid: lt.fbclid || ft.fbclid, ttclid: lt.ttclid || ft.ttclid,
    first_source: ft.source, first_medium: ft.medium, first_campaign: ft.campaign,
    landing_page: ft.landing || lt.landing, referrer: ft.referrer || lt.referrer,
    device: ['mobile', 'desktop', 'tablet'].includes(b.device) ? b.device : null,
    vid: validVid(b.vid) ? b.vid : null, session_id: b.sid ? String(b.sid).slice(0, 64) : null
  };
}

// ---- visitors & journeys (admin) ----
const sinceOf = days => { const d = Math.max(1, Math.min(365, Number(days) || 30)); return { days: d, since: new Date(Date.now() - d * 86400000).toISOString().slice(0, 19).replace('T', ' ') }; };
const ORDER_MATCH = `(o.vid = v.vid OR (v.email IS NOT NULL AND lower(o.email) = lower(v.email)))`;
async function visitorsList(q = {}) {
  const filter = q.filter || 'all', s = String(q.q || '').trim().toLowerCase();
  const { days, since } = sinceOf(q.days);
  const n = async (sql, args = []) => Number((await one(sql, args)).c || 0);
  // ---- stats + tops for the range (like the ASA visitors page) ----
  const [v24, v7, vN, pvN, ctaN, convN] = await Promise.all([
    n(`SELECT COUNT(*) c FROM visitors WHERE datetime(last_seen_at) >= datetime('now','-1 day')`),
    n(`SELECT COUNT(*) c FROM visitors WHERE datetime(last_seen_at) >= datetime('now','-7 days')`),
    n(`SELECT COUNT(*) c FROM visitors WHERE last_seen_at >= ?`, [since]),
    n(`SELECT COUNT(*) c FROM events WHERE name = 'page_view' AND created_at >= ?`, [since]),
    n(`SELECT COUNT(*) c FROM events WHERE name = 'checkout_started' AND created_at >= ?`, [since]),
    n(`SELECT COUNT(DISTINCT COALESCE(vid, 'o' || id)) c FROM orders WHERE payment_status = 'paid' AND paid_at >= ?`, [since])
  ]);
  const top = (sql, args = []) => all(sql, args).then(r => r.map(x => ({ k: x.k, n: Number(x.n) })));
  const tops = {
    pages: await top(`SELECT COALESCE(page, '/') k, COUNT(*) n FROM events WHERE name = 'page_view' AND created_at >= ? GROUP BY 1 ORDER BY 2 DESC LIMIT 10`, [since]),
    referrers: await top(`SELECT COALESCE(NULLIF(last_referrer, ''), '(direct)') k, COUNT(*) n FROM visitors WHERE last_seen_at >= ? GROUP BY 1 ORDER BY 2 DESC LIMIT 10`, [since]).then(r => r.map(x => ({ k: x.k === '(direct)' ? x.k : (host(x.k) || x.k), n: x.n })).reduce((acc, x) => { const f = acc.find(y => y.k === x.k); if (f) f.n += x.n; else acc.push(x); return acc; }, []).sort((a, b) => b.n - a.n)),
    countries: await top(`SELECT COALESCE(country, '—') k, COUNT(*) n FROM visitors WHERE last_seen_at >= ? GROUP BY 1 ORDER BY 2 DESC LIMIT 10`, [since]),
    cities: await top(`SELECT city || COALESCE(', ' || region, '') k, COUNT(*) n FROM visitors WHERE city IS NOT NULL AND last_seen_at >= ? GROUP BY 1 ORDER BY 2 DESC LIMIT 10`, [since]),
    utms: await top(`SELECT last_source || COALESCE(' / ' || last_campaign, '') k, COUNT(*) n FROM visitors WHERE last_source IS NOT NULL AND last_source != '(direct)' AND last_seen_at >= ? GROUP BY 1 ORDER BY 2 DESC LIMIT 10`, [since]),
    isps: await top(`SELECT isp k, COUNT(*) n FROM visitors WHERE isp IS NOT NULL AND last_seen_at >= ? GROUP BY 1 ORDER BY 2 DESC LIMIT 10`, [since])
  };
  const stats = { days, visitors_24h: v24, visitors_7d: v7, visitors_range: vN, page_views_range: pvN, checkouts_range: ctaN, conversions_range: convN, conversion_pct: vN ? +(100 * convN / vN).toFixed(1) : 0 };
  // ---- rows ----
  const where = [], args = [];
  if (s) { where.push(`(lower(v.email) LIKE ? OR lower(v.name) LIKE ? OR v.ip LIKE ? OR v.first_ip LIKE ? OR v.vid LIKE ? OR lower(v.city) LIKE ? OR lower(v.region) LIKE ? OR lower(v.country) LIKE ? OR lower(v.isp) LIKE ? OR lower(v.last_source) LIKE ? OR lower(v.first_source) LIKE ? OR lower(v.last_campaign) LIKE ? OR lower(v.first_referrer) LIKE ? OR lower(v.first_landing) LIKE ? OR lower(v.timezone) LIKE ?)`); for (let i = 0; i < 15; i++) args.push(`%${s}%`); }
  if (filter === 'active') where.push(`datetime(v.last_seen_at) >= datetime('now','-5 minutes')`);
  if (filter === 'today') where.push(`date(v.last_seen_at) = date('now')`);
  if (filter === 'identified') where.push(`(v.email IS NOT NULL OR v.name IS NOT NULL)`);
  const rows = await all(`SELECT v.*,
      (SELECT COUNT(*) FROM orders o WHERE ${ORDER_MATCH}) orders_n,
      (SELECT COUNT(*) FROM orders o WHERE o.payment_status = 'paid' AND ${ORDER_MATCH}) paid_n,
      (SELECT o.order_no || '|' || o.status || '|' || o.name FROM orders o WHERE ${ORDER_MATCH} ORDER BY o.id DESC LIMIT 1) last_order,
      (SELECT COUNT(*) FROM visitors v2 WHERE v2.ip = v.ip AND v2.vid != v.vid AND v.ip IS NOT NULL) same_ip_n
    FROM visitors v ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY v.last_seen_at DESC LIMIT 400`, args);
  let out = rows.map(v => {
    const [order_no, order_status, order_name] = (v.last_order || '').split('|');
    const active = (Date.now() - new Date(v.last_seen_at.replace(' ', 'T') + 'Z')) < 5 * 60 * 1000;
    return { ...v, ua: undefined, hints: undefined, name: v.name || order_name || null, order_no: order_no || null, order_status: order_status || null, orders_n: Number(v.orders_n), paid_n: Number(v.paid_n), same_ip_n: Number(v.same_ip_n), active,
      referrer_host: v.first_referrer ? host(v.first_referrer) || v.first_referrer : null,
      stage: Number(v.paid_n) ? 'customer' : Number(v.orders_n) ? 'unpaid' : v.checkouts ? 'abandoned' : 'browsing' };
  });
  if (filter === 'converted') out = out.filter(v => v.orders_n);
  if (filter === 'abandoned') out = out.filter(v => v.checkouts && !v.paid_n);
  return { stats, tops, rows: out };
}
async function visitorDetail(vid) {
  const v = await one(`SELECT * FROM visitors WHERE vid = ?`, [vid]);
  if (!v) return null;
  const emailArgs = [vid, v.email ? v.email.toLowerCase() : ''];
  const orders = await all(`SELECT id, order_no, status, payment_status, name, email, phone, qty, bundle_name, total_cents, created_at, paid_at, utm_source, utm_medium, utm_campaign FROM orders WHERE vid = ? OR (lower(email) = ? AND ? != '') ORDER BY id DESC`, [...emailArgs, emailArgs[1]]);
  const inquiries = await all(`SELECT id, created_at, topic, message, status, phone FROM inquiries WHERE vid = ? OR (lower(email) = ? AND ? != '') ORDER BY id DESC`, [...emailArgs, emailArgs[1]]);
  const events = await all(`SELECT id, created_at, session_id, name, page, props, source, medium, campaign, device, order_id, ip FROM events WHERE vid = ? ORDER BY id ASC LIMIT 800`, [vid]);
  const same_ip = v.ip ? await all(`SELECT vid, name, email, last_seen_at, sessions, page_views, browser, os FROM visitors WHERE ip = ? AND vid != ? ORDER BY last_seen_at DESC LIMIT 10`, [v.ip, vid]) : [];
  const ipRows = await all(`SELECT ip, COUNT(*) n, MIN(created_at) first_at, MAX(created_at) last_at FROM events WHERE vid = ? AND ip IS NOT NULL GROUP BY ip ORDER BY last_at DESC`, [vid]);
  // Enrich lazily on open too (cache table first, ipinfo for up to 5 IPs not yet seen) so older visitors backfill once a token is set.
  const ips = await Promise.all(ipRows.map(async (r, i) => ({ ...r, n: Number(r.n), info: i < 5 ? await ipLookup(r.ip) : await one(`SELECT org, asn, city, region, hostname FROM ip_info WHERE ip = ?`, [r.ip]) })));
  if (!v.isp && v.ip) { const info = ips.find(x => x.ip === v.ip)?.info || ips[0]?.info; if (info?.org) { await run(`UPDATE visitors SET isp = ?, asn = ? WHERE vid = ?`, [info.org, info.asn, vid]); v.isp = info.org; v.asn = info.asn; } }
  const merges = await all(`SELECT * FROM visitor_merges WHERE survivor = ? ORDER BY id DESC`, [vid]);
  const phones = [...new Set([...orders.map(o => o.phone), ...inquiries.map(i => i.phone)].filter(Boolean))];
  let hints = null; try { hints = v.hints ? JSON.parse(v.hints) : null; } catch { hints = null; }
  const name = v.name || orders[0]?.name || null, email = v.email || orders[0]?.email || null;
  return { ...v, hints, name, email, phones, channel_first: channelOf(v.first_source, v.first_medium), channel_last: channelOf(v.last_source, v.last_medium), orders, inquiries, events, same_ip, ips, merges, ipinfo_enabled: !!process.env.IPINFO_TOKEN };
}

// ---- reporting ----
const money0 = c => Number(c || 0);
function dateRange(q) {
  const today = new Date().toISOString().slice(0, 10);
  const to = /^\d{4}-\d{2}-\d{2}$/.test(q.to || '') ? q.to : today;
  let from = /^\d{4}-\d{2}-\d{2}$/.test(q.from || '') ? q.from : null;
  if (!from) { const d = new Date(to + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 29); from = d.toISOString().slice(0, 10); }
  return { from, to, fromTs: `${from} 00:00:00`, toTs: `${to} 23:59:59` };
}

async function summary(q) {
  const { from, to, fromTs, toTs } = dateRange(q);
  const model = q.model === 'first' ? 'first' : 'last';
  const srcCol = model === 'first' ? 'first_source' : 'utm_source', medCol = model === 'first' ? 'first_medium' : 'utm_medium', campCol = model === 'first' ? 'first_campaign' : 'utm_campaign';
  const n = async (sql, args) => Number((await one(sql, args)).c || 0);
  const paidWhere = `payment_status = 'paid' AND paid_at BETWEEN ? AND ?`;
  const rev = await one(`SELECT COUNT(*) c, COALESCE(SUM(total_cents),0) revenue, COALESCE(SUM(subtotal_cents),0) subtotal, COALESCE(SUM(shipping_cents),0) shipping_charged, COALESCE(SUM(qty),0) magnets,
      COALESCE(SUM(cogs_cents),0) cogs, COALESCE(SUM(fee_cents),0) fees, COALESCE(SUM(ship_cost_cents),0) ship_cost, COALESCE(SUM(extra_cost_cents),0) extra_cost FROM orders WHERE ${paidWhere}`, [fromTs, toTs]);
  const spend = await one(`SELECT COALESCE(SUM(spend_cents),0) c, COALESCE(SUM(clicks),0) clicks, COALESCE(SUM(impressions),0) impressions FROM ad_spend WHERE date BETWEEN ? AND ?`, [from, to]);
  const visitors = await n(`SELECT COUNT(DISTINCT vid) c FROM events WHERE name = 'page_view' AND created_at BETWEEN ? AND ?`, [fromTs, toTs]);
  const sessions = await n(`SELECT COUNT(DISTINCT session_id) c FROM events WHERE name = 'page_view' AND created_at BETWEEN ? AND ?`, [fromTs, toTs]);
  const newVisitors = await n(`SELECT COUNT(*) c FROM visitors WHERE created_at BETWEEN ? AND ?`, [fromTs, toTs]);
  const created = await n(`SELECT COUNT(*) c FROM orders WHERE created_at BETWEEN ? AND ?`, [fromTs, toTs]);
  const unpaid = await n(`SELECT COUNT(*) c FROM orders WHERE payment_status = 'unpaid' AND status != 'cancelled' AND created_at BETWEEN ? AND ?`, [fromTs, toTs]);
  const orders = Number(rev.c), revenue = money0(rev.revenue), spendC = money0(spend.c);
  const gross = revenue - money0(rev.cogs) - money0(rev.fees) - money0(rev.ship_cost) - money0(rev.extra_cost);
  const totals = {
    from, to, model, visitors, sessions, new_visitors: newVisitors, orders, orders_created: created, unpaid, magnets: Number(rev.magnets),
    revenue_cents: revenue, aov_cents: orders ? Math.round(revenue / orders) : 0,
    conversion_pct: visitors ? +(100 * orders / visitors).toFixed(2) : 0,
    spend_cents: spendC, clicks: Number(spend.clicks), impressions: Number(spend.impressions),
    roas: spendC ? +(revenue / spendC).toFixed(2) : null, cpa_cents: spendC && orders ? Math.round(spendC / orders) : null, cpc_cents: spendC && Number(spend.clicks) ? Math.round(spendC / Number(spend.clicks)) : null,
    cogs_cents: money0(rev.cogs), fees_cents: money0(rev.fees), ship_cost_cents: money0(rev.ship_cost), extra_cost_cents: money0(rev.extra_cost), shipping_charged_cents: money0(rev.shipping_charged),
    gross_profit_cents: gross, net_profit_cents: gross - spendC,
    gross_margin_pct: revenue ? Math.round(100 * gross / revenue) : 0, net_margin_pct: revenue ? Math.round(100 * (gross - spendC) / revenue) : 0
  };
  const steps = [['page_view', 'Visited'], ['builder_view', 'Opened builder'], ['size_selected', 'Picked a size'], ['photos_added', 'Added photos'], ['checkout_started', 'Hit pay'], ['order_created', 'Order created'], ['order_paid', 'Paid']];
  const funnel = [];
  for (const [name, label] of steps) {
    const c = name === 'order_paid'
      ? await n(`SELECT COUNT(DISTINCT COALESCE(vid, 'o' || id)) c FROM orders WHERE ${paidWhere}`, [fromTs, toTs])
      : await n(`SELECT COUNT(DISTINCT vid) c FROM events WHERE name = ? AND created_at BETWEEN ? AND ?`, [name, fromTs, toTs]);
    funnel.push({ name, label, count: c, pct_of_prev: funnel.length && funnel[funnel.length - 1].count ? Math.round(100 * c / funnel[funnel.length - 1].count) : (funnel.length ? 0 : 100), pct_of_top: funnel.length && funnel[0].count ? +(100 * c / funnel[0].count).toFixed(1) : 100 });
  }
  const ordRows = await all(`SELECT COALESCE(${srcCol}, '(direct)') source, COALESCE(${medCol}, '(none)') medium, ${campCol} campaign, COUNT(*) orders, SUM(total_cents) revenue, SUM(COALESCE(cogs_cents,0) + COALESCE(fee_cents,0) + COALESCE(ship_cost_cents,0) + COALESCE(extra_cost_cents,0)) costs FROM orders WHERE ${paidWhere} GROUP BY 1, 2, 3`, [fromTs, toTs]);
  const visRows = await all(`SELECT COALESCE(source, '(direct)') source, COALESCE(medium, '(none)') medium, campaign, COUNT(DISTINCT vid) visitors FROM events WHERE name = 'page_view' AND created_at BETWEEN ? AND ? GROUP BY 1, 2, 3`, [fromTs, toTs]);
  const spendRows = await all(`SELECT platform, campaign, SUM(spend_cents) spend, SUM(COALESCE(clicks,0)) clicks FROM ad_spend WHERE date BETWEEN ? AND ? GROUP BY 1, 2`, [from, to]);
  const group = (keyFn, labelFn) => {
    const m = new Map();
    const get = (k, label) => { if (!m.has(k)) m.set(k, { key: k, label, visitors: 0, orders: 0, revenue_cents: 0, costs_cents: 0, spend_cents: 0, clicks: 0 }); return m.get(k); };
    for (const r of visRows) { const k = keyFn(r); if (k != null) get(k, labelFn(r)).visitors += Number(r.visitors); }
    for (const r of ordRows) { const k = keyFn(r); if (k == null) continue; const g = get(k, labelFn(r)); g.orders += Number(r.orders); g.revenue_cents += Number(r.revenue); g.costs_cents += Number(r.costs); }
    return m;
  };
  const finish = m => [...m.values()].map(g => ({ ...g, conversion_pct: g.visitors ? +(100 * g.orders / g.visitors).toFixed(2) : null, aov_cents: g.orders ? Math.round(g.revenue_cents / g.orders) : 0,
    roas: g.spend_cents ? +(g.revenue_cents / g.spend_cents).toFixed(2) : null, cpa_cents: g.spend_cents && g.orders ? Math.round(g.spend_cents / g.orders) : null,
    profit_cents: g.revenue_cents - g.costs_cents - g.spend_cents })).sort((a, b) => b.revenue_cents - a.revenue_cents || b.visitors - a.visitors);
  const byChannel = group(r => channelOf(r.source, r.medium), r => channelOf(r.source, r.medium));
  const bySource = group(r => `${r.source} / ${r.medium}`, r => `${r.source} / ${r.medium}`);
  const byCampaign = group(r => r.campaign ? String(r.campaign).toLowerCase() : null, r => r.campaign);
  const platformSpend = {};
  for (const s of spendRows) { platformSpend[s.platform] = (platformSpend[s.platform] || 0) + Number(s.spend); const c = s.campaign ? s.campaign.toLowerCase() : null; if (c && byCampaign.has(c)) { const g = byCampaign.get(c); g.spend_cents += Number(s.spend); g.clicks += Number(s.clicks); } else if (c) { byCampaign.set(c, { key: c, label: s.campaign, visitors: 0, orders: 0, revenue_cents: 0, costs_cents: 0, spend_cents: Number(s.spend), clicks: Number(s.clicks) }); } }
  for (const [k, g] of bySource) { const plat = platformOf(k.split(' / ')[0]); const paid = /Paid/.test(channelOf(...k.split(' / '))); if (paid && platformSpend[plat]) { g.spend_cents += platformSpend[plat]; platformSpend[plat] = 0; } }
  for (const [plat, left] of Object.entries(platformSpend)) if (left) { const ch = /google|microsoft/.test(plat) ? 'Paid Search' : 'Paid Social'; const g = byChannel.get(ch) || (byChannel.set(ch, { key: ch, label: ch, visitors: 0, orders: 0, revenue_cents: 0, costs_cents: 0, spend_cents: 0, clicks: 0 }), byChannel.get(ch)); g.spend_cents += left; }
  for (const [k, g] of bySource) { const ch = channelOf(...k.split(' / ')); if (g.spend_cents) { const c = byChannel.get(ch); if (c) c.spend_cents += g.spend_cents; } }
  const days = [];
  for (let d = new Date(from + 'T00:00:00Z'); d <= new Date(to + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) days.push(d.toISOString().slice(0, 10));
  const dRev = Object.fromEntries((await all(`SELECT substr(paid_at,1,10) d, COUNT(*) orders, SUM(total_cents) revenue FROM orders WHERE ${paidWhere} GROUP BY 1`, [fromTs, toTs])).map(r => [r.d, r]));
  const dVis = Object.fromEntries((await all(`SELECT substr(created_at,1,10) d, COUNT(DISTINCT vid) visitors FROM events WHERE name = 'page_view' AND created_at BETWEEN ? AND ? GROUP BY 1`, [fromTs, toTs])).map(r => [r.d, r]));
  const dSp = Object.fromEntries((await all(`SELECT date d, SUM(spend_cents) spend FROM ad_spend WHERE date BETWEEN ? AND ? GROUP BY 1`, [from, to])).map(r => [r.d, r]));
  const daily = days.map(d => ({ date: d, orders: Number(dRev[d]?.orders || 0), revenue_cents: Number(dRev[d]?.revenue || 0), visitors: Number(dVis[d]?.visitors || 0), spend_cents: Number(dSp[d]?.spend || 0) }));
  const landing = await all(`SELECT COALESCE(page, '/') page, COUNT(DISTINCT vid) visitors FROM events WHERE name = 'page_view' AND created_at BETWEEN ? AND ? AND (session_id, id) IN (SELECT session_id, MIN(id) FROM events WHERE name = 'page_view' AND created_at BETWEEN ? AND ? GROUP BY session_id) GROUP BY 1 ORDER BY 2 DESC LIMIT 12`, [fromTs, toTs, fromTs, toTs]).catch(() => []);
  const referrers = await all(`SELECT last_referrer ref, COUNT(*) visitors FROM visitors WHERE last_referrer IS NOT NULL AND last_seen_at BETWEEN ? AND ? GROUP BY 1 ORDER BY 2 DESC LIMIT 12`, [fromTs, toTs]);
  const byBundle = await all(`SELECT bundle_name, COUNT(*) orders, SUM(total_cents) revenue, SUM(COALESCE(cogs_cents,0)) cogs, SUM(COALESCE(fee_cents,0) + COALESCE(ship_cost_cents,0) + COALESCE(extra_cost_cents,0)) other FROM orders WHERE ${paidWhere} GROUP BY 1 ORDER BY 3 DESC`, [fromTs, toTs]);
  const byDevice = await all(`SELECT COALESCE(device, 'unknown') device, COUNT(DISTINCT vid) visitors FROM events WHERE name = 'page_view' AND created_at BETWEEN ? AND ? GROUP BY 1`, [fromTs, toTs]);
  const abandoned = await all(`SELECT COALESCE(${srcCol}, '(direct)') source, COALESCE(${medCol}, '(none)') medium, COUNT(*) c, SUM(total_cents) value FROM orders WHERE payment_status = 'unpaid' AND created_at BETWEEN ? AND ? GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 10`, [fromTs, toTs]);
  return { totals, funnel, channels: finish(byChannel), sources: finish(bySource), campaigns: finish(byCampaign), daily, landing, referrers, bundles: byBundle.map(b => ({ ...b, profit_cents: Number(b.revenue) - Number(b.cogs) - Number(b.other) })), devices: byDevice, abandoned };
}

// ---- ad spend ----
const spendList = async q => { const { from, to } = dateRange(q); return all(`SELECT * FROM ad_spend WHERE date BETWEEN ? AND ? ORDER BY date DESC, id DESC LIMIT 500`, [from, to]); };
async function spendAdd(b) {
  const date = String(b.date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('date must be YYYY-MM-DD');
  const platform = PLATFORMS.includes(String(b.platform || '').toLowerCase()) ? String(b.platform).toLowerCase() : 'other';
  const spend = Math.round(Number(String(b.spend ?? b.spend_cents / 100 ?? 0).replace(/[$,]/g, '')) * 100);
  if (!(spend >= 0)) throw new Error('spend must be a number');
  const r = await run(`INSERT INTO ad_spend (date, platform, campaign, spend_cents, clicks, impressions, notes) VALUES (?, ?, ?, ?, ?, ?, ?)`, [date, platform, (b.campaign || '').trim() || null, spend, b.clicks != null && b.clicks !== '' ? Number(b.clicks) : null, b.impressions != null && b.impressions !== '' ? Number(b.impressions) : null, (b.notes || '').trim() || null]);
  return r.lastInsertRowid;
}
async function spendImport(csv) {
  const lines = String(csv || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length < 2) throw new Error('Paste a header row plus at least one data row');
  const split = l => l.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map(c => c.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"').trim()).filter((c, i, a) => i < a.length - 1 || c !== '');
  const head = split(lines[0]).map(h => h.toLowerCase().replace(/[^a-z]/g, ''));
  const idx = k => head.findIndex(h => h.startsWith(k));
  const I = { date: idx('date') >= 0 ? idx('date') : idx('day'), platform: idx('platform') >= 0 ? idx('platform') : idx('source'), campaign: idx('campaign'), spend: idx('spend') >= 0 ? idx('spend') : idx('cost') >= 0 ? idx('cost') : idx('amount'), clicks: idx('click'), impressions: idx('impr'), notes: idx('note') };
  if (I.date < 0 || I.spend < 0) throw new Error('Need at least "date" and "spend" columns');
  let n = 0;
  for (const l of lines.slice(1)) {
    const c = split(l);
    const raw = c[I.date] || '';
    const m = raw.match(/(\d{4})-(\d{2})-(\d{2})/) || raw.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    const date = m ? (m[0].includes('/') ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : m[0]) : null;
    if (!date) continue;
    await spendAdd({ date, platform: I.platform >= 0 ? c[I.platform] : 'other', campaign: I.campaign >= 0 ? c[I.campaign] : '', spend: c[I.spend], clicks: I.clicks >= 0 ? c[I.clicks] : '', impressions: I.impressions >= 0 ? c[I.impressions] : '', notes: I.notes >= 0 ? c[I.notes] : '' });
    n++;
  }
  return n;
}

module.exports = { normTouch, channelOf, platformOf, PLATFORMS, recordEvent, attributionFor, summary, dateRange, spendList, spendAdd, spendImport, requestMeta, resolveVid, resolveIdentity, identify, mergeVisitors, visitorsList, visitorDetail, parseUA, ipLookup };
