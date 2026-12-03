// Customers: everyone who placed an order, grouped by email. Lifetime value (LTV) = what their paid orders brought in;
// profit = LTV minus each order's COGS, payment fee, shipping and extra costs.
const { all, one } = require('./db');
const shipments = require('./shipments');

const orderCost = o => Number(o.cogs_cents || 0) + Number(o.fee_cents || 0) + Number(o.ship_cost_cents || 0) + Number(o.extra_cost_cents || 0);

function rollup(orders) {
  const c = { orders: 0, paid_orders: 0, ltv_cents: 0, cost_cents: 0, magnets: 0, first_at: null, last_at: null, mock: 0 };
  for (const o of orders) {
    c.orders++;
    if (!c.first_at || o.created_at < c.first_at) c.first_at = o.created_at;
    if (!c.last_at || o.created_at >= c.last_at) { c.last_at = o.created_at; c.last_order_id = o.id; c.last_order_no = o.order_no; c.last_status = o.status; }
    if (o.mock) c.mock = 1;
    if (o.payment_status === 'paid') { c.paid_orders++; c.ltv_cents += Number(o.total_cents || 0); c.cost_cents += orderCost(o); c.magnets += Number(o.qty || 0); }
  }
  c.profit_cents = c.ltv_cents - c.cost_cents;
  c.aov_cents = c.paid_orders ? Math.round(c.ltv_cents / c.paid_orders) : 0;
  return c;
}

const COLS = `id, order_no, email, name, phone, city, state, status, payment_status, bundle_name, qty, total_cents, shipping_cents, cogs_cents, fee_cents, ship_cost_cents, extra_cost_cents, carrier, tracking_number, created_at, paid_at, shipped_at, mock`;

async function list({ q = '', sort = 'ltv' } = {}) {
  const rows = await all(`SELECT ${COLS} FROM orders ORDER BY id`);
  const by = new Map();
  for (const o of rows) { const k = String(o.email || '').trim().toLowerCase(); if (!k) continue; (by.get(k) || by.set(k, []).get(k)).push(o); }
  const docs = new Map((await all(`SELECT lower(email) e, COUNT(*) n FROM documents WHERE email IS NOT NULL GROUP BY 1`)).map(r => [r.e, Number(r.n)]));
  let out = [...by.entries()].map(([email, os]) => {
    const last = os[os.length - 1];
    return { email, name: last.name, phone: os.map(o => o.phone).filter(Boolean).pop() || null, city: last.city, state: last.state, documents: docs.get(email) || 0, ...rollup(os) };
  });
  const s = String(q || '').trim().toLowerCase();
  if (s) out = out.filter(c => [c.name, c.email, c.phone, c.city, c.state, c.last_order_no].some(v => String(v || '').toLowerCase().includes(s)));
  const sorters = { ltv: (a, b) => b.ltv_cents - a.ltv_cents || b.orders - a.orders, recent: (a, b) => String(b.last_at).localeCompare(String(a.last_at)), orders: (a, b) => b.paid_orders - a.paid_orders || b.orders - a.orders || b.ltv_cents - a.ltv_cents, profit: (a, b) => b.profit_cents - a.profit_cents };
  out.sort(sorters[sort] || sorters.ltv);
  const paying = out.filter(c => c.paid_orders);
  const totals = { customers: out.length, paying: paying.length, repeat: paying.filter(c => c.paid_orders > 1).length,
    ltv_cents: paying.reduce((n, c) => n + c.ltv_cents, 0), profit_cents: paying.reduce((n, c) => n + c.profit_cents, 0) };
  totals.avg_ltv_cents = paying.length ? Math.round(totals.ltv_cents / paying.length) : 0;
  totals.repeat_pct = paying.length ? Math.round(100 * totals.repeat / paying.length) : 0;
  return { customers: out.slice(0, 1000), totals };
}

// One customer: their orders (with costs and shipments), documents and roll-up. Messages are added by the route.
async function detail(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return null;
  const orders = await all(`SELECT ${COLS} FROM orders WHERE lower(email) = ? ORDER BY id DESC`, [e]);
  const inquiry = await one(`SELECT name, phone, created_at FROM inquiries WHERE lower(email) = ? ORDER BY id DESC LIMIT 1`, [e]);
  const ids = orders.map(o => o.id);
  const ships = await shipments.forOrders(ids);
  for (const o of orders) { o.cost_cents = orderCost(o); o.profit_cents = o.payment_status === 'paid' ? Number(o.total_cents) - o.cost_cents : null; o.shipments = ships.filter(s => s.order_id === o.id); }
  const documents = await shipments.documentsFor(e, ids);
  if (!orders.length && !documents.length && !inquiry) return null;
  const latest = orders[0] || {};
  return {
    email: e, name: latest.name || inquiry?.name || null, phone: orders.map(o => o.phone).find(Boolean) || inquiry?.phone || null,
    address: latest.id ? { city: latest.city, state: latest.state } : null,
    ...rollup([...orders].reverse()), orders, documents
  };
}

module.exports = { list, detail };
