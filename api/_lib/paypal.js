// PayPal Checkout via the REST Orders v2 API (no SDK). Enabled when PAYPAL_CLIENT_ID + PAYPAL_CLIENT_SECRET are set.
//   PAYPAL_ENV=live (default) or sandbox
//   PAYPAL_WEBHOOK_ID (optional) — enables /api/paypal/webhook verification
// Flow: create order → send customer to the approve link → they come back to /thank-you → we capture → paid.
const { siteUrl } = require('./util');

const CLIENT_ID = process.env.PAYPAL_CLIENT_ID;
const SECRET = process.env.PAYPAL_CLIENT_SECRET;
const ENV = (process.env.PAYPAL_ENV || 'live').toLowerCase();
const WEBHOOK_ID = process.env.PAYPAL_WEBHOOK_ID;
const BASE = ENV === 'sandbox' ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com';

const enabled = () => !!(CLIENT_ID && SECRET);
const usd = cents => (Number(cents || 0) / 100).toFixed(2);

let cached = { token: null, exp: 0 };
async function token() {
  if (cached.token && Date.now() < cached.exp) return cached.token;
  const res = await fetch(`${BASE}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(`${CLIENT_ID}:${SECRET}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials'
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`PayPal auth ${res.status}: ${j.error_description || JSON.stringify(j)}`);
  cached = { token: j.access_token, exp: Date.now() + (j.expires_in - 60) * 1000 };
  return cached.token;
}

async function api(method, path, body, extraHeaders = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json', Prefer: 'return=representation', ...extraHeaders },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  const j = text ? JSON.parse(text) : {};
  if (!res.ok) { const e = new Error(`PayPal ${res.status}: ${j.details?.[0]?.issue || j.name || text.slice(0, 200)}`); e.paypal = j; e.status = res.status; throw e; }
  return j;
}

// Create a PayPal order for one of ours. We already collected shipping, so PayPal asks for none.
async function createOrder(order) {
  const base = siteUrl();
  const items = [{ name: `${order.bundle_name} — ${order.qty} magnets`.slice(0, 127), quantity: '1', unit_amount: { currency_code: 'USD', value: usd(order.subtotal_cents) }, category: 'PHYSICAL_GOODS' }];
  return api('POST', '/v2/checkout/orders', {
    intent: 'CAPTURE',
    purchase_units: [{
      reference_id: order.order_no,
      custom_id: String(order.id),
      description: `${STORE.shortName} order ${order.order_no}`,
      amount: {
        currency_code: 'USD', value: usd(order.total_cents),
        breakdown: { item_total: { currency_code: 'USD', value: usd(order.subtotal_cents) }, shipping: { currency_code: 'USD', value: usd(order.shipping_cents) } }
      },
      items
    }],
    payment_source: {
      paypal: {
        experience_context: {
          brand_name: STORE.name.slice(0, 127),
          landing_page: 'NO_PREFERENCE',
          user_action: 'PAY_NOW',
          shipping_preference: 'NO_SHIPPING',
          return_url: `${base}/thank-you?o=${order.order_no}&t=${order.token}`,
          cancel_url: `${base}/thank-you?o=${order.order_no}&t=${order.token}&cancelled=1`
        }
      }
    }
  }, { 'PayPal-Request-Id': `${order.order_no}-${Date.now()}` });
}

const getOrder = id => api('GET', `/v2/checkout/orders/${id}`);

// Idempotent-ish: capturing twice returns ORDER_ALREADY_CAPTURED, which we treat as success by re-reading the order.
async function captureOrder(id, requestId) {
  try { return await api('POST', `/v2/checkout/orders/${id}/capture`, undefined, { 'PayPal-Request-Id': `cap-${requestId}` }); }
  catch (e) {
    if (e.paypal?.details?.some(d => d.issue === 'ORDER_ALREADY_CAPTURED')) return getOrder(id);
    throw e;
  }
}

const approveLink = po => (po.links || []).find(l => l.rel === 'payer-action' || l.rel === 'approve')?.href || null;
const captureId = po => po?.purchase_units?.[0]?.payments?.captures?.[0]?.id || null;
const isPaid = po => po?.status === 'COMPLETED' && (po.purchase_units?.[0]?.payments?.captures || []).some(c => c.status === 'COMPLETED');
// Real PayPal fee from the capture (needs Prefer: return=representation, which we send). null if not present.
const feeCents = po => { const f = po?.purchase_units?.[0]?.payments?.captures?.[0]?.seller_receivable_breakdown?.paypal_fee?.value; return f != null ? Math.round(Number(f) * 100) : null; };

// Verify a webhook delivery with PayPal, then return the event. Requires PAYPAL_WEBHOOK_ID.
async function verifyWebhook(headers, event) {
  if (!WEBHOOK_ID) throw new Error('PAYPAL_WEBHOOK_ID not set');
  const r = await api('POST', '/v1/notifications/verify-webhook-signature', {
    auth_algo: headers['paypal-auth-algo'], cert_url: headers['paypal-cert-url'], transmission_id: headers['paypal-transmission-id'],
    transmission_sig: headers['paypal-transmission-sig'], transmission_time: headers['paypal-transmission-time'], webhook_id: WEBHOOK_ID, webhook_event: event
  });
  if (r.verification_status !== 'SUCCESS') throw new Error('webhook signature invalid');
  return event;
}

const activityUrl = id => `https://www.${ENV === 'sandbox' ? 'sandbox.' : ''}paypal.com/activity/payment/${id}`;

module.exports = { enabled, ENV, createOrder, getOrder, captureOrder, approveLink, captureId, isPaid, feeCents, verifyWebhook, activityUrl };
