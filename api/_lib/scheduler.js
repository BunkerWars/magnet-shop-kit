// Periodic tasks, invoked by /api/cron (Vercel Cron). Idempotent — safe to run often.
const { all, run, logActivity } = require('./db');
const { queueSms, queueEmail, flushOutbox } = require('./notify');
const { loadOrder, ensureCheckout } = require('./orders');
const storage = require('./storage');
const emails = require('./emails');
const paypal = require('./paypal');
const costs = require('./costs');
const { money, siteUrl } = require('./util');

const OWNER_PHONE = process.env.OWNER_PHONE;
const OWNER_EMAIL = process.env.OWNER_EMAIL;

// Raw tracking events aren't needed forever; reports use 1 year at most.
async function purgeEvents() {
  const r = await run(`DELETE FROM events WHERE datetime(created_at) < datetime('now','-400 days')`);
  return r.changes;
}

// Once a day: email the owner about items at/below their reorder point.
async function lowStockAlert() {
  if (!OWNER_EMAIL) return 0;
  const low = await costs.lowStock();
  if (!low.length) return 0;
  const s = await costs.getSettings();
  const today = new Date().toISOString().slice(0, 10);
  if (s.low_stock_alerted_on === today) return 0;
  const lines = low.map(i => `${i.name}: ${+i.qty_on_hand.toFixed(1)} ${i.unit} left (reorder at ${i.reorder_at})`);
  const li = low.map((i, n) => `<li>${emails.esc(lines[n])}${i.url ? ` · <a href="${emails.esc(i.url)}">Buy again</a>` : ''}</li>`).join('');
  await queueEmail(OWNER_EMAIL, { subject: `📦 Low stock: ${low.map(i => i.name).join(', ')}`, text: `${low.map((i, n) => lines[n] + (i.url ? `\n  Buy again: ${i.url}` : '')).join('\n')}\n\nCosts tab: ${siteUrl()}/admin#costs`, html: emails.layout('Low stock', `<ul>${li}</ul><p><a href="${siteUrl()}/admin#costs">Open Costs</a></p>`) }, { kind: 'alert' });
  await costs.setSetting('low_stock_alerted_on', today);
  return low.length;
}

// Unpaid for 2h+ and never nudged → email a fresh checkout link.
async function paymentReminders() {
  if (!paypal.enabled()) return 0;
  const rows = await all(`SELECT id FROM orders WHERE status = 'awaiting_payment' AND payment_status = 'unpaid' AND payment_reminder_sent = 0 AND mock = 0 AND datetime(created_at) <= datetime('now','-2 hours') LIMIT 25`);
  let n = 0;
  for (const r of rows) {
    const o = await loadOrder(r.id);
    const url = await ensureCheckout(o);
    if (!url) continue; // got paid meanwhile
    await queueEmail(o.email, emails.paymentReminder(o, url), { order_id: o.id });
    await run(`UPDATE orders SET payment_reminder_sent = 1 WHERE id = ?`, [o.id]);
    await logActivity(o.id, 'email', 'Payment reminder sent');
    n++;
  }
  return n;
}

// Unpaid for 7 days → cancel so the board stays clean. Photos get cleaned up on the next pass.
async function expireUnpaid() {
  const rows = await all(`SELECT id FROM orders WHERE status = 'awaiting_payment' AND payment_status = 'unpaid' AND datetime(created_at) <= datetime('now','-7 days')`);
  for (const r of rows) {
    await run(`UPDATE orders SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?`, [r.id]);
    await logActivity(r.id, 'status', 'Auto-cancelled: unpaid for 7 days');
  }
  return rows.length;
}

// Uploads that never became an order (abandoned builder) → delete after 48h.
// Photos on cancelled-unpaid orders → delete after 14 days.
async function cleanupUploads() {
  let n = 0;
  const orphans = await all(`SELECT * FROM uploads WHERE order_id IS NULL AND datetime(created_at) <= datetime('now','-48 hours') LIMIT 50`);
  for (const u of orphans) { await storage.deleteObject(u.url); await run(`DELETE FROM uploads WHERE id = ?`, [u.id]); n++; }
  const dead = await all(`SELECT p.* FROM order_photos p JOIN orders o ON o.id = p.order_id WHERE o.status = 'cancelled' AND o.payment_status = 'unpaid' AND o.mock = 0 AND datetime(o.updated_at) <= datetime('now','-14 days') LIMIT 50`);
  for (const p of dead) { await storage.deleteObject(p.url); await run(`DELETE FROM order_photos WHERE id = ?`, [p.id]); await run(`DELETE FROM uploads WHERE key = ?`, [p.key]); n++; }
  return n;
}

// Paid 3+ days ago and still not shipped → poke the owner once a day.
async function shipNudges() {
  if (!OWNER_PHONE) return 0;
  const rows = await all(`SELECT o.* FROM orders o WHERE o.status IN ('paid','printing') AND o.mock = 0 AND datetime(o.paid_at) <= datetime('now','-3 days')
    AND NOT EXISTS (SELECT 1 FROM activities a WHERE a.order_id = o.id AND a.body = 'ship-nudge' AND datetime(a.created_at) >= datetime('now','-1 day'))`);
  for (const o of rows) {
    await queueSms(OWNER_PHONE, `⏰ ${o.order_no} (${o.qty}× ${o.bundle_name}, ${money(o.total_cents)}) paid ${o.paid_at.slice(0, 10)} and still not shipped.`, { order_id: o.id, kind: 'alert' });
    await logActivity(o.id, 'system', 'ship-nudge');
  }
  return rows.length;
}

async function tick() {
  const out = {};
  out.reminders = await paymentReminders();
  out.expired = await expireUnpaid();
  out.cleaned = await cleanupUploads();
  out.nudges = await shipNudges();
  out.lowstock = await lowStockAlert();
  out.purged = await purgeEvents();
  out.retried = await flushOutbox();
  out.mock = await require('./mock').tick().catch(e => { console.error('mock tick', e.message); return null; });   // mock-data ticker, only when switched on in Settings
  return out;
}

module.exports = { tick };
