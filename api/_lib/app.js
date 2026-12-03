// Express app — exported for Vercel's single function (api/index.js, fed by vercel.json rewrites) and local dev.
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');

const { STATUSES, STATUS_LABEL, DB_MODE, all, one, run, logActivity } = require('./db');
const { queueSms, queueEmail, normalizePhone, providers } = require('./notify');
const catalog = require('./catalog');
const storage = require('./storage');
const paypal = require('./paypal');
const emails = require('./emails');
const scheduler = require('./scheduler');
const marketing = require('./marketing');
const costs = require('./costs');
const mock = require('./mock');
const inbox = require('./inbox');
const receipts = require('./receipts');
const shipments = require('./shipments');
const customers = require('./customers');
const { loadOrder, ensureCheckout, settlePayPal, markPaid, setStatus, publicView, orderEvent } = require('./orders');
const { randomToken, orderNo, looksLikeEmail, money, carrierFor, trackingUrl, siteUrl } = require('./util');

const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || process.env.OWNER_EMAIL || 'admin@localhost').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'changeme';
const SESSION_SECRET = process.env.SESSION_SECRET || 'dev-secret';
const CRON_SECRET = process.env.CRON_SECRET;
const OWNER_PHONE = process.env.OWNER_PHONE;
const OWNER_EMAIL = process.env.OWNER_EMAIL;
const TW_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
const US_STATES = 'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR'.split(' ');

const app = express();
app.set('trust proxy', 1);
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const STORE = require('../../store.config');
// Admin pages, with the shop's name filled in ({{STORE_NAME}} etc. in api/_lib/ui/*.html).
const htmlText = s => String(s).replace(/[&<>"`\\]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '`': '&#96;', '\\': '&#92;' }[c]));
const UI_TOKENS = { NAME: STORE.name, SHORT: STORE.shortName, LOGO: STORE.logo.word, DOMAIN: STORE.domain, LOCAL_NOTE: STORE.local.note };
// {{STORE_X}} is escaped for HTML; {{STORE_X_JS}} for inside a quoted JavaScript string.
const jsText = s => String(s).replace(/[\\'"`]/g, c => '\\' + c).replace(/\$\{/g, '\\${').replace(/</g, '\\x3c').replace(/\r?\n/g, '\\n');
const renderUi = name => fs.readFileSync(path.join(__dirname, 'ui', name), 'utf8')
  .replace(/\{\{STORE_([A-Z_]+?)(_JS)?\}\}/g, (m, k, js) => k in UI_TOKENS ? (js ? jsText : htmlText)(UI_TOKENS[k]) : m);
const ui = renderUi;

// Vercel routes every /api/* and /admin* request to this one function (api/index.js) via vercel.json rewrites,
// passing the original path as ?__p=. Restore it so Express routing below sees the real URL.
app.use((req, res, next) => {
  const qs = req.url.split('?')[1] || '';
  if (qs.includes('__p=')) {
    const sp = new URLSearchParams(qs);
    const p = sp.get('__p');
    sp.delete('__p');
    if (p && p.startsWith('/') && (req.path === '/api' || req.path === '/api/' || req.path === '/')) req.url = p + (sp.toString() ? '?' + sp.toString() : '');
  }
  next();
});

// Resend webhooks are signed over the exact bytes sent, so keep the raw body for that route.
app.use(express.json({ limit: '300kb', verify: (req, res, buf) => { if (req.url.startsWith('/api/resend/')) req.rawBody = buf.toString('utf8'); } }));
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());

// =====================================================================
// PAYPAL WEBHOOK (optional — the thank-you page already captures on return; this catches customers who close the tab)
// PayPal → Developer Dashboard → Webhooks → URL /api/paypal/webhook, events CHECKOUT.ORDER.APPROVED + PAYMENT.CAPTURE.COMPLETED,
// then set PAYPAL_WEBHOOK_ID.
// =====================================================================
app.post('/api/paypal/webhook', wrap(async (req, res) => {
  let event;
  try { event = await paypal.verifyWebhook(req.headers, req.body); }
  catch (e) { console.error('paypal webhook', e.message); return res.status(400).json({ error: e.message }); }
  const r = event.resource || {};
  let paypalOrderId = null;
  if (event.event_type === 'CHECKOUT.ORDER.APPROVED') paypalOrderId = r.id;
  else if (event.event_type === 'PAYMENT.CAPTURE.COMPLETED') paypalOrderId = r.supplementary_data?.related_ids?.order_id || null;
  let order = paypalOrderId ? await one(`SELECT * FROM orders WHERE paypal_order_id = ?`, [paypalOrderId]) : null;
  const custom = r.custom_id || r.purchase_units?.[0]?.custom_id;
  if (!order && custom) order = await one(`SELECT * FROM orders WHERE id = ?`, [Number(custom)]);
  if (order) { try { await settlePayPal(order); } catch (e) { console.error('settle via webhook', e.message); } }
  res.json({ received: true });
}));

// ---- CORS (only needed if site and API are on different origins) ----
app.use('/api/public', (req, res, next) => {
  const origin = req.headers.origin;
  if (origin && (ORIGINS.includes(origin) || ORIGINS.length === 0)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-Px-W,X-Px-H');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const orderLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false });
const uploadLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 200, standardHeaders: true, legacyHeaders: false });
const contactLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10 });
const eventLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 900, standardHeaders: false, legacyHeaders: false });

// =====================================================================
// PUBLIC
// =====================================================================
// Funnel + attribution events from track.js (sendBeacon). Never fails the page.
app.post('/api/public/events', eventLimiter, express.text({ type: 'text/plain', limit: '20kb' }), wrap(async (req, res) => {
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = null; } }
  if (b && typeof b === 'object') {
    const r = await marketing.recordEvent(b, marketing.requestMeta(req)).catch(e => { console.error('event', e.message); return null; });
    // First-party id cookie (readable by track.js): survives a localStorage wipe, 400 days. On a fingerprint re-link this hands the
    // browser its old id back.
    if (r && r.vid) res.cookie('magis_vid', r.vid, { maxAge: 400 * 86400 * 1000, sameSite: 'lax', secure: req.secure || req.headers['x-forwarded-proto'] === 'https', path: '/' });
  }
  res.status(204).end();
}));
// Placeholder "logo" for mock business orders (api/_lib/mock.js) — a plain SVG built from the query string.
app.get('/api/public/mock-logo.svg', (req, res) => { res.setHeader('Cache-Control', 'public, max-age=31536000, immutable'); res.type('image/svg+xml').send(mock.logoSvg(req.query)); });
// Short cache: shipping prices come from admin settings, and the order is priced again on the server anyway.
app.get('/api/public/catalog', wrap(async (req, res) => {
  res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=60');
  const local = await costs.localDelivery();
  res.json({ ...catalog.publicCatalog(await costs.shippingConfig()), local_delivery: local.enabled ? { miles: local.miles, zips: local.zips, area: STORE.local.area, area_short: STORE.local.areaShort } : null,
    payments: paypal.enabled() ? 'paypal' : 'manual', storage: storage.enabled() });
}));

// ---- ChatGPT product feed (api/_lib/feed.js). Submit /feeds/chatgpt.jsonl.gz as the hosted URL in ChatGPT Business Hub. ----
const feed = require('./feed');
const feedHeaders = (res, type, name) => { res.setHeader('Content-Type', type); res.setHeader('Cache-Control', 'public, s-maxage=900, stale-while-revalidate=900'); if (name) res.setHeader('Content-Disposition', `inline; filename="${name}"`); };
app.get('/feeds/chatgpt.jsonl.gz', wrap(async (req, res) => { feedHeaders(res, 'application/gzip', 'chatgpt.jsonl.gz'); res.send(await feed.jsonlGz()); }));
app.get('/feeds/chatgpt.jsonl', wrap(async (req, res) => { feedHeaders(res, 'application/x-ndjson; charset=utf-8'); res.send(await feed.jsonl()); }));
app.get('/feeds/chatgpt.csv', wrap(async (req, res) => { feedHeaders(res, 'text/csv; charset=utf-8', 'chatgpt.csv'); res.send(await feed.csv()); }));

// Browser sends the already-cropped JPEG as the raw request body.
app.post('/api/public/uploads', uploadLimiter, express.raw({ type: () => true, limit: '4mb' }), wrap(async (req, res) => {
  if (!storage.enabled()) return res.status(503).json({ error: 'Photo storage is not configured yet. Please try again later.' });
  const buf = req.body;
  const type = storage.imageType(buf);
  if (!type) return res.status(400).json({ error: 'That file is not a JPEG, PNG or WebP image.' });
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[type];
  const d = new Date();
  const key = `orders/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${randomToken(10)}.${ext}`;
  const { key: storedKey, url } = await storage.putObject(key, buf, type);
  const px_w = Number(req.headers['x-px-w']) || null, px_h = Number(req.headers['x-px-h']) || null;
  await run(`INSERT INTO uploads (key, url, bytes, px_w, px_h) VALUES (?, ?, ?, ?, ?)`, [storedKey, url, buf.length, px_w, px_h]);
  res.json({ key: storedKey, url, bytes: buf.length });
}));

app.post('/api/public/orders', orderLimiter, wrap(async (req, res) => {
  const b = req.body || {};
  if (b.website) return res.json({ ok: true, order_no: 'MG-0000' }); // honeypot
  const bad = msg => res.status(400).json({ error: msg });

  // ---- pricing ----
  const q = catalog.quote(b.bundle, b.qty, { ship: await costs.shippingConfig() });   // shipping by estimated weight
  if (!q) return bad('Please pick a size and pack.');

  // ---- customer ----
  const name = String(b.name || '').trim().slice(0, 120);
  const email = String(b.email || '').trim().toLowerCase().slice(0, 200);
  const phone = b.phone ? normalizePhone(String(b.phone).trim().slice(0, 30)) : null;
  const address1 = String(b.address1 || '').trim().slice(0, 200);
  const address2 = String(b.address2 || '').trim().slice(0, 200) || null;
  const city = String(b.city || '').trim().slice(0, 100);
  const state = String(b.state || '').trim().toUpperCase().slice(0, 2);
  const zip = String(b.zip || '').trim().slice(0, 12);
  if (!name) return bad('Please enter your name.');
  if (!looksLikeEmail(email)) return bad('Please enter a valid email so we can send your confirmation.');
  if (!address1 || !city || !state || !zip) return bad('Please fill in your full shipping address.');
  if (!US_STATES.includes(state)) return bad('We currently ship within the US only.');
  if (!/^\d{5}(-\d{4})?$/.test(zip)) return bad('Please enter a valid ZIP code.');

  // ---- delivery: shipped (priced by weight) or local (free, hand-delivered near you: store.config.js → local) ----
  let delivery = 'ship';
  if (b.delivery === 'local') {
    const local = await costs.localDelivery();
    if (!local.enabled || !local.zips.includes(zip.slice(0, 5))) return bad(`Free local delivery is only for addresses within about ${local.miles} miles of ${STORE.local.area}. Please choose shipping.`);
    delivery = 'local'; q.shipping_cents = 0; q.total_cents = q.subtotal_cents;
  }

  // ---- photos: must be uploads we issued, unclaimed, and add up to the pack size ----
  const items = Array.isArray(b.photos) ? b.photos : [];
  if (!items.length) return bad('Add your photos before checking out.');
  let total = 0;
  const rows = [];
  for (const it of items) {
    const copies = Math.max(1, Math.min(1000, Math.floor(Number(it.copies)) || 1));   // bulk orders repeat a logo 50+ times
    const orientation = it.orientation === 'landscape' ? 'landscape' : 'portrait';
    const up = await one(`SELECT * FROM uploads WHERE key = ? AND order_id IS NULL`, [String(it.key || '')]);
    if (!up) return bad('One of your photos expired or failed to upload. Please re-add it.');
    const ps = catalog.printSize(q.bundle, orientation);
    for (let i = 0; i < copies; i++) rows.push({ url: up.url, key: up.key, px_w: ps.px_w, px_h: ps.px_h, orientation });
    total += copies;
  }
  if (total !== q.tier.qty) return bad(`This pack holds ${q.tier.qty} magnets — you have ${total} photo${total === 1 ? '' : 's'} selected.`);

  // ---- create ----
  const token = randomToken();
  if (!b.lt && b.utm_source) b.lt = { source: b.utm_source, medium: b.utm_medium, campaign: b.utm_campaign };   // older cached builder
  const meta = marketing.requestMeta(req);
  b.vid = await marketing.resolveVid(b, meta);
  const at = marketing.attributionFor(b);
  at.device = at.device || (/Mobi|Android/i.test(meta.ua) ? 'mobile' : 'desktop');
  const r = await run(`INSERT INTO orders (order_no, token, name, email, phone, address1, address2, city, state, zip, bundle_key, bundle_name, qty, subtotal_cents, shipping_cents, total_cents, gift_note, source,
      utm_source, utm_medium, utm_campaign, utm_term, utm_content, gclid, fbclid, ttclid, first_source, first_medium, first_campaign, landing_page, referrer, device, vid, session_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ['tmp', token, name, email, phone, address1, address2, city, state, zip, q.bundle.key, q.bundle.name, q.tier.qty, q.subtotal_cents, q.shipping_cents, q.total_cents,
     String(b.gift_note || '').trim().slice(0, 300) || null, String(b.source || 'website').slice(0, 60),
     at.utm_source, at.utm_medium, at.utm_campaign, at.utm_term, at.utm_content, at.gclid, at.fbclid, at.ttclid, at.first_source, at.first_medium, at.first_campaign, at.landing_page, at.referrer, at.device, at.vid, at.session_id]);
  const id = r.lastInsertRowid;
  const no = orderNo(id);
  await run(`UPDATE orders SET order_no = ?, delivery = ? WHERE id = ?`, [no, delivery, id]);
  await orderEvent({ id, vid: at.vid, session_id: at.session_id, utm_source: at.utm_source, utm_medium: at.utm_medium, utm_campaign: at.utm_campaign, device: at.device }, 'order_created');
  if (at.vid) { const sv = await marketing.identify(at.vid, { email, name }); if (sv && sv !== at.vid) await run(`UPDATE orders SET vid = ? WHERE id = ?`, [sv, id]); }
  for (let i = 0; i < rows.length; i += 100) {   // 100 rows per statement: a 1000-magnet bulk order stays well inside the function time limit
    const chunk = rows.slice(i, i + 100);
    await run(`INSERT INTO order_photos (order_id, position, url, key, px_w, px_h, orientation) VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
      chunk.flatMap((p, j) => [id, i + j, p.url, p.key, p.px_w, p.px_h, p.orientation]));
  }
  await run(`UPDATE uploads SET order_id = ? WHERE key IN (${items.map(() => '?').join(',')})`, [id, ...items.map(it => String(it.key))]);
  await logActivity(id, 'system', `Order placed via ${b.source || 'website'} — ${q.tier.qty}× ${q.bundle.name}${q.tier.bulk ? ' (bulk)' : ''}, ${money(q.total_cents)}${delivery === 'local' ? ' with free local delivery 🚗' : ` incl. ${money(q.shipping_cents)} shipping`}`);

  const order = await loadOrder(id);
  let checkout_url = null;
  if (paypal.enabled()) {
    try { checkout_url = await ensureCheckout(order); }
    catch (e) { console.error('checkout', e.message); await logActivity(id, 'system', `PayPal error: ${e.message}`); }
  }
  if (!checkout_url) {
    // Manual-payment mode (or PayPal hiccup): tell the customer + owner, admin marks paid.
    await queueEmail(order.email, emails.orderReceivedUnpaid(order), { order_id: id });
    if (OWNER_EMAIL) await queueEmail(OWNER_EMAIL, emails.ownerOrderUnpaid(order), { order_id: id, kind: 'alert' });
    if (OWNER_PHONE) await queueSms(OWNER_PHONE, `🕒 ${STORE.shortName} order ${no} needs a payment link: ${order.qty}× ${order.bundle_name} · ${money(order.total_cents)} · ${order.name} ${order.email}`, { order_id: id, kind: 'alert' });
  }
  res.json({ ok: true, order_no: no, token, checkout_url, status_url: `${siteUrl()}/thank-you?o=${no}&t=${token}` });
}));

// Customer status page. Token in query keeps order numbers from being browsable.
async function findPublicOrder(req, res) {
  const o = await loadOrder(String(req.params.no || ''));
  if (!o || !req.query.t || o.token !== req.query.t) { res.status(404).json({ error: 'Order not found.' }); return null; }
  return o;
}
app.get('/api/public/orders/:no', wrap(async (req, res) => {
  let o = await findPublicOrder(req, res);
  if (!o) return;
  // Customer just came back from PayPal: capture the approved payment now. No webhook needed.
  if (o.payment_status !== 'paid' && o.paypal_order_id && paypal.enabled()) {
    try { if (await settlePayPal(o)) o = await loadOrder(o.id); } catch (e) { console.error('settle', e.message); }
  }
  res.json(publicView(o));
}));
app.post('/api/public/orders/:no/checkout', orderLimiter, wrap(async (req, res) => {
  req.query.t = req.body?.t || req.query.t;
  const o = await findPublicOrder(req, res);
  if (!o) return;
  if (o.payment_status === 'paid') return res.json({ paid: true });
  if (o.status === 'cancelled') return res.status(410).json({ error: 'This order was cancelled. Start a fresh one any time.' });
  const url = await ensureCheckout(o);
  if (!url) return res.status(503).json({ error: 'Online payment is not available right now. We will email you a payment link.' });
  res.json({ url });
}));

app.post('/api/public/contact', contactLimiter, wrap(async (req, res) => {
  const b = req.body || {};
  if (b.website) return res.json({ ok: true });
  const name = String(b.name || '').trim().slice(0, 120), email = String(b.email || '').trim().slice(0, 200), message = String(b.message || '').trim().slice(0, 3000);
  if (!name || !looksLikeEmail(email) || !message) return res.status(400).json({ error: 'Name, a valid email and a message are required.' });
  b.vid = await marketing.resolveVid(b, marketing.requestMeta(req));
  const at = marketing.attributionFor(b);
  const r = await run(`INSERT INTO inquiries (name, email, phone, company, topic, message, utm_source, utm_medium, utm_campaign, vid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [name, email, (b.phone || '').slice(0, 30) || null, (b.company || '').slice(0, 120) || null, (b.topic || '').slice(0, 80) || null, message, at.utm_source, at.utm_medium, at.utm_campaign, at.vid]);
  if (at.vid) { const sv = await marketing.identify(at.vid, { email, name }); if (sv && sv !== at.vid) await run(`UPDATE inquiries SET vid = ? WHERE id = ?`, [sv, r.lastInsertRowid]); }
  const inq = await one(`SELECT * FROM inquiries WHERE id = ?`, [r.lastInsertRowid]);
  if (OWNER_EMAIL) await queueEmail(OWNER_EMAIL, emails.ownerInquiry(inq), { kind: 'alert' });
  if (OWNER_PHONE) await queueSms(OWNER_PHONE, `✉️ ${STORE.shortName} inquiry from ${name} (${email})${inq.topic ? ` — ${inq.topic}` : ''}: ${message.slice(0, 160)}`);
  res.json({ ok: true });
}));

// =====================================================================
// INBOUND SMS (Twilio → Messaging → your number → "A message comes in" → https://<domain>/api/twilio/inbound)
// Customer replies land in admin → Messages and you get an email alert.
// =====================================================================
const twilioSignature = (token, url, params) => crypto.createHmac('sha1', token).update(url + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
app.post('/api/twilio/inbound', wrap(async (req, res) => {
  const b = req.body || {};
  if (TW_TOKEN && twilioSignature(TW_TOKEN, siteUrl() + req.path, b) !== req.headers['x-twilio-signature']) return res.status(403).send('bad signature');
  const from = normalizePhone(b.From), body = String(b.Body || '').trim().slice(0, 1600);
  res.type('text/xml');
  if (!from || !body) return res.send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
  const order = await one(`SELECT * FROM orders WHERE phone = ? ORDER BY id DESC LIMIT 1`, [from]);
  await run(`INSERT INTO outbox (channel, to_addr, from_addr, body, status, sent_at, attempts, direction, kind, read, order_id) VALUES ('sms', ?, ?, ?, 'received', datetime('now'), 0, 'in', 'customer', 0, ?)`, [String(b.To || ''), from, body, order?.id || null]);
  if (order) await logActivity(order.id, 'sms', `Customer texted: ${body.slice(0, 200)}`, 'customer');
  const who = order ? `${order.name} (${order.order_no})` : from;
  if (OWNER_EMAIL) await queueEmail(OWNER_EMAIL, { subject: `💬 Text from ${who}`, text: `${body}\n\nReply in admin → Messages: ${siteUrl()}/admin`, html: emails.layout(`Text from ${emails.esc(who)}`, `<p style="white-space:pre-wrap">${emails.esc(body)}</p><p><a href="${siteUrl()}/admin">Reply in admin → Messages</a></p>`) }, { order_id: order?.id, kind: 'alert' });
  res.send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
}));

// =====================================================================
// INBOUND EMAIL + BOUNCES (Resend → Webhooks → https://<domain>/api/resend/webhook; see api/_lib/inbox.js for setup)
// Customer email replies land in admin → Messages; bounced sends show as failed.
// =====================================================================
app.post('/api/resend/webhook', wrap(async (req, res) => {
  if (!inbox.enabled()) return res.status(503).json({ error: 'RESEND_WEBHOOK_SECRET is not set' });
  if (!inbox.verify(req.headers, req.rawBody)) return res.status(401).json({ error: 'bad signature' });
  res.json({ ok: true, ...(await inbox.handle(req.body)) });
}));

// =====================================================================
// CRON  (vercel.json → /api/cron; Vercel sends Authorization: Bearer CRON_SECRET)
// =====================================================================
app.get('/api/cron', wrap(async (req, res) => {
  if (CRON_SECRET && req.headers.authorization !== `Bearer ${CRON_SECRET}`) return res.status(401).json({ error: 'unauthorized' });
  res.json({ ok: true, ...(await scheduler.tick()) });
}));

// =====================================================================
// ADMIN AUTH
// =====================================================================
const sign = v => crypto.createHmac('sha256', SESSION_SECRET).update(v).digest('hex');
const makeToken = () => { const ts = Date.now().toString(); return `${ts}.${sign(ts)}`; };
function validToken(t) {
  if (!t) return false;
  const [ts, sig] = t.split('.');
  if (!ts || !sig || sign(ts) !== sig) return false;
  return Date.now() - Number(ts) < 30 * 24 * 3600 * 1000;
}
function requireAdmin(req, res, next) {
  if (validToken(req.cookies.magis_admin)) return next();
  if (req.originalUrl.startsWith('/api/admin')) return res.status(401).json({ error: 'unauthorized' });
  res.redirect('/admin/login');
}

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10 });
app.get('/api/ui/login', (req, res) => res.type('html').send(ui('login.html')));
app.post('/api/ui/login', loginLimiter, (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (email === ADMIN_EMAIL && req.body.password === ADMIN_PASSWORD) {
    res.cookie('magis_admin', makeToken(), { httpOnly: true, sameSite: 'lax', secure: req.secure || req.headers['x-forwarded-proto'] === 'https', maxAge: 30 * 24 * 3600 * 1000, path: '/' });
    return res.redirect('/admin');
  }
  res.redirect('/admin/login?err=1');
});
app.post('/api/ui/logout', (req, res) => { res.clearCookie('magis_admin', { path: '/' }); res.redirect('/admin/login'); });
app.get('/api/ui/app', requireAdmin, (req, res) => res.type('html').send(ui('admin.html')));
// Same pages at their friendly URLs (vercel.json rewrites /admin* here; dev.js serves this app directly)
app.get('/admin', requireAdmin, (req, res) => res.type('html').send(ui('admin.html')));
app.get('/admin/login', (req, res) => res.type('html').send(ui('login.html')));
// Print studio — the same file also works opened straight from disk (npm run studio), just without order import.
app.get('/admin/studio', requireAdmin, (req, res) => res.type('html').send(ui('studio.html')));
app.post('/admin/login', loginLimiter, (req, res) => res.redirect(307, '/api/ui/login'));
app.post('/admin/logout', (req, res) => { res.clearCookie('magis_admin', { path: '/' }); res.redirect('/admin/login'); });

// =====================================================================
// ADMIN API
// =====================================================================
const admin = express.Router();
admin.use(requireAdmin);

admin.get('/meta', (req, res) => res.json({ statuses: STATUSES, labels: STATUS_LABEL, payments: paypal.enabled() ? 'paypal' : 'manual', paypal_env: paypal.ENV, storage: storage.enabled(), db: DB_MODE, site: siteUrl(), admin_email: ADMIN_EMAIL, owner_email: OWNER_EMAIL || null, owner_phone: OWNER_PHONE || null, providers: providers(), ipinfo: !!process.env.IPINFO_TOKEN, catalog: catalog.publicCatalog() }));

// ---- Messaging: one conversation per customer (email), SMS to their phone folds into the same thread ----
// Anything addressed to the owner is an alert, never a customer thread (covers rows from before the `kind` column existed).
const OWNER_ADDRS = [OWNER_EMAIL, OWNER_PHONE, ADMIN_EMAIL].filter(Boolean).map(a => a.toLowerCase());
// Hides what we sent to the owner. Inbound rows are kept: their to_addr is our own address (hello@…), which may be an owner address.
const OWNER_SQL = OWNER_ADDRS.length ? `AND (m.direction = 'in' OR lower(m.to_addr) NOT IN (${OWNER_ADDRS.map(() => '?').join(',')}))` : '';
async function contactInfo(contact) {
  const c = String(contact || '').trim().toLowerCase();
  const orders = await all(`SELECT id, order_no, name, email, phone, status, payment_status, total_cents, created_at FROM orders WHERE lower(email) = ? OR phone = ? ORDER BY id DESC`, [c, c]);
  const email = orders[0]?.email?.toLowerCase() || (c.includes('@') ? c : null);
  // Someone who only used the contact form: their name and phone come from the inquiry.
  const inq = email ? await one(`SELECT name, phone FROM inquiries WHERE lower(email) = ? ORDER BY id DESC LIMIT 1`, [email]) : null;
  const phones = [...new Set([...orders.map(o => o.phone), inq?.phone && normalizePhone(inq.phone)].filter(Boolean))];
  if (c && !c.includes('@') && !phones.includes(c)) phones.push(c);
  const addrs = [...new Set([email, ...phones].filter(Boolean).map(a => a.toLowerCase()))];
  return { contact: email || c, email, phones, addrs, orders, name: orders[0]?.name || inq?.name || null };
}
// Contact-form inquiries shown in the conversation as the customer's first message (they live in their own table).
const inquiryMsg = i => ({ id: 'inq' + i.id, inquiry_id: i.id, created_at: i.created_at, channel: 'email', to_addr: '', from_addr: i.email, subject: `Contact form${i.topic ? ' · ' + i.topic : ''}`,
  body: i.message || '', status: i.status === 'new' ? 'new' : 'received', error: null, attempts: 0, direction: 'in', kind: 'inquiry', read: 1, order_id: null, reply_subject: `Re: Your message to ${STORE.shortName}` });
async function messagesFor(info, limit = 300) {
  const ph = info.addrs.length ? info.addrs.map(() => '?').join(',') : `''`;
  const ids = info.orders.length ? info.orders.map(o => o.id).join(',') : '0';
  const msgs = await all(`SELECT m.id, m.created_at, m.channel, m.to_addr, m.from_addr, m.subject, m.body, m.status, m.error, m.attempts, m.direction, m.kind, m.read, m.order_id, m.msg_id, m.ext_id FROM outbox m
    WHERE m.kind != 'alert' ${OWNER_SQL} AND (m.order_id IN (${ids}) OR lower(m.to_addr) IN (${ph}) OR lower(m.from_addr) IN (${ph})) ORDER BY m.id ASC LIMIT ${Number(limit)}`, [...OWNER_ADDRS, ...info.addrs, ...info.addrs]);
  for (const m of msgs) if (m.direction === 'in' && m.channel === 'email') m.reply_subject = /^re:/i.test(m.subject || '') ? m.subject : `Re: ${m.subject || `your email to ${STORE.shortName}`}`;
  if (msgs.length) {
    const atts = await all(`SELECT id, outbox_id, filename, content_type, size, url FROM attachments WHERE outbox_id IN (${msgs.map(() => '?').join(',')}) ORDER BY id`, msgs.map(m => m.id));
    for (const m of msgs) m.attachments = atts.filter(a => a.outbox_id === m.id);
    await inbox.backfillAttachments(msgs);   // emails from before attachments were saved: fetch their files once
  }
  const inqs = info.email ? (await all(`SELECT id, created_at, email, topic, message, status FROM inquiries WHERE lower(email) = ? ORDER BY id`, [info.email])).map(inquiryMsg) : [];
  return inqs.length ? [...msgs, ...inqs].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))) : msgs;
}

// Mock customers (api/_lib/mock.js) have made-up addresses — messages to them are recorded, never delivered.
async function isMockContact(info) {
  const ph = info.addrs.length ? info.addrs.map(() => '?').join(',') : `''`;
  return !!(await one(`SELECT 1 x FROM orders WHERE mock = 1 AND (lower(email) IN (${ph}) OR phone IN (${ph})) UNION SELECT 1 x FROM inquiries WHERE mock = 1 AND lower(email) IN (${ph}) UNION SELECT 1 x FROM visitors WHERE mock = 1 AND lower(email) IN (${ph}) LIMIT 1`, [...info.addrs, ...info.addrs, ...info.addrs, ...info.addrs]));
}

admin.get('/messages/threads', wrap(async (req, res) => {
  const { q = '', filter = 'all' } = req.query;
  const ownerIn = OWNER_ADDRS.length ? `OR lower(m.to_addr) IN (${OWNER_ADDRS.map(() => '?').join(',')})` : '';
  if (filter === 'alert') return res.json({ alerts: await all(`SELECT m.id, m.created_at, m.channel, m.to_addr, m.subject, substr(m.body,1,240) body, m.status, m.error, m.order_id FROM outbox m WHERE m.kind = 'alert' ${ownerIn} ORDER BY m.id DESC LIMIT 150`, OWNER_ADDRS) });
  const rows = await all(`SELECT m.id, m.created_at, m.channel, m.to_addr, m.from_addr, m.subject, substr(m.body,1,140) body, m.status, m.direction, m.kind, m.read, m.order_id, o.email o_email, o.name o_name, o.order_no FROM outbox m LEFT JOIN orders o ON o.id = m.order_id WHERE m.kind != 'alert' ${OWNER_SQL} ORDER BY m.id DESC LIMIT 1500`, OWNER_ADDRS);
  const map = new Map();
  for (const m of rows) {
    const contact = String(m.o_email || (m.direction === 'out' ? m.to_addr : m.from_addr) || '').toLowerCase();
    if (!contact) continue;
    let t = map.get(contact);
    if (!t) { t = { contact, name: m.o_name || null, order_no: m.order_no || null, last_at: m.created_at, last: { channel: m.channel, direction: m.direction, subject: m.subject, body: m.body, status: m.status }, count: 0, unread: 0, failed: 0, channels: new Set() }; map.set(contact, t); }
    t.count++; t.channels.add(m.channel);
    if (m.direction === 'in' && !m.read) t.unread++;
    if (m.status === 'failed') t.failed++;
    if (!t.name && m.o_name) t.name = m.o_name;
    if (!t.order_no && m.order_no) t.order_no = m.order_no;
  }
  // Contact-form inquiries start a conversation too, even before anyone has replied.
  for (const i of await all(`SELECT id, created_at, email, name, topic, message, status FROM inquiries ORDER BY id DESC LIMIT 300`)) {
    const contact = String(i.email || '').toLowerCase(); if (!contact) continue;
    let t = map.get(contact);
    if (!t) { t = { contact, name: i.name, order_no: null, last_at: i.created_at, last: { channel: 'email', direction: 'in', subject: `Contact form${i.topic ? ' · ' + i.topic : ''}`, body: String(i.message || '').slice(0, 140), status: 'received' }, count: 0, unread: 0, failed: 0, channels: new Set(['email']) }; map.set(contact, t); }
    else if (String(i.created_at) > String(t.last_at)) { t.last_at = i.created_at; t.last = { channel: 'email', direction: 'in', subject: `Contact form${i.topic ? ' · ' + i.topic : ''}`, body: String(i.message || '').slice(0, 140), status: 'received' }; }
    t.count++; if (!t.name) t.name = i.name;
  }
  let threads = [...map.values()].map(t => ({ ...t, channels: [...t.channels] })).sort((a, b) => String(b.last_at).localeCompare(String(a.last_at)));
  if (filter === 'unread') threads = threads.filter(t => t.unread);
  if (filter === 'failed') threads = threads.filter(t => t.failed);
  if (q) { const s = q.toLowerCase(); threads = threads.filter(t => t.contact.includes(s) || (t.name || '').toLowerCase().includes(s) || (t.order_no || '').toLowerCase().includes(s)); }
  res.json({ threads });
}));

admin.get('/messages/thread', wrap(async (req, res) => {
  const info = await contactInfo(req.query.contact);
  if (!info.contact) return res.status(400).json({ error: 'contact required' });
  const messages = await messagesFor(info);
  res.json({ ...info, messages, providers: providers() });
}));

// Remove a whole conversation (test threads, spam). Orders and activity logs stay.
admin.delete('/messages/thread', wrap(async (req, res) => {
  const info = await contactInfo(req.query.contact);
  if (!info.contact) return res.status(400).json({ error: 'contact required' });
  const ph = info.addrs.length ? info.addrs.map(() => '?').join(',') : `''`;
  const ids = info.orders.length ? info.orders.map(o => o.id).join(',') : '0';
  const r = await run(`DELETE FROM outbox WHERE order_id IN (${ids}) OR lower(to_addr) IN (${ph}) OR lower(from_addr) IN (${ph})`, [...info.addrs, ...info.addrs]);
  res.json({ ok: true, deleted: r.changes });
}));

// Import any email Resend received that isn't in Messages yet (missed webhooks). Safe to run again.
admin.post('/messages/sync-resend', wrap(async (req, res) => {
  try { res.json(await inbox.syncFromResend()); }
  catch (e) { res.status(e.status || 502).json({ error: e.message }); }
}));

admin.post('/messages/read', wrap(async (req, res) => {
  const info = await contactInfo(req.body?.contact);
  const ph = info.addrs.length ? info.addrs.map(() => '?').join(',') : `''`;
  const ids = info.orders.length ? info.orders.map(o => o.id).join(',') : '0';
  await run(`UPDATE outbox SET read = 1 WHERE direction = 'in' AND read = 0 AND (order_id IN (${ids}) OR lower(from_addr) IN (${ph}))`, info.addrs);
  res.json({ ok: true });
}));

// A file picked in the composer, stored before the message is sent (raw body; X-Filename header). Sent with
// /messages/send { attachment_ids }. Vercel caps a request at ~4.5 MB, so the admin page shrinks big photos first.
const ATTACH_TYPES = /^(image\/(jpeg|png|webp|gif|heic|heif)|application\/pdf|text\/plain|text\/csv)$/;
admin.post('/attachments', express.raw({ type: () => true, limit: '4400kb' }), wrap(async (req, res) => {
  if (!storage.enabled()) return res.status(503).json({ error: 'File storage is not configured.' });
  const buf = req.body, type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ error: 'Empty file' });
  if (!ATTACH_TYPES.test(type)) return res.status(400).json({ error: 'Attach a photo (JPEG, PNG, WebP), a PDF or a text file.' });
  const name = (decodeURIComponent(String(req.headers['x-filename'] || 'file')).replace(/[^\w.\- ]+/g, '_').slice(-80) || 'file').replace(/ /g, '_');
  const d = new Date(), key = `messages/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${randomToken(8)}-${name}`;
  const { key: storedKey, url } = await storage.putObject(key, buf, type);
  const { lastInsertRowid: id } = await run(`INSERT INTO attachments (filename, content_type, size, url, key) VALUES (?, ?, ?, ?, ?)`, [name, type, buf.length, url, storedKey]);
  res.json({ id: Number(id), filename: name, content_type: type, size: buf.length, url });
}));

// ---- Restock receipts (Costs tab): upload → AI reads it → check the lines → add to stock. See api/_lib/receipts.js ----
const withStatus = fn => async (req, res, next) => { try { await fn(req, res); } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); next(e); } };
admin.get('/receipts', wrap(async (req, res) => res.json({ receipts: await receipts.list(), ai: receipts.aiReady() })));
admin.get('/receipts/:id', withStatus(async (req, res) => { const r = await receipts.get(Number(req.params.id)); if (!r) return res.status(404).json({ error: 'not found' }); res.json({ receipt: r, ai: receipts.aiReady() }); }));
admin.post('/receipts', express.raw({ type: () => true, limit: '4400kb' }), wrap(async (req, res) => {
  if (!storage.enabled()) return res.status(503).json({ error: 'File storage is not configured.' });
  const buf = req.body, type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const isPdf = Buffer.isBuffer(buf) && buf.slice(0, 5).toString('latin1') === '%PDF-';
  const img = Buffer.isBuffer(buf) ? storage.imageType(buf) : null;
  if (!isPdf && !img) return res.status(400).json({ error: 'Upload a photo (JPEG, PNG, WebP) or a PDF of the receipt.' });
  const ct = isPdf ? 'application/pdf' : img;
  const name = (decodeURIComponent(String(req.headers['x-filename'] || 'receipt')).replace(/[^\w.\- ]+/g, '_').slice(-80) || 'receipt').replace(/ /g, '_');
  const d = new Date(), key = `receipts/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${randomToken(8)}-${name}`;
  const { key: storedKey, url } = await storage.putObject(key, buf, ct);
  const { lastInsertRowid: id } = await run(`INSERT INTO receipts (filename, content_type, size, url, key) VALUES (?, ?, ?, ?, ?)`, [name, ct || type, buf.length, url, storedKey]);
  res.json({ receipt: await receipts.get(Number(id)), ai: receipts.aiReady() });
}));
// The receipt file through our own origin, so the admin viewer can render/zoom it and read its text (no CORS games).
admin.get('/receipts/:id/file', wrap(async (req, res) => {
  const r = await one(`SELECT url, content_type, filename FROM receipts WHERE id = ?`, [req.params.id]);
  if (!r) return res.status(404).json({ error: 'not found' });
  const { buf } = await storage.readObject(r.url);
  res.setHeader('Content-Type', r.content_type || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${String(r.filename || 'receipt').replace(/"/g, '')}"`);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.send(buf);
}));
admin.post('/receipts/:id/read', withStatus(async (req, res) => res.json({ receipt: await receipts.read(Number(req.params.id)) })));
admin.put('/receipts/:id', withStatus(async (req, res) => res.json({ receipt: await receipts.save(Number(req.params.id), req.body || {}) })));
admin.post('/receipts/:id/apply', withStatus(async (req, res) => res.json({ receipt: await receipts.apply(Number(req.params.id), req.body || {}) })));
admin.delete('/receipts/:id', wrap(async (req, res) => {
  const r = await one(`SELECT url FROM receipts WHERE id = ?`, [req.params.id]);
  if (r) { await storage.deleteObject(r.url); await run(`DELETE FROM receipts WHERE id = ?`, [req.params.id]); }
  res.json({ ok: true });   // stock already added from it stays (its purchase txns keep the note)
}));

// ---- Documents: files kept on a customer (shipping receipts, anything else), optionally tied to an order ----
// Raw body + X-Filename, like /attachments. ?email= (customer) and/or ?order_id=, ?kind=shipping|file
const DOC_TYPES = /^(image\/(jpeg|png|webp|gif|heic|heif)|application\/pdf|text\/plain|text\/csv|application\/msword|application\/vnd\.ms-excel|application\/vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet))$/;
admin.post('/documents', express.raw({ type: () => true, limit: '4400kb' }), wrap(async (req, res) => {
  if (!storage.enabled()) return res.status(503).json({ error: 'File storage is not configured.' });
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ error: 'Empty file' });
  const isPdf = buf.slice(0, 5).toString('latin1') === '%PDF-', img = storage.imageType(buf);
  const type = isPdf ? 'application/pdf' : img || String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!DOC_TYPES.test(type)) return res.status(400).json({ error: 'Upload a photo, PDF, Word, Excel, CSV or text file.' });
  if (req.query.kind === 'shipping' && !isPdf && !img) return res.status(400).json({ error: 'Upload the shipping receipt as a photo (JPEG, PNG, WebP) or a PDF.' });
  const orderId = Number(req.query.order_id) || null, email = String(req.query.email || '').trim().toLowerCase() || null;
  if (!orderId && !email) return res.status(400).json({ error: 'email or order_id required' });
  const name = (decodeURIComponent(String(req.headers['x-filename'] || 'file')).replace(/[^\w.\- ]+/g, '_').slice(-80) || 'file').replace(/ /g, '_');
  const d = new Date(), key = `documents/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${randomToken(8)}-${name}`;
  const { key: storedKey, url } = await storage.putObject(key, buf, type);
  res.json(await shipments.addDocument({ email, order_id: orderId, kind: req.query.kind, filename: name, content_type: type, size: buf.length, url, key: storedKey }));
}));
// Through our own origin: the viewer renders/zooms it and reads its text (pdf.js / OCR) without CORS trouble.
admin.get('/documents/:id/file', wrap(async (req, res) => {
  const d = await one(`SELECT url, content_type, filename FROM documents WHERE id = ?`, [req.params.id]);
  if (!d) return res.status(404).json({ error: 'not found' });
  const { buf } = await storage.readObject(d.url);
  const viewable = /^(image\/(jpeg|png|webp|gif)|application\/pdf|text\/plain)$/.test(d.content_type || '');
  res.setHeader('Content-Type', d.content_type || 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `${viewable ? 'inline' : 'attachment'}; filename="${String(d.filename || 'file').replace(/"/g, '')}"`);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.send(buf);
}));
admin.delete('/documents/:id', wrap(async (req, res) => { await shipments.removeDocument(Number(req.params.id)); res.json({ ok: true }); }));

// ---- Shipments (one per package) and extra order costs. See api/_lib/shipments.js ----
admin.get('/shipments', wrap(async (req, res) => res.json(await shipments.list({ days: req.query.days }))));
// Paid, unshipped orders as a CSV for Pirate Ship's spreadsheet upload (the import back is done in the admin page)
admin.get('/pirateship/export.csv', wrap(async (req, res) => {
  const orderId = Number(req.query.order) || 0, withIds = String(req.query.with || '').split(',').map(Number).filter(Boolean);
  const { csv, count, groups } = await shipments.pirateShipCsv({ orderId, withIds });
  if (orderId && !count) return res.status(404).json({ error: 'Order not found' });
  const name = orderId ? `magis-${groups[0].join('-')}-pirate-ship` : `magis-orders-to-ship-${new Date().toISOString().slice(0, 10)}`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\w.-]/g, '')}.csv"`);
  res.send(csv);
}));
admin.get('/shipments/estimate', wrap(async (req, res) => res.json(await shipments.estimate(req.query.magnets))));
admin.post('/orders/:id/shipments', withStatus(async (req, res) => res.json({ shipment: await shipments.add(Number(req.params.id), req.body || {}) })));
admin.put('/shipments/:id', withStatus(async (req, res) => res.json({ shipment: await shipments.update(Number(req.params.id), req.body || {}) })));
admin.delete('/shipments/:id', wrap(async (req, res) => { await shipments.remove(Number(req.params.id)); res.json({ ok: true }); }));
admin.post('/orders/:id/costs', withStatus(async (req, res) => { await shipments.addCost(Number(req.params.id), req.body || {}); res.json({ ok: true, costs: await shipments.costsFor(Number(req.params.id)) }); }));
admin.delete('/order-costs/:id', wrap(async (req, res) => { await shipments.removeCost(Number(req.params.id)); res.json({ ok: true }); }));

// ---- Customers: everyone who ordered, by email — LTV, orders, messages, documents ----
admin.get('/customers', wrap(async (req, res) => res.json(await customers.list(req.query))));
admin.get('/customers/detail', wrap(async (req, res) => {
  const c = await customers.detail(req.query.email);
  if (!c) return res.status(404).json({ error: 'not found' });
  const info = await contactInfo(c.email);
  res.json({ ...c, contact: info.contact, phones: info.phones, messages: await messagesFor(info, 200), providers: providers() });
}));

// Send from the Messages tab or an order drawer. { order_id | contact, channel: email|sms, subject?, body, attachment_ids? }
admin.post('/messages/send', wrap(async (req, res) => {
  const b = req.body || {};
  const hasFiles = Array.isArray(b.attachment_ids) && b.attachment_ids.length > 0 && b.channel !== 'sms';
  const body = String(b.body || '').trim() || (hasFiles ? 'Attached.' : '');
  if (!body) return res.status(400).json({ error: 'Message is empty' });
  let order = b.order_id ? await loadOrder(Number(b.order_id)) : null;
  const info = await contactInfo(order ? order.email : b.contact);
  if (!order && info.orders[0]) order = await loadOrder(info.orders[0].id);
  const channel = b.channel === 'sms' ? 'sms' : 'email';
  const mk = order ? !!order.mock : await isMockContact(info);
  let to, id;
  if (channel === 'sms') {
    to = (order && order.phone) || info.phones[0];
    if (!to) return res.status(400).json({ error: 'No phone number for this customer' });
    id = await queueSms(to, body, { order_id: order?.id, kind: 'manual', mock: mk });
  } else {
    to = info.email || (looksLikeEmail(b.contact) ? b.contact : null);
    if (!to) return res.status(400).json({ error: 'No email for this customer' });
    const subject = String(b.subject || '').trim() || (order ? `About your ${STORE.shortName} order ${order.order_no}` : `A note from ${STORE.shortName}`);
    // Replying to an email they sent: thread it in their mail app (In-Reply-To / References).
    const ref = b.reply_to_id ? await one(`SELECT msg_id FROM outbox WHERE id = ? AND direction = 'in' AND channel = 'email' AND lower(from_addr) = ?`, [Number(b.reply_to_id), String(to).toLowerCase()]) : null;
    const headers = ref?.msg_id ? { 'In-Reply-To': ref.msg_id, References: ref.msg_id } : undefined;
    const attachment_ids = Array.isArray(b.attachment_ids) ? b.attachment_ids.slice(0, 10) : [];
    id = await queueEmail(to, emails.custom(order || {}, subject, body), { order_id: order?.id, kind: 'manual', mock: mk, headers, attachment_ids });
  }
  if (order) await logActivity(order.id, channel, `${channel === 'email' && b.subject ? b.subject + ' — ' : ''}${body.slice(0, 200)}`, 'admin');
  const sent = await one(`SELECT id, status, error FROM outbox WHERE id = ?`, [id]);
  if (channel === 'email' && sent?.status !== 'failed') await run(`UPDATE inquiries SET status = 'replied' WHERE lower(email) = ? AND status = 'new'`, [String(to).toLowerCase()]);
  res.json({ ok: true, id, to, status: sent?.status, error: sent?.error, contact: info.contact });
}));

admin.get('/orders', wrap(async (req, res) => {
  const { status, q } = req.query;
  let sql = `SELECT o.*, (SELECT COUNT(*) FROM order_photos p WHERE p.order_id = o.id) AS photo_count, (SELECT url FROM order_photos p WHERE p.order_id = o.id ORDER BY position LIMIT 1) AS cover_url FROM orders o WHERE 1=1`;
  const args = [];
  if (status) { sql += ` AND o.status = ?`; args.push(status); }
  if (q) { sql += ` AND (o.order_no LIKE ? OR o.name LIKE ? OR o.email LIKE ? OR o.city LIKE ? OR o.tracking_number LIKE ?)`; const like = `%${q}%`; args.push(like, like, like, like, like); }
  sql += ` ORDER BY o.updated_at DESC LIMIT 500`;
  const rows = await all(sql, args);
  // package weight on each card: what was weighed (logged shipments), else the estimate from the shipping settings
  const ship = await costs.shippingConfig();
  const weighed = new Map((await all(`SELECT order_id, SUM(weight_oz) w FROM shipments WHERE weight_oz > 0 GROUP BY order_id`)).map(r => [r.order_id, Number(r.w)]));
  for (const o of rows) { const w = weighed.get(o.id); o.weight_oz = w || catalog.shippingFor(o.qty, ship).weight_oz; o.weight_actual = !!w; }
  res.json(rows);
}));

admin.get('/orders/:id', wrap(async (req, res) => {
  const o = await loadOrder(Number(req.params.id));
  if (!o) return res.status(404).json({ error: 'not found' });
  o.tracking_url = trackingUrl(o.carrier, o.tracking_number);
  o.status_url = `${siteUrl()}/thank-you?o=${o.order_no}&t=${o.token}`;
  o.paypal_url = o.paypal_capture_id ? paypal.activityUrl(o.paypal_capture_id) : null;
  o.messages = await messagesFor(await contactInfo(o.email), 80);
  o.channel = marketing.channelOf(o.utm_source, o.utm_medium);
  o.bom = await costs.bomUsage(o.bundle_key, o.qty);
  o.cogs_estimate_cents = o.bom.reduce((n, l) => n + l.cents, 0);
  o.fee_estimate_cents = costs.estimateFee(o.total_cents, await costs.getSettings());
  o.shipments = await shipments.forOrders([o.id]);
  o.extra_costs = await shipments.costsFor(o.id);
  o.documents = (await shipments.documentsFor(o.email, [o.id])).filter(d => d.order_id === o.id);
  o.weight_estimate = await shipments.estimate(o.qty);
  // other paid orders waiting for this customer at this address, which can go in the same box
  o.ship_with = o.payment_status === 'paid' && ['paid', 'printing'].includes(o.status) ? await shipments.companions(o.id) : [];
  if (!o.ship_with.length && ['shipped', 'delivered'].includes(o.status)) o.ship_with = await shipments.packageMates(o.id);   // another box for the same orders
  if (o.ship_with.length) { const c = await costs.shippingConfig(); o.ship_weights = { pack_oz: c.pack_oz, per_magnet_oz: c.per_magnet_oz }; }
  const mine = (await all(`SELECT payment_status, total_cents FROM orders WHERE lower(email) = ?`, [String(o.email).toLowerCase()]));
  o.customer = { orders: mine.length, paid_orders: mine.filter(x => x.payment_status === 'paid').length, ltv_cents: mine.filter(x => x.payment_status === 'paid').reduce((n, x) => n + Number(x.total_cents), 0) };
  o.journey = o.vid ? await all(`SELECT id, created_at, session_id, name, page, props, order_id FROM events WHERE vid = ? ORDER BY id DESC LIMIT 60`, [o.vid]) : [];
  o.visitor = o.vid ? await one(`SELECT vid, ip, city, region, country, browser, os, device, sessions, page_views, created_at first_seen, last_seen_at FROM visitors WHERE vid = ?`, [o.vid]) : null;
  res.json(o);
}));

admin.patch('/orders/:id', wrap(async (req, res) => {
  const o = await loadOrder(Number(req.params.id));
  if (!o) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  // cost overrides (any status)
  const costSets = [], costArgs = [];
  for (const k of ['ship_cost_cents', 'cogs_cents', 'fee_cents']) if (k in b && b[k] !== '' && b[k] != null) { costSets.push(`${k} = ?`); costArgs.push(Math.round(Number(b[k])) || 0); }
  if (costSets.length) await run(`UPDATE orders SET ${costSets.join(', ')} WHERE id = ?`, [...costArgs, o.id]);
  // plain field edits
  const allowed = ['name', 'email', 'phone', 'address1', 'address2', 'city', 'state', 'zip', 'notes', 'gift_note', 'carrier', 'tracking_number'];
  const sets = [], args = [];
  for (const k of allowed) if (k in b && b.status === undefined) { sets.push(`${k} = ?`); args.push(k === 'phone' ? normalizePhone(b[k]) : (b[k] === '' ? null : b[k])); }
  if (sets.length) await run(`UPDATE orders SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`, [...args, o.id]);
  // payment toggles
  if (b.payment_status === 'paid' && o.payment_status !== 'paid') await markPaid(o, { actor: 'admin', via: b.via || 'manual' });
  if (b.payment_status === 'refunded' && o.payment_status !== 'refunded') { await run(`UPDATE orders SET payment_status = 'refunded', updated_at = datetime('now') WHERE id = ?`, [o.id]); await logActivity(o.id, 'payment', 'Marked refunded', 'admin'); }
  // status moves (with optional tracking in the same call)
  if (b.status && b.status !== o.status) {
    const extra = {};
    if ('carrier' in b) extra.carrier = b.carrier;
    if ('tracking_number' in b) extra.tracking_number = b.tracking_number;
    await setStatus(o, b.status, 'admin', extra);
  } else if (b.status === o.status && ('tracking_number' in b || 'carrier' in b)) {
    await run(`UPDATE orders SET carrier = ?, tracking_number = ?, updated_at = datetime('now') WHERE id = ?`, [carrierFor(b.carrier, b.tracking_number), b.tracking_number || null, o.id]);
    if (b.resend_shipping && o.status === 'shipped') { const f = await loadOrder(o.id); await queueEmail(f.email, emails.shipped(f), { order_id: o.id, kind: 'manual', mock: !!o.mock }); await logActivity(o.id, 'email', 'Shipping email re-sent', 'admin'); }
  }
  res.json(await loadOrder(o.id));
}));

admin.delete('/orders/:id', wrap(async (req, res) => {
  const o = await loadOrder(Number(req.params.id));
  if (!o) return res.status(404).json({ error: 'not found' });
  for (const p of o.photos) await storage.deleteObject(p.url);
  await run(`DELETE FROM uploads WHERE order_id = ?`, [o.id]);
  await run(`DELETE FROM order_photos WHERE order_id = ?`, [o.id]);
  await run(`DELETE FROM activities WHERE order_id = ?`, [o.id]);
  await run(`DELETE FROM shipments WHERE order_id = ?`, [o.id]);
  await run(`DELETE FROM order_costs WHERE order_id = ?`, [o.id]);
  await run(`UPDATE documents SET order_id = NULL, shipment_id = NULL WHERE order_id = ?`, [o.id]);   // files stay on the customer
  await run(`DELETE FROM orders WHERE id = ?`, [o.id]);
  res.json({ ok: true });
}));

admin.post('/orders/:id/activities', wrap(async (req, res) => {
  const { type = 'note', body } = req.body || {};
  if (!body) return res.status(400).json({ error: 'body required' });
  await logActivity(Number(req.params.id), type, body, 'admin');
  await run(`UPDATE orders SET updated_at = datetime('now') WHERE id = ?`, [req.params.id]);
  res.json({ ok: true });
}));

admin.post('/orders/:id/email', wrap(async (req, res) => {
  const o = await loadOrder(Number(req.params.id));
  if (!o) return res.status(404).json({ error: 'not found' });
  const { subject, body } = req.body || {};
  if (!subject || !body) return res.status(400).json({ error: 'subject and body required' });
  await queueEmail(o.email, emails.custom(o, subject, body), { order_id: o.id, kind: 'manual', mock: !!o.mock });
  await logActivity(o.id, 'email', `${subject} — ${body.slice(0, 200)}`, 'admin');
  res.json({ ok: true });
}));

admin.post('/orders/:id/sms', wrap(async (req, res) => {
  const o = await loadOrder(Number(req.params.id));
  if (!o) return res.status(404).json({ error: 'not found' });
  if (!o.phone) return res.status(400).json({ error: 'no phone on this order' });
  if (!req.body?.body) return res.status(400).json({ error: 'body required' });
  await queueSms(o.phone, req.body.body, { order_id: o.id, kind: 'manual', mock: !!o.mock });
  await logActivity(o.id, 'sms', req.body.body, 'admin');
  res.json({ ok: true });
}));

admin.post('/orders/:id/checkout-link', wrap(async (req, res) => {
  const o = await loadOrder(Number(req.params.id));
  if (!o) return res.status(404).json({ error: 'not found' });
  const url = await ensureCheckout(o);
  if (!url) return res.status(400).json({ error: o.payment_status === 'paid' ? 'already paid' : o.mock ? 'mock order — no PayPal' : 'PayPal not configured' });
  if (req.body?.send) { await queueEmail(o.email, emails.paymentReminder(o, url), { order_id: o.id, kind: 'manual', mock: !!o.mock }); await logActivity(o.id, 'email', 'Payment link sent', 'admin'); }
  res.json({ url });
}));

// Print sheet: every magnet at true physical size (trim + bleed) with a dashed trim line. Print at 100% / "actual size".
admin.get('/orders/:id/sheet', wrap(async (req, res) => {
  const o = await loadOrder(Number(req.params.id));
  if (!o) return res.status(404).send('not found');
  const bundle = catalog.getBundle(o.bundle_key);
  const tiles = o.photos.map((p, i) => {
    const ps = catalog.printSize(bundle, p.orientation);
    return `<figure class="m" style="width:${ps.full_w_in}in;height:${ps.full_h_in}in"><img src="${emails.esc(p.url)}" alt=""><span class="n">${i + 1}</span></figure>`;
  }).join('');
  res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>${o.order_no} print sheet</title>
<style>
@page { size: letter; margin: .4in; }
body { margin:0; font-family: Nunito, 'Segoe UI', Arial, sans-serif; color:#0f3b52; background:#fff; }
.hdr { padding:.5in .4in .2in; display:flex; gap:1rem; align-items:center; flex-wrap:wrap; }
.hdr b { font-size:1.2rem; } .hdr small { color:#567; }
.hdr button { font:inherit; padding:.5rem 1rem; border:2px solid #0f3b52; background:#f5a3c7; border-radius:8px; cursor:pointer; font-weight:800; }
.sheet { display:flex; flex-wrap:wrap; gap:.2in; padding:0 .4in .4in; align-content:flex-start; }
.m { position:relative; margin:0; overflow:hidden; background:#eee; break-inside:avoid; page-break-inside:avoid; }
.m img { width:100%; height:100%; object-fit:cover; display:block; }
.m::after { content:""; position:absolute; inset:${catalog.BLEED_IN}in; border:1px dashed rgba(255,255,255,.85); box-shadow:0 0 0 1px rgba(0,0,0,.25); pointer-events:none; }
.m .n { position:absolute; left:2px; bottom:2px; font-size:7pt; background:rgba(255,255,255,.8); padding:0 3px; border-radius:2px; }
@media print { .hdr { display:none; } .sheet { padding:0; } .m .n { display:none; } }
</style></head><body>
<div class="hdr"><b>${o.order_no}</b> <span>${emails.esc(o.name)} · ${o.qty} × ${emails.esc(o.bundle_name)}</span>
<small>Tiles are trim + ${catalog.BLEED_IN}" bleed per side. Dashed line = cut line. Print at 100% / "Actual size", no "fit to page".</small>
<button onclick="print()">Print</button></div>
<div class="sheet">${tiles}</div></body></html>`);
}));

// ---- Print studio (ui/studio.html): orders waiting to print, and their photos via our own origin so the canvas can read them ----
admin.get('/studio/orders', wrap(async (req, res) => {
  // ?include=<id> adds one order in any status (a reprint opened from its order drawer)
  const orders = await all(`SELECT id, order_no, name, status, bundle_key, bundle_name, qty, mock, paid_at FROM orders WHERE status IN ('paid', 'printing') OR id = ? ORDER BY paid_at LIMIT 100`, [Number(req.query.include) || 0]);
  if (!orders.length) return res.json([]);
  const photos = await all(`SELECT id, order_id, position, orientation, key FROM order_photos WHERE order_id IN (${orders.map(() => '?').join(',')}) ORDER BY order_id, position`, orders.map(o => o.id));
  // trim + bleed the customer cropped to, so the studio can put their framing exactly on the magnet's face
  res.json(orders.map(o => { const b = catalog.getBundle(o.bundle_key); return { ...o, trim_w: b?.w || null, trim_h: b?.h || null, bleed_in: catalog.BLEED_IN, photos: photos.filter(p => p.order_id === o.id) }; }));
}));
admin.get('/studio/photos/:id', wrap(async (req, res) => {
  const p = await one(`SELECT url FROM order_photos WHERE id = ?`, [Number(req.params.id)]);
  if (!p) return res.status(404).json({ error: 'not found' });
  const f = await storage.readObject(p.url);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.type(f.type).send(f.buf);
}));

// ---- Inquiries ----
admin.get('/inquiries', wrap(async (req, res) => res.json(await all(`SELECT * FROM inquiries ORDER BY id DESC LIMIT 200`))));
admin.patch('/inquiries/:id', wrap(async (req, res) => {
  if (!['new', 'replied', 'closed'].includes(req.body?.status)) return res.status(400).json({ error: 'bad status' });
  await run(`UPDATE inquiries SET status = ? WHERE id = ?`, [req.body.status, req.params.id]);
  res.json({ ok: true });
}));
admin.delete('/inquiries/:id', wrap(async (req, res) => { await run(`DELETE FROM inquiries WHERE id = ?`, [req.params.id]); res.json({ ok: true }); }));

// ---- Stats ----
admin.get('/stats', wrap(async (req, res) => {
  await mock.tick().catch(e => console.error('mock tick', e.message));   // the mock-data ticker rides on the admin's polling (no-op unless switched on)
  const byStatus = Object.fromEntries(STATUSES.map(s => [s, 0]));
  for (const r of await all(`SELECT status, COUNT(*) c FROM orders GROUP BY status`)) byStatus[r.status] = Number(r.c);
  const n = async (sql, args) => Number((await one(sql, args)).c);
  res.json({
    byStatus,
    toPrint: byStatus.paid + byStatus.printing,
    ordersToday: await n(`SELECT COUNT(*) c FROM orders WHERE payment_status = 'paid' AND date(paid_at) = date('now')`),
    orders30: await n(`SELECT COUNT(*) c FROM orders WHERE payment_status = 'paid' AND datetime(paid_at) >= datetime('now','-30 days')`),
    revenue30: await n(`SELECT COALESCE(SUM(total_cents),0) c FROM orders WHERE payment_status = 'paid' AND datetime(paid_at) >= datetime('now','-30 days')`),
    magnets30: await n(`SELECT COALESCE(SUM(qty),0) c FROM orders WHERE payment_status = 'paid' AND datetime(paid_at) >= datetime('now','-30 days')`),
    byBundle30: await all(`SELECT bundle_name, COUNT(*) c, SUM(total_cents) cents FROM orders WHERE payment_status = 'paid' AND datetime(paid_at) >= datetime('now','-30 days') GROUP BY bundle_name ORDER BY c DESC`),
    bySource30: await all(`SELECT COALESCE(utm_source, source) src, COUNT(*) c FROM orders WHERE datetime(created_at) >= datetime('now','-30 days') GROUP BY src ORDER BY c DESC LIMIT 8`),
    abandoned30: await n(`SELECT COUNT(*) c FROM orders WHERE payment_status = 'unpaid' AND datetime(created_at) >= datetime('now','-30 days')`),
    newInquiries: await n(`SELECT COUNT(*) c FROM inquiries WHERE status = 'new'`),
    unreadMessages: await n(`SELECT COUNT(*) c FROM outbox WHERE direction = 'in' AND read = 0`),
    outboxFailed: await n(`SELECT COUNT(*) c FROM outbox WHERE status = 'failed'`),
    lowStock: (await costs.lowStock()).length,
    visitors7: await n(`SELECT COUNT(DISTINCT vid) c FROM events WHERE name = 'page_view' AND datetime(created_at) >= datetime('now','-7 days')`),
    visitorsToday: await n(`SELECT COUNT(DISTINCT vid) c FROM events WHERE name = 'page_view' AND date(created_at) = date('now')`),
    activeNow: await n(`SELECT COUNT(DISTINCT vid) c FROM events WHERE datetime(created_at) >= datetime('now','-5 minutes')`),
    profit30: await n(`SELECT COALESCE(SUM(total_cents - COALESCE(cogs_cents,0) - COALESCE(fee_cents,0) - COALESCE(ship_cost_cents,0) - COALESCE(extra_cost_cents,0)),0) c FROM orders WHERE payment_status = 'paid' AND datetime(paid_at) >= datetime('now','-30 days')`),
    spend30: await n(`SELECT COALESCE(SUM(spend_cents),0) c FROM ad_spend WHERE date >= date('now','-30 days')`),
    mock: await mock.brief()
  });
}));

// ---- Mock data (api/_lib/mock.js): seed a year of realistic data, run the live ticker, wipe it all ----
admin.get('/mock/status', wrap(async (req, res) => res.json(await mock.status())));
admin.post('/mock/seed', wrap(async (req, res) => res.json(await mock.seedStep({ budgetMs: 4000, total: req.body?.total }))));   // resumable: the UI keeps calling until done (stays under serverless timeouts on Turso)
admin.post('/mock/tick', wrap(async (req, res) => res.json(await mock.tick({ force: true }))));
admin.post('/mock/settings', wrap(async (req, res) => res.json(await mock.setSettings(req.body || {}))));
admin.post('/mock/reset', wrap(async (req, res) => res.json(await mock.reset())));

// ---- Visitors & journeys ----
admin.get('/visitors', wrap(async (req, res) => res.json(await marketing.visitorsList(req.query))));
admin.get('/visitors/:vid', wrap(async (req, res) => { const v = await marketing.visitorDetail(req.params.vid); if (!v) return res.status(404).json({ error: 'not found' }); res.json(v); }));
admin.delete('/visitors/:vid', wrap(async (req, res) => { await run(`DELETE FROM events WHERE vid = ?`, [req.params.vid]); await run(`DELETE FROM visitors WHERE vid = ?`, [req.params.vid]); res.json({ ok: true }); }));

// ---- Marketing ----
const bad400 = fn => async (req, res, next) => { try { await fn(req, res); } catch (e) { if (e.status || /must|required|unknown|Need|Paste/.test(e.message)) return res.status(400).json({ error: e.message }); next(e); } };
admin.get('/marketing/summary', wrap(async (req, res) => res.json(await marketing.summary(req.query))));
admin.get('/marketing/spend', wrap(async (req, res) => res.json({ rows: await marketing.spendList(req.query), platforms: marketing.PLATFORMS })));
admin.post('/marketing/spend', bad400(async (req, res) => res.json({ id: await marketing.spendAdd(req.body || {}) })));
admin.post('/marketing/spend/import', bad400(async (req, res) => res.json({ imported: await marketing.spendImport(req.body?.csv) })));
admin.delete('/marketing/spend/:id', wrap(async (req, res) => { await run(`DELETE FROM ad_spend WHERE id = ?`, [req.params.id]); res.json({ ok: true }); }));

// ---- Costs / inventory ----
admin.get('/costs/overview', wrap(async (req, res) => { await costs.ensureInventorySetup(); res.json({
  items: await costs.items(), bom: await costs.bomRows(), economics: await costs.bundleEconomics(), settings: await costs.getSettings(), ship: await costs.shippingConfig(), learned: await shipments.weightModel(),
  low: await costs.lowStock(), inventory_value_cents: await costs.inventoryValueCents(), bundles: catalog.ACTIVE.map(b => ({ key: b.key, name: b.name, tiers: b.tiers, bulk: b.bulk || null }))
}); }));
admin.post('/costs/items', bad400(async (req, res) => res.json(await costs.saveItem(req.body || {}))));
admin.delete('/costs/items/:id', wrap(async (req, res) => { await run(`UPDATE inventory_items SET archived = 1, updated_at = datetime('now') WHERE id = ?`, [req.params.id]); await run(`DELETE FROM bom WHERE item_id = ?`, [req.params.id]); res.json({ ok: true }); }));
admin.post('/costs/items/:id/receive', bad400(async (req, res) => { const b = req.body || {}; res.json(await costs.receiveStock(Number(req.params.id), b.qty, Math.round(Number(String(b.total || 0).replace(/[$,]/g, '')) * 100), b.note)); }));
admin.post('/costs/items/:id/adjust', bad400(async (req, res) => { const b = req.body || {}; res.json(await costs.adjustStock(Number(req.params.id), b.qty_delta, b.note, b.type)); }));
admin.get('/costs/txns', wrap(async (req, res) => {
  const args = []; let where = '';
  if (req.query.item_id) { where = 'WHERE t.item_id = ?'; args.push(Number(req.query.item_id)); }
  res.json(await all(`SELECT t.*, i.name item_name, i.unit, o.order_no FROM inventory_txns t JOIN inventory_items i ON i.id = t.item_id LEFT JOIN orders o ON o.id = t.order_id ${where} ORDER BY t.id DESC LIMIT 200`, args));
}));
admin.put('/costs/bom', bad400(async (req, res) => { await costs.setBom(req.body?.bundle_key, req.body?.rows); res.json({ ok: true, bom: await costs.bomRows(), economics: await costs.bundleEconomics() }); }));
admin.post('/costs/settings', wrap(async (req, res) => {
  const b = req.body || {};
  for (const k of ['paypal_fee_pct', 'paypal_fee_fixed_cents', 'default_ship_cost_cents', 'ship_pack_oz', 'ship_per_magnet_oz']) if (k in b) await costs.setSetting(k, String(b[k]).replace(/[$,%]/g, ''));
  if ('local_delivery' in b) await costs.setSetting('local_delivery', String(b.local_delivery) === '1' || b.local_delivery === true ? '1' : '0');
  if ('local_miles' in b) await costs.setSetting('local_miles', String(Math.max(1, Math.round(Number(b.local_miles)) || 25)));
  if ('local_zips' in b) await costs.setSetting('local_zips', [...new Set(String(b.local_zips || '').match(/\b\d{5}\b/g) || [])].sort().join(','));
  if ('ship_rates' in b) {   // [{ up_to_oz, cents }]: what customers pay for shipping, by estimated package weight
    const rates = (Array.isArray(b.ship_rates) ? b.ship_rates : []).map(r => ({ up_to_oz: Number(r.up_to_oz), cents: Math.round(Number(r.cents)) })).filter(r => r.up_to_oz > 0 && r.cents >= 0).sort((x, y) => x.up_to_oz - y.up_to_oz);
    if (!rates.length) return res.status(400).json({ error: 'Add at least one shipping rate' });
    await costs.setSetting('ship_rates', JSON.stringify(rates));
  }
  res.json(await costs.getSettings());
}));

admin.get('/outbox', wrap(async (req, res) => res.json(await all(`SELECT id, created_at, channel, to_addr, subject, substr(body,1,240) body, status, error, attempts FROM outbox ORDER BY id DESC LIMIT 150`))));
admin.post('/outbox/:id/retry', wrap(async (req, res) => { await run(`UPDATE outbox SET status = 'pending', error = NULL, attempts = 0 WHERE id = ?`, [req.params.id]); res.json({ ok: true }); }));
admin.post('/cron', wrap(async (req, res) => res.json(await scheduler.tick())));

app.use('/api/admin', admin);

app.get('/api/health', (req, res) => res.json({ ok: true, time: new Date().toISOString(), path: req.url, db: DB_MODE, payments: paypal.enabled() ? 'paypal' : 'manual', storage: storage.enabled() }));
app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'That photo is too large. Try a smaller one.' });
  console.error(err);
  res.status(500).json({ error: 'server error' });
});

app.renderUi = renderUi;   // for tests
module.exports = app;
