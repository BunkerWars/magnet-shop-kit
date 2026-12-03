// Shipments, extra order costs and customer documents.
//   shipment   = one package that went out for an order: carrier, service, tracking, weight, size and everything it
//                cost (label + fees + packaging bought at the counter, as cost lines). Usually filled in from the
//                shipping receipt in the admin (read in the browser, checked by you).
//   order_costs = anything else an order cost you (a reprint, extra packaging…), so margins are true.
//   documents  = files kept on a customer (shipping receipts, anything you upload), optionally tied to an order.
// orders.ship_cost_cents becomes the sum of the order's shipments (the default label estimate until there is one);
// orders.extra_cost_cents the sum of its order_costs. Marketing and the overview profit count both.
// Shared package: two or more orders for the same customer and address sent in one box with one label. Each order still
// gets its own shipment row (so its drawer, status email and margins work as usual) holding its share of the package,
// split by magnets: cost lines and weight divided, everything else the same. package_id = the first row's id, on every
// row of that package. Anything that needs the real package (weight model, cost by weight, package counts) adds the
// rows back up by package.
const { all, one, run, logActivity } = require('./db');
const costs = require('./costs');
const catalog = require('./catalog');
const storage = require('./storage');
const { carrierFor } = require('./util');

const num = v => v === '' || v == null || isNaN(Number(v)) ? null : Number(v);
const pos = v => { const n = num(v); return n != null && n > 0 ? +n.toFixed(2) : null; };
const text = (v, max = 80) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max) || null;

// Keep the order's cost columns in step with its shipments and extra costs.
async function syncOrderCosts(orderId) {
  const s = await one(`SELECT COUNT(*) n, COALESCE(SUM(cost_cents), 0) c FROM shipments WHERE order_id = ?`, [orderId]);
  const x = await one(`SELECT COALESCE(SUM(cents), 0) c FROM order_costs WHERE order_id = ?`, [orderId]);
  if (Number(s.n)) await run(`UPDATE orders SET ship_cost_cents = ?, extra_cost_cents = ? WHERE id = ?`, [Number(s.c), Number(x.c), orderId]);
  else {
    // no shipment (left): back to the default label estimate for paid orders, nothing for unpaid ones
    const o = await one(`SELECT payment_status, delivery FROM orders WHERE id = ?`, [orderId]);
    const est = o?.payment_status !== 'paid' ? null : o.delivery === 'local' ? 0 : Number((await costs.getSettings()).default_ship_cost_cents) || 0;
    await run(`UPDATE orders SET ship_cost_cents = ?, extra_cost_cents = ? WHERE id = ?`, [est, Number(x.c), orderId]);
  }
}

// Body from the admin → row values. Cost = the sum of the cost lines.
function clean(b) {
  const lines = (Array.isArray(b.lines) ? b.lines : []).map(l => ({ label: text(l.label) || 'Cost', cents: Math.round(Number(l.cents) || 0) })).filter(l => l.cents);
  return {
    ship_date: /^\d{4}-\d{2}-\d{2}$/.test(b.ship_date || '') ? b.ship_date : null,
    carrier: carrierFor(text(b.carrier, 30), b.tracking_number), service: text(b.service, 60),
    tracking_number: String(b.tracking_number || '').replace(/[\s-]+/g, '').toUpperCase().slice(0, 40) || null,
    weight_oz: pos(b.weight_oz), length_in: pos(b.length_in), width_in: pos(b.width_in), height_in: pos(b.height_in),
    magnets: num(b.magnets) != null ? Math.max(0, Math.round(Number(b.magnets))) : null,
    cost_cents: lines.reduce((n, l) => n + l.cents, 0), lines: JSON.stringify(lines),
    shipped_from: text(b.shipped_from), notes: text(b.notes, 500)
  };
}
const FIELDS = ['ship_date', 'carrier', 'service', 'tracking_number', 'weight_oz', 'length_in', 'width_in', 'height_in', 'magnets', 'cost_cents', 'lines', 'shipped_from', 'notes'];
const parseRow = s => s && ({ ...s, lines: s.lines ? JSON.parse(s.lines) : [] });
const fmtWeight = oz => { if (!oz) return ''; const lb = Math.floor(oz / 16), r = +(oz - lb * 16).toFixed(1); return lb ? `${lb} lb${r ? ' ' + r + ' oz' : ''}` : `${r} oz`; };
const money = c => `$${(Number(c || 0) / 100).toFixed(2)}`;
const ph = list => list.map(() => '?').join(',');

// ---- shared packages ----
const addrKey = o => String(o.address1 || '').toLowerCase().replace(/[^a-z0-9]/g, '') + '|' + String(o.zip || '').slice(0, 5);
// Other paid orders waiting to ship for the same customer at the same address (candidates to go in one package).
async function companions(orderId) {
  const o = await one(`SELECT id, email, address1, zip, delivery FROM orders WHERE id = ?`, [orderId]);
  if (!o || !o.email || o.delivery === 'local') return [];
  const rows = await all(`SELECT id, order_no, qty, status, address1, zip FROM orders WHERE lower(email) = lower(?) AND id != ?
    AND payment_status = 'paid' AND status IN ('paid', 'printing') AND mock = 0 AND delivery != 'local' ORDER BY paid_at, id`, [o.email, o.id]);
  return rows.filter(r => addrKey(r) === addrKey(o)).map(r => ({ id: r.id, order_no: r.order_no, qty: Number(r.qty), status: r.status }));
}
// Orders that already went out in a shared box with this one (for adding another box for the same orders: a second label).
async function packageMates(orderId) {
  return (await all(`SELECT DISTINCT o.id, o.order_no, o.qty, o.status FROM shipments s JOIN shipments m ON m.package_id = s.package_id JOIN orders o ON o.id = m.order_id
    WHERE s.order_id = ? AND s.package_id IS NOT NULL AND m.order_id != ? ORDER BY o.id`, [orderId, orderId])).map(r => ({ id: r.id, order_no: r.order_no, qty: Number(r.qty), status: r.status, shipped_together: true }));
}
// Split a whole number by weights; the rounding remainder goes to the first part.
function splitInt(total, weights) {
  const sum = weights.reduce((a, b) => a + b, 0) || 1, parts = weights.map(w => Math.round(total * w / sum));
  parts[0] += total - parts.reduce((a, b) => a + b, 0);
  return parts;
}
function splitNum(total, weights) {
  if (total == null) return weights.map(() => null);
  const sum = weights.reduce((a, b) => a + b, 0) || 1, parts = weights.map(w => +(total * w / sum).toFixed(2));
  parts[0] = +(parts[0] + total - parts.reduce((a, b) => a + b, 0)).toFixed(2);
  return parts;
}
// One package's values (as entered) → each order's row, by that order's magnets.
function shares(v, qtys) {
  const lines = JSON.parse(v.lines), per = lines.map(l => splitInt(l.cents, qtys));
  const w = splitNum(v.weight_oz, qtys), m = v.magnets != null ? splitInt(v.magnets, qtys) : qtys.slice();
  return qtys.map((_, i) => {
    const ls = lines.map((l, j) => ({ label: l.label, cents: per[j][i] })).filter(l => l.cents);
    return { ...v, lines: JSON.stringify(ls), cost_cents: ls.reduce((n, l) => n + l.cents, 0), weight_oz: w[i], magnets: m[i] };
  });
}
// Package totals on each row that's part of one: the orders in it and what the whole box weighed and cost.
async function attachPackages(rows) {
  const ids = [...new Set(rows.map(r => r.package_id).filter(Boolean))];
  if (!ids.length) return rows;
  const mates = (await all(`SELECT s.id, s.package_id, s.order_id, s.magnets, s.weight_oz, s.cost_cents, s.lines, o.order_no FROM shipments s
    LEFT JOIN orders o ON o.id = s.order_id WHERE s.package_id IN (${ph(ids)}) ORDER BY s.id`, ids)).map(parseRow);
  for (const r of rows) {
    const g = r.package_id ? mates.filter(x => x.package_id === r.package_id) : [];
    if (g.length < 2) continue;
    const lines = [];
    for (const x of g) for (const l of x.lines) { const e = lines.find(y => y.label === l.label); if (e) e.cents += l.cents; else lines.push({ ...l }); }
    const weighed = g.filter(x => x.weight_oz > 0);
    r.package = { orders: g.map(x => ({ shipment_id: x.id, order_id: x.order_id, order_no: x.order_no, magnets: x.magnets, cost_cents: x.cost_cents })),
      magnets: g.reduce((n, x) => n + Number(x.magnets || 0), 0), cost_cents: g.reduce((n, x) => n + Number(x.cost_cents || 0), 0),
      weight_oz: weighed.length ? +weighed.reduce((n, x) => n + Number(x.weight_oz), 0).toFixed(2) : null, lines };
  }
  return rows;
}

async function linkDocs(ids, shipmentId, order) {
  const list = (Array.isArray(ids) ? ids : []).map(Number).filter(Boolean);
  if (!list.length) return;
  await run(`UPDATE documents SET shipment_id = ?, order_id = ?, email = COALESCE(email, ?), kind = 'shipping' WHERE id IN (${list.map(() => '?').join(',')})`, [shipmentId, order.id, String(order.email || '').toLowerCase() || null, ...list]);
}

// The newest shipment's carrier + tracking go on the order (what the customer's status page and emails show).
async function syncOrderTracking(orderId) {
  const s = await one(`SELECT carrier, tracking_number FROM shipments WHERE order_id = ? AND tracking_number IS NOT NULL ORDER BY id DESC LIMIT 1`, [orderId]);
  if (s) await run(`UPDATE orders SET carrier = ?, tracking_number = ?, updated_at = datetime('now') WHERE id = ?`, [s.carrier, s.tracking_number, orderId]);
}

// Add a shipment to an order. b.mark_shipped moves it to Shipped (the customer gets the tracking email);
// b.notify re-sends the tracking email on an order that was already shipped.
// b.with_orders = other order ids in the same box (same customer): the values entered are for the whole package and
// are split between the orders by magnets; each order is marked shipped / emailed like it would be on its own.
async function add(orderId, b, actor = 'admin') {
  const { loadOrder, setStatus } = require('./orders');
  const emails = require('./emails');
  const { queueEmail } = require('./notify');
  const order = await loadOrder(orderId);
  if (!order) throw Object.assign(new Error('Order not found'), { status: 404 });
  const group = [order];
  for (const wid of new Set((Array.isArray(b.with_orders) ? b.with_orders : []).map(Number).filter(x => x && x !== order.id))) {
    const m = await loadOrder(wid);
    if (!m) throw Object.assign(new Error(`Order ${wid} not found`), { status: 404 });
    if (String(m.email).toLowerCase() !== String(order.email).toLowerCase()) throw Object.assign(new Error(`${m.order_no} is for a different customer`), { status: 400 });
    group.push(m);
  }
  const v = clean(b);
  if (v.magnets == null) v.magnets = group.reduce((n, o) => n + Number(o.qty || 0), 0);
  const vals = group.length > 1 ? shares(v, group.map(o => Number(o.qty) || 1)) : [v];
  const ids = [];
  for (let i = 0; i < group.length; i++) {
    const r = await run(`INSERT INTO shipments (order_id, ${FIELDS.join(', ')}) VALUES (?, ${FIELDS.map(() => '?').join(', ')})`, [group[i].id, ...FIELDS.map(k => vals[i][k])]);
    ids.push(Number(r.lastInsertRowid));
  }
  if (ids.length > 1) await run(`UPDATE shipments SET package_id = ? WHERE id IN (${ph(ids)})`, [ids[0], ...ids]);
  await linkDocs(b.doc_ids, ids[0], order);
  const together = group.length > 1 ? ` · one package with ${group.map(o => o.order_no).join(' + ')}` : '';
  for (let i = 0; i < group.length; i++) {
    const o = group[i], x = vals[i];
    await syncOrderCosts(o.id);
    await logActivity(o.id, 'shipment', [x.carrier, x.service].filter(Boolean).join(' ') + (x.tracking_number ? ` · ${x.tracking_number}` : '') + (x.weight_oz ? ` · ${fmtWeight(x.weight_oz)}` : '') + ` · ${money(x.cost_cents)}` + together, actor);
    if (b.mark_shipped && !['shipped', 'delivered'].includes(o.status)) {
      await setStatus(o, 'shipped', actor, { carrier: x.carrier, tracking_number: x.tracking_number });
    } else {
      await syncOrderTracking(o.id);
      if (b.notify && i === 0 && ['shipped', 'delivered'].includes(o.status)) {   // one email per box, not per order in it
        const f = await loadOrder(o.id);
        await queueEmail(f.email, emails.shipped(f), { order_id: f.id, kind: 'manual', mock: !!f.mock });
        await logActivity(f.id, 'email', `Shipping email sent${f.tracking_number ? ` (${f.tracking_number})` : ''}`, actor);
      }
    }
  }
  return get(ids[0]);
}

// Edit a shipment. On a shared package b is the whole package again, and it's re-split between its orders.
async function update(id, b, actor = 'admin') {
  const s = await one(`SELECT * FROM shipments WHERE id = ?`, [id]);
  if (!s) throw Object.assign(new Error('Shipment not found'), { status: 404 });
  const rows = s.package_id ? await all(`SELECT s.id, s.order_id, s.magnets, o.qty FROM shipments s LEFT JOIN orders o ON o.id = s.order_id WHERE s.package_id = ? ORDER BY s.id`, [s.package_id]) : [s];
  const v = clean(b);
  if (v.magnets == null) v.magnets = rows.reduce((n, r) => n + Number(r.magnets || 0), 0);
  const vals = rows.length > 1 ? shares(v, rows.map(r => Number(r.qty) || Number(r.magnets) || 1)) : [v];
  for (let i = 0; i < rows.length; i++) await run(`UPDATE shipments SET ${FIELDS.map(k => `${k} = ?`).join(', ')} WHERE id = ?`, [...FIELDS.map(k => vals[i][k]), rows[i].id]);
  const first = await one(`SELECT id, email FROM orders WHERE id = ?`, [rows[0].order_id]);
  if (first) await linkDocs(b.doc_ids, rows[0].id, first);
  for (let i = 0; i < rows.length; i++) {
    if (!(await one(`SELECT id FROM orders WHERE id = ?`, [rows[i].order_id]))) continue;
    await syncOrderCosts(rows[i].order_id); await syncOrderTracking(rows[i].order_id);
    await logActivity(rows[i].order_id, 'shipment', `Shipment edited · ${money(vals[i].cost_cents)}${rows.length > 1 ? ' (its share of the package)' : ''}`, actor);
  }
  return get(id);
}

// Delete a shipment. A shared package is one box, so it comes off every order in it.
async function remove(id, actor = 'admin') {
  const s = await one(`SELECT id, order_id, package_id FROM shipments WHERE id = ?`, [id]);
  if (!s) return;
  const rows = s.package_id ? await all(`SELECT id, order_id FROM shipments WHERE package_id = ?`, [s.package_id]) : [s];
  const ids = rows.map(r => r.id);
  await run(`UPDATE documents SET shipment_id = NULL WHERE shipment_id IN (${ph(ids)})`, ids);   // the receipt files stay on the customer
  await run(`DELETE FROM shipments WHERE id IN (${ph(ids)})`, ids);
  for (const r of rows) { await syncOrderCosts(r.order_id); await logActivity(r.order_id, 'shipment', rows.length > 1 ? 'Shipment removed (shared package)' : 'Shipment removed', actor); }
}

async function get(id) {
  const s = parseRow(await one(`SELECT * FROM shipments WHERE id = ?`, [id]));
  if (s) { await attachDocs([s]); await attachPackages([s]); }
  return s;
}
// Receipt files on each row (a shared package's files sit on its first row and show on every order's row).
async function attachDocs(rows, cols = 'id, shipment_id, filename, content_type, size, kind, created_at') {
  const ids = [...new Set(rows.flatMap(r => [r.id, r.package_id]).filter(Boolean))];
  const docs = ids.length ? await all(`SELECT ${cols} FROM documents WHERE shipment_id IN (${ph(ids)}) ORDER BY id`, ids) : [];
  for (const r of rows) r.documents = docs.filter(d => d.shipment_id === r.id || (r.package_id && d.shipment_id === r.package_id));
  return rows;
}
async function forOrders(orderIds) {
  if (!orderIds.length) return [];
  const rows = (await all(`SELECT * FROM shipments WHERE order_id IN (${ph(orderIds)}) ORDER BY id`, orderIds)).map(parseRow);
  if (rows.length) { await attachDocs(rows); await attachPackages(rows); }
  return rows;
}

// ---- extra order costs ----
async function addCost(orderId, b, actor = 'admin') {
  const cents = Math.round(Number(b.cents));
  const label = text(b.label) || 'Extra cost';
  if (!cents) throw Object.assign(new Error('Enter an amount'), { status: 400 });
  if (!(await one(`SELECT id FROM orders WHERE id = ?`, [orderId]))) throw Object.assign(new Error('Order not found'), { status: 404 });
  await run(`INSERT INTO order_costs (order_id, label, cents) VALUES (?, ?, ?)`, [orderId, label, cents]);
  await syncOrderCosts(orderId);
  await logActivity(orderId, 'cost', `Extra cost: ${label} ${money(cents)}`, actor);
}
async function removeCost(id, actor = 'admin') {
  const c = await one(`SELECT * FROM order_costs WHERE id = ?`, [id]);
  if (!c) return;
  await run(`DELETE FROM order_costs WHERE id = ?`, [id]);
  await syncOrderCosts(c.order_id);
  await logActivity(c.order_id, 'cost', `Removed extra cost: ${c.label} ${money(c.cents)}`, actor);
}
const costsFor = orderId => all(`SELECT id, created_at, label, cents FROM order_costs WHERE order_id = ? ORDER BY id`, [orderId]);

// ---- documents ----
async function addDocument({ email, order_id, kind, filename, content_type, size, url, key, notes }) {
  let mail = String(email || '').trim().toLowerCase() || null;
  if (order_id && !mail) mail = String((await one(`SELECT email FROM orders WHERE id = ?`, [order_id]))?.email || '').toLowerCase() || null;
  const r = await run(`INSERT INTO documents (email, order_id, kind, filename, content_type, size, url, key, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [mail, order_id || null, kind === 'shipping' ? 'shipping' : 'file', filename, content_type, size, url, key, text(notes, 300)]);
  return one(`SELECT id, created_at, email, order_id, shipment_id, kind, filename, content_type, size, notes FROM documents WHERE id = ?`, [r.lastInsertRowid]);
}
async function removeDocument(id) {
  const d = await one(`SELECT url FROM documents WHERE id = ?`, [id]);
  if (!d) return;
  await storage.deleteObject(d.url);
  await run(`DELETE FROM documents WHERE id = ?`, [id]);
}
// A customer's files: everything kept under their email, plus anything tied to one of their orders.
async function documentsFor(email, orderIds = []) {
  const e = String(email || '').toLowerCase();
  const ph = orderIds.length ? orderIds.map(() => '?').join(',') : '0';
  return all(`SELECT d.id, d.created_at, d.email, d.order_id, d.shipment_id, d.kind, d.filename, d.content_type, d.size, d.notes, o.order_no FROM documents d LEFT JOIN orders o ON o.id = d.order_id
    WHERE lower(d.email) = ? OR d.order_id IN (${ph}) ORDER BY d.id DESC`, [e, ...orderIds]);
}

// ---- weight & cost metrics ----
// Weight = packaging + magnets × weight per magnet, learned from shipments that have a weight. With two or more
// different magnet counts it's a straight-line fit; with fewer it assumes PACKAGING_OZ for the box/mailer.
const PACKAGING_OZ = 4;
async function weightModel() {
  const rows = await all(`SELECT SUM(magnets) magnets, SUM(weight_oz) weight_oz FROM shipments WHERE weight_oz > 0 AND magnets > 0 GROUP BY COALESCE(package_id, id)`);
  if (!rows.length) return null;
  const pts = rows.map(r => [Number(r.magnets), Number(r.weight_oz)]);
  const n = pts.length, distinct = new Set(pts.map(p => p[0])).size;
  if (distinct >= 2) {
    const mx = pts.reduce((s, p) => s + p[0], 0) / n, my = pts.reduce((s, p) => s + p[1], 0) / n;
    const b = pts.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0) / pts.reduce((s, p) => s + (p[0] - mx) ** 2, 0), a = my - b * mx;
    if (b > 0 && a >= 0) return { base_oz: +a.toFixed(2), per_magnet_oz: +b.toFixed(3), samples: n, method: 'fit' };
  }
  const per = pts.map(([m, w]) => Math.max(0.05, (w - PACKAGING_OZ) / m)).sort((x, y) => x - y), mid = per.length >> 1;
  const median = per.length % 2 ? per[mid] : (per[mid - 1] + per[mid]) / 2;
  return { base_oz: PACKAGING_OZ, per_magnet_oz: +median.toFixed(3), samples: n, method: 'assumed-packaging' };
}
// Estimated weight for a magnet count (from the shipping settings, the same numbers customers are charged by), what the
// customer pays for it, what the logged shipments would predict, and what your past packages around that weight cost.
async function estimate(magnets) {
  const model = await weightModel(), ship = await costs.shippingConfig();
  const m = Math.max(0, Number(magnets) || 0);
  if (!m) return { model, magnets: m, weight_oz: null, charge_cents: null, learned_oz: null, cost: null };
  const { weight_oz, cents: charge_cents } = catalog.shippingFor(m, ship);
  const learned_oz = model ? Math.round((model.base_oz + model.per_magnet_oz * m) * 10) / 10 : null;
  const near = (await all(`SELECT SUM(cost_cents) cost_cents, SUM(weight_oz) weight_oz FROM shipments GROUP BY COALESCE(package_id, id) HAVING SUM(weight_oz) > 0 AND SUM(cost_cents) > 0`)).filter(s => Math.abs(Number(s.weight_oz) - weight_oz) <= Math.max(4, weight_oz * 0.25));
  const cs = near.map(s => Number(s.cost_cents));
  return { model, magnets: m, weight_oz, charge_cents, learned_oz, cost: cs.length ? { n: cs.length, min: Math.min(...cs), max: Math.max(...cs), avg: Math.round(cs.reduce((a, b) => a + b, 0) / cs.length) } : null };
}

// Shipments tab: every shipment with its order, plus totals. days = 0 → all time.
async function list({ days = 0 } = {}) {
  const d = Math.max(0, Number(days) || 0);
  const rows = (await all(`SELECT s.*, o.order_no, o.name, o.email, o.qty order_qty, o.bundle_name, o.shipping_cents charged_cents, o.city, o.state FROM shipments s JOIN orders o ON o.id = s.order_id
    ${d ? `WHERE COALESCE(s.ship_date, date(s.created_at)) >= date('now', '-${d} days')` : ''} ORDER BY COALESCE(s.ship_date, date(s.created_at)) DESC, s.id DESC LIMIT 1000`)).map(parseRow);
  if (rows.length) { await attachDocs(rows, 'id, shipment_id, filename, content_type'); await attachPackages(rows); }
  const spent = rows.reduce((n, r) => n + Number(r.cost_cents || 0), 0);
  const magnets = rows.reduce((n, r) => n + Number(r.magnets || 0), 0);
  // a shared package is several rows (one per order) but one box
  const boxes = new Map();
  for (const r of rows) { const k = r.package_id || r.id, b = boxes.get(k) || { w: 0 }; b.w += Number(r.weight_oz || 0); boxes.set(k, b); }
  const weighed = [...boxes.values()].filter(b => b.w > 0).map(b => ({ weight_oz: b.w }));
  const charged = [...new Map(rows.map(r => [r.order_id, Number(r.charged_cents || 0)])).values()].reduce((a, b) => a + b, 0);   // once per order
  const model = await weightModel();
  return {
    rows, model,
    totals: { shipments: boxes.size, spent_cents: spent, charged_cents: charged, avg_cents: boxes.size ? Math.round(spent / boxes.size) : null,
      per_magnet_cents: magnets ? Math.round(spent / magnets) : null, magnets, avg_weight_oz: weighed.length ? +(weighed.reduce((n, r) => n + Number(r.weight_oz), 0) / weighed.length).toFixed(1) : null }
  };
}

// ---- Pirate Ship ----
// Spreadsheet of paid orders not shipped yet, for Pirate Ship's "upload a spreadsheet" (it maps columns by header and
// remembers the mapping). "Order ID" is carried through to Pirate Ship's shipment export, which is how the admin's
// import matches tracking numbers back to orders; "Rubber Stamp 1" prints the order number on the label.
// Orders waiting for the same customer at the same address are one package: one row, the magnets added up, the order
// numbers joined ("MG-2108 + MG-2109"), which the import splits back out.
// With orderId, that order (any status) plus withIds that are waiting at the same address, for one label from the drawer.
async function pirateShipCsv({ orderId, withIds = [] } = {}) {
  const ship = await costs.shippingConfig();
  const fields = 'id, order_no, name, email, phone, address1, address2, city, state, zip, country, qty';
  let groups;
  if (orderId) {
    const o = await one(`SELECT ${fields} FROM orders WHERE id = ?`, [orderId]);
    if (!o) return { csv: '', count: 0, groups: [] };
    const ok = new Set([...await companions(orderId), ...await packageMates(orderId)].map(c => c.id)), g = [o];
    for (const wid of new Set(withIds.map(Number))) if (ok.has(wid)) g.push(await one(`SELECT ${fields} FROM orders WHERE id = ?`, [wid]));
    groups = [g];
  } else {
    const by = new Map();
    for (const o of await all(`SELECT ${fields} FROM orders WHERE payment_status = 'paid' AND status IN ('paid', 'printing') AND mock = 0 AND delivery != 'local' ORDER BY paid_at, id`)) {
      const k = String(o.email || '').toLowerCase() + '#' + addrKey(o);
      if (!by.has(k)) by.set(k, []);
      by.get(k).push(o);
    }
    groups = [...by.values()];
  }
  const cols = ['Order ID', 'Name', 'Email', 'Phone', 'Address Line 1', 'Address Line 2', 'City', 'State', 'Zip', 'Country', 'Pounds', 'Ounces', 'Magnets', 'Rubber Stamp 1'];
  const cell = v => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const rows = groups.map(g => {
    const o = g[0], qty = g.reduce((n, x) => n + Number(x.qty || 0), 0), ref = g.map(x => x.order_no).join(' + ');
    const oz = Math.ceil(catalog.shippingFor(qty, ship).weight_oz);
    const phone = String(g.map(x => x.phone).find(Boolean) || '').replace(/\D/g, '').slice(-10);
    return [ref, o.name, o.email, phone, o.address1, o.address2 || '', o.city, o.state, o.zip, o.country || 'US', Math.floor(oz / 16), oz % 16, qty, ref].map(cell).join(',');
  });
  return { csv: [cols.join(','), ...rows].join('\r\n') + '\r\n', count: groups.length, groups: groups.map(g => g.map(x => x.order_no)) };
}

module.exports = { pirateShipCsv, companions, packageMates, add, update, remove, get, forOrders, addCost, removeCost, costsFor, addDocument, removeDocument, documentsFor, weightModel, estimate, list, syncOrderCosts, fmtWeight };
