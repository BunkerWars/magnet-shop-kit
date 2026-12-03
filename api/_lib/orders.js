// Order lifecycle: loading, payment, status changes and the messages each one triggers.
const { all, one, run, logActivity, STATUSES, STATUS_LABEL } = require('./db');
const { queueSms, queueEmail, queueDiscord } = require('./notify');
const paypal = require('./paypal');
const emails = require('./emails');
const costs = require('./costs');
const { money, carrierFor, trackingUrl, firstName } = require('./util');
const STORE = require('../../store.config');
const { SHIP_DAYS } = require('./catalog');

// Funnel event tied to an order (server-side, so it can't be missed by ad blockers)
async function orderEvent(o, name) {
  await run(`INSERT INTO events (vid, session_id, name, page, source, medium, campaign, device, order_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [o.vid || `o${o.id}`, o.session_id || null, name, '/thank-you', o.utm_source || '(direct)', o.utm_medium || '(none)', o.utm_campaign || null, o.device || null, o.id]).catch(e => console.error('event', e.message));
}

const OWNER_PHONE = process.env.OWNER_PHONE;
const OWNER_EMAIL = process.env.OWNER_EMAIL;

async function loadOrder(idOrNo) {
  const o = typeof idOrNo === 'number' || /^\d+$/.test(idOrNo)
    ? await one(`SELECT * FROM orders WHERE id = ?`, [Number(idOrNo)])
    : await one(`SELECT * FROM orders WHERE order_no = ?`, [String(idOrNo).toUpperCase()]);
  if (!o) return null;
  o.photos = await all(`SELECT * FROM order_photos WHERE order_id = ? ORDER BY position`, [o.id]);
  o.activities = await all(`SELECT * FROM activities WHERE order_id = ? ORDER BY id DESC`, [o.id]);
  return o;
}

// Get (or create) a PayPal approval URL for an unpaid order. Returns null when PayPal is off or the order is already paid.
async function ensureCheckout(order) {
  if (!paypal.enabled() || order.payment_status === 'paid' || order.mock) return null;   // never create PayPal orders for mock data
  if (order.paypal_order_id) {
    try {
      if (await settlePayPal(order)) return null;                       // was approved/captured meanwhile
      const po = await paypal.getOrder(order.paypal_order_id);
      const link = paypal.approveLink(po);
      if (link && ['CREATED', 'PAYER_ACTION_REQUIRED'].includes(po.status)) return link;
    } catch (e) { console.error('paypal reuse', e.message); }
  }
  const po = await paypal.createOrder(order);
  const url = paypal.approveLink(po);
  if (!url) throw new Error('PayPal returned no approval link');
  await run(`UPDATE orders SET paypal_order_id = ?, checkout_url = ?, updated_at = datetime('now') WHERE id = ?`, [po.id, url, order.id]);
  order.paypal_order_id = po.id; order.checkout_url = url;
  return url;
}

// Customer came back from PayPal (or a webhook fired): capture if approved, mark paid if captured. Returns true when paid.
async function settlePayPal(order) {
  if (order.payment_status === 'paid') return true;
  if (!paypal.enabled() || !order.paypal_order_id) return false;
  let po = await paypal.getOrder(order.paypal_order_id);
  if (po.status === 'APPROVED') po = await paypal.captureOrder(order.paypal_order_id, order.order_no);
  if (paypal.isPaid(po)) { await markPaid(order, { via: 'paypal', paypalOrder: po }); return true; }
  return false;
}

// Idempotent. Flips payment, moves awaiting_payment → paid, emails customer, pings owner (email, SMS, Discord).
async function markPaid(order, { actor = 'system', via = 'paypal', paypalOrder } = {}) {
  const fresh = await one(`SELECT * FROM orders WHERE id = ?`, [order.id]);
  if (!fresh || fresh.payment_status === 'paid') return false;
  const cap = paypalOrder ? paypal.captureId(paypalOrder) : null;
  await run(`UPDATE orders SET payment_status = 'paid', paid_at = datetime('now'), updated_at = datetime('now'),
             status = CASE WHEN status = 'awaiting_payment' THEN 'paid' ELSE status END,
             paypal_capture_id = COALESCE(?, paypal_capture_id) WHERE id = ?`, [cap, order.id]);
  await logActivity(order.id, 'payment', `Paid ${money(fresh.total_cents)} via ${via}${cap ? ` (capture ${cap})` : ''}`, actor);
  await costs.snapshotOrderCosts(fresh, { fee_cents: paypalOrder ? paypal.feeCents(paypalOrder) : (via === 'manual' ? 0 : null) }).catch(e => console.error('costs', e.message));
  await orderEvent(fresh, 'order_paid');
  const o = await loadOrder(order.id);
  const mock = !!o.mock;
  await queueEmail(o.email, emails.orderConfirmation(o), { order_id: o.id, mock });
  if (OWNER_EMAIL) await queueEmail(OWNER_EMAIL, emails.ownerNewOrder(o), { order_id: o.id, kind: 'alert', mock });
  await queueDiscord(emails.ownerNewOrder(o), { order_id: o.id, kind: 'alert', mock });
  if (OWNER_PHONE) await queueSms(OWNER_PHONE, `💰 ${STORE.shortName} order ${o.order_no}: ${o.qty}× ${o.bundle_name} · ${money(o.total_cents)} · ${o.name}, ${o.city} ${o.state}${o.delivery === 'local' ? ' · 🚗 LOCAL DELIVERY' : ''}`, { order_id: o.id, kind: 'alert', mock });
  return true;
}

// Move an order along the pipeline and send whatever that step means for the customer.
async function setStatus(order, status, actor = 'admin', extra = {}) {
  if (!STATUSES.includes(status)) throw new Error('bad status');
  const sets = [`status = ?`, `updated_at = datetime('now')`], args = [status];
  if ('carrier' in extra) { sets.push(`carrier = ?`); args.push(carrierFor(extra.carrier, 'tracking_number' in extra ? extra.tracking_number : order.tracking_number)); }
  if ('tracking_number' in extra) { sets.push(`tracking_number = ?`); args.push(extra.tracking_number || null); }
  if ('ship_cost_cents' in extra && extra.ship_cost_cents != null) { sets.push(`ship_cost_cents = ?`); args.push(Math.round(Number(extra.ship_cost_cents)) || 0); }
  if (status === 'shipped') sets.push(`shipped_at = datetime('now')`);
  await run(`UPDATE orders SET ${sets.join(', ')} WHERE id = ?`, [...args, order.id]);
  if (status !== order.status) await logActivity(order.id, 'status', `${STATUS_LABEL[order.status] || order.status} → ${STATUS_LABEL[status]}`, actor);
  if (['printing', 'shipped', 'delivered'].includes(status)) await costs.deductInventory(order, actor).catch(e => console.error('inventory', e.message));

  let o = await loadOrder(order.id);
  if (status === 'paid' && o.payment_status !== 'paid') { await markPaid(o, { actor, via: 'manual' }); o = await loadOrder(order.id); }
  if (status === 'shipped' && status !== order.status) { await queueEmail(o.email, emails.shipped(o), { order_id: o.id, mock: !!o.mock }); await logActivity(o.id, 'email', `Shipping email sent${o.tracking_number ? ` (${o.tracking_number})` : ''}`, actor); }
  if (status === 'delivered' && status !== order.status) { await queueEmail(o.email, emails.delivered(o), { order_id: o.id, mock: !!o.mock }); await logActivity(o.id, 'email', 'Delivered email sent', actor); }
  if (status === 'cancelled' && o.payment_status === 'paid') await logActivity(o.id, 'note', 'Heads up: this order was paid. Refund it from PayPal if needed.', 'system');
  return loadOrder(order.id);
}

// What the customer-facing status page sees. No address, no email.
function publicView(o) {
  return {
    order_no: o.order_no, status: o.status, status_label: STATUS_LABEL[o.status] || o.status, payment_status: o.payment_status,
    first_name: firstName(o.name), bundle_name: o.bundle_name, bundle_key: o.bundle_key, qty: o.qty,
    subtotal_cents: o.subtotal_cents, shipping_cents: o.shipping_cents, total_cents: o.total_cents, delivery: o.delivery || 'ship',
    carrier: o.carrier, tracking_number: o.tracking_number, tracking_url: trackingUrl(o.carrier, o.tracking_number),
    ship_days: SHIP_DAYS, created_at: o.created_at, shipped_at: o.shipped_at,
    can_pay: o.status === 'awaiting_payment' && o.payment_status !== 'paid' && paypal.enabled()
  };
}

module.exports = { loadOrder, ensureCheckout, settlePayPal, markPaid, setStatus, publicView, orderEvent };
