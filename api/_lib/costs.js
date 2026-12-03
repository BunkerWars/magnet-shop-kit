// Costs: inventory, bill of materials (BOM) → COGS per order, payment fees, settings.
const { all, one, run, logActivity } = require('./db');
const { BUNDLES, ACTIVE, quote } = require('./catalog');
const STORE = require('../../store.config');

// ---- settings (small key/value store; numbers stored as strings) ----
const DEFAULTS = {
  paypal_fee_pct: '3.49',        // PayPal standard checkout: 3.49% + $0.49 (US)
  paypal_fee_fixed_cents: '49',
  default_ship_cost_cents: '750', // what a label usually costs you ($6-9 as of Nov 2026)
  low_stock_alerted_on: '',
  // What the customer pays for shipping: estimated package weight (packaging + magnets) → price from the rate table.
  // Rates cover USPS Ground Advantage commercial (Pirate Ship) to zone 8, Notice 123 eff. Oct 4 2026:
  // ≤15.99 oz $8.95 · ≤2 lb $13.42 · ≤3 lb $16.30 · ≤5 lb $20.24.
  ship_pack_oz: '2',              // bubble mailer + insert card
  ship_per_magnet_oz: '1',        // one finished 2.5×3.5 magnet: a box of 24 weighed 2 lb (Nov 2026); weigh a few and update
  ship_rates: JSON.stringify([{ up_to_oz: 15.99, cents: 895 }, { up_to_oz: 32, cents: 1395 }, { up_to_oz: 48, cents: 1695 }, { up_to_oz: 80, cents: 2095 }]),
  // Local delivery: free, you drive it over. Offered at checkout only when the ZIP is on this list.
  // Starting values from store.config.js → local; edited in the admin (Costs → Local delivery) after that.
  local_delivery: STORE.local && String(STORE.local.zips || '').trim() ? '1' : '0',
  local_miles: String(STORE.local && STORE.local.miles || 25),
  local_zips: String(STORE.local && STORE.local.zips || '')
};
// Settings → { enabled, miles, zips: ['93611', …] }
function localConfig(s) {
  const zips = [...new Set(String(s.local_zips || '').match(/\b\d{5}\b/g) || [])].sort();
  return { enabled: s.local_delivery === '1' && zips.length > 0, miles: Number(s.local_miles) || 25, zips };
}
const localDelivery = async () => localConfig(await getSettings());
// Settings → { pack_oz, per_magnet_oz, rates: [{ up_to_oz, cents }] sorted }. Bad JSON falls back to the defaults.
function shipConfig(s) {
  let rates; try { rates = JSON.parse(s.ship_rates); } catch (e) { rates = null; }
  if (!Array.isArray(rates) || !rates.length) rates = JSON.parse(DEFAULTS.ship_rates);
  rates = rates.map(r => ({ up_to_oz: Number(r.up_to_oz), cents: Math.round(Number(r.cents)) })).filter(r => r.up_to_oz > 0 && r.cents >= 0).sort((a, b) => a.up_to_oz - b.up_to_oz);
  return { pack_oz: Math.max(0, Number(s.ship_pack_oz) || 0), per_magnet_oz: Math.max(0, Number(s.ship_per_magnet_oz) || 0), rates: rates.length ? rates : JSON.parse(DEFAULTS.ship_rates) };
}
const shippingConfig = async () => shipConfig(await getSettings());
async function getSettings() {
  const rows = await all(`SELECT key, value FROM settings`);
  const s = { ...DEFAULTS };
  for (const r of rows) s[r.key] = r.value;
  return s;
}
async function setSetting(key, value) {
  await run(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [key, String(value ?? '')]);
}

// ---- inventory ----
const items = (includeArchived = false) => all(`SELECT * FROM inventory_items ${includeArchived ? '' : 'WHERE archived = 0'} ORDER BY name`);
const item = id => one(`SELECT * FROM inventory_items WHERE id = ?`, [id]);

// Reorder link: http(s) only; Amazon product links are shortened to amazon.com/dp/<ASIN>.
function cleanUrl(u) {
  const s = String(u || '').trim();
  if (!/^https?:\/\/\S+$/i.test(s)) return null;
  const m = s.match(/amazon\.[a-z.]+\/(?:[^?#]*\/)?(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
  return m ? `https://www.amazon.com/dp/${m[1].toUpperCase()}` : s.slice(0, 600);
}
async function saveItem(b) {
  const fields = { sku: (b.sku || '').trim() || null, name: String(b.name || '').trim(), unit: (b.unit || 'each').trim(), reorder_at: Number(b.reorder_at) || 0, supplier: (b.supplier || '').trim() || null, notes: (b.notes || '').trim() || null };
  if (!fields.name) throw new Error('Name is required');
  if (b.id) {
    const sets = Object.keys(fields).map(k => `${k} = ?`);
    const args = Object.values(fields);
    if (b.unit_cost !== undefined && b.unit_cost !== '') { sets.push('unit_cost_cents = ?'); args.push(Math.round(Number(b.unit_cost) * 100)); }
    if (b.qty_on_hand !== undefined && b.qty_on_hand !== '') { sets.push('qty_on_hand = ?'); args.push(Number(b.qty_on_hand)); }
    if (b.url !== undefined) { sets.push('url = ?'); args.push(cleanUrl(b.url)); }
    await run(`UPDATE inventory_items SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`, [...args, b.id]);
    return item(b.id);
  }
  const r = await run(`INSERT INTO inventory_items (sku, name, unit, unit_cost_cents, qty_on_hand, reorder_at, supplier, notes, url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [fields.sku, fields.name, fields.unit, Math.round(Number(b.unit_cost || 0) * 100), Number(b.qty_on_hand) || 0, fields.reorder_at, fields.supplier, fields.notes, cleanUrl(b.url)]);
  if (Number(b.qty_on_hand) > 0) await run(`INSERT INTO inventory_txns (item_id, type, qty, unit_cost_cents, total_cents, note) VALUES (?, 'purchase', ?, ?, ?, 'Opening stock')`, [r.lastInsertRowid, Number(b.qty_on_hand), Math.round(Number(b.unit_cost || 0) * 100), Math.round(Number(b.qty_on_hand) * Number(b.unit_cost || 0) * 100)]);
  return item(r.lastInsertRowid);
}

// Receive a purchase: qty units for total $. Unit cost becomes a moving average.
async function receiveStock(item_id, qty, total_cents, note) {
  const it = await item(item_id);
  if (!it) throw new Error('item not found');
  qty = Number(qty); total_cents = Math.round(Number(total_cents));
  if (!(qty > 0)) throw new Error('qty must be > 0');
  const unit = Math.round(total_cents / qty);
  const oldQty = Math.max(0, it.qty_on_hand), newQty = oldQty + qty;
  const avg = oldQty > 0 && it.unit_cost_cents > 0 ? Math.round((oldQty * it.unit_cost_cents + total_cents) / newQty) : unit;
  await run(`UPDATE inventory_items SET qty_on_hand = qty_on_hand + ?, unit_cost_cents = ?, updated_at = datetime('now') WHERE id = ?`, [qty, avg, item_id]);
  await run(`INSERT INTO inventory_txns (item_id, type, qty, unit_cost_cents, total_cents, note) VALUES (?, 'purchase', ?, ?, ?, ?)`, [item_id, qty, unit, total_cents, note || null]);
  return item(item_id);
}

// Manual correction (count, waste, samples). qty_delta may be negative.
async function adjustStock(item_id, qty_delta, note, type = 'adjust') {
  const it = await item(item_id);
  if (!it) throw new Error('item not found');
  qty_delta = Number(qty_delta);
  if (!qty_delta) throw new Error('qty is required');
  await run(`UPDATE inventory_items SET qty_on_hand = qty_on_hand + ?, updated_at = datetime('now') WHERE id = ?`, [qty_delta, item_id]);
  await run(`INSERT INTO inventory_txns (item_id, type, qty, unit_cost_cents, total_cents, note) VALUES (?, ?, ?, ?, ?, ?)`, [item_id, ['adjust', 'waste', 'use'].includes(type) ? type : 'adjust', qty_delta, it.unit_cost_cents, Math.round(qty_delta * it.unit_cost_cents), note || null]);
  return item(item_id);
}

// ---- bill of materials ----
// One row per (bundle, item): how much of the item ONE magnet uses, plus a per-order amount (mailer, insert card…)
const bomRows = () => all(`SELECT b.*, i.name item_name, i.unit, i.unit_cost_cents, i.qty_on_hand FROM bom b JOIN inventory_items i ON i.id = b.item_id ORDER BY b.bundle_key, i.name`);
async function setBom(bundle_key, rows) {
  if (!BUNDLES.some(b => b.key === bundle_key)) throw new Error('unknown bundle');
  await run(`DELETE FROM bom WHERE bundle_key = ?`, [bundle_key]);
  for (const r of rows || []) {
    const pm = Number(r.qty_per_magnet) || 0, po = Number(r.qty_per_order) || 0;
    if (!r.item_id || (!pm && !po)) continue;
    await run(`INSERT INTO bom (bundle_key, item_id, qty_per_magnet, qty_per_order) VALUES (?, ?, ?, ?)`, [bundle_key, Number(r.item_id), pm, po]);
  }
}
// Lines of {item, qty, cents} for a given bundle + magnet count
async function bomUsage(bundle_key, qty) {
  const rows = await all(`SELECT b.*, i.name item_name, i.unit, i.unit_cost_cents FROM bom b JOIN inventory_items i ON i.id = b.item_id WHERE b.bundle_key = ?`, [bundle_key]);
  return rows.map(r => { const q = r.qty_per_magnet * qty + r.qty_per_order; return { item_id: r.item_id, item_name: r.item_name, unit: r.unit, qty: q, unit_cost_cents: r.unit_cost_cents, cents: Math.round(q * r.unit_cost_cents) }; });
}
async function cogsFor(bundle_key, qty) { return (await bomUsage(bundle_key, qty)).reduce((n, l) => n + l.cents, 0); }

// Cost table for the Costs tab: every bundle × tier with COGS, fee estimate, margin
async function bundleEconomics() {
  const s = await getSettings(), ship = shipConfig(s);
  const out = [];
  for (const b of ACTIVE) {
    const tiers = [];
    for (const t of [...b.tiers, ...(b.bulk ? [{ qty: b.bulk.min, cents: b.bulk.min * b.bulk.each_cents, bulk: true }] : [])]) {   // bulk: its minimum
      const q = quote(b.key, t.qty, { ship }), shipIn = q ? q.shipping_cents : 0, total = t.cents + shipIn;   // the customer pays shipping on top
      const cogs = await cogsFor(b.key, t.qty);
      const fee = estimateFee(total, s);
      const label = Number(s.default_ship_cost_cents) || 0;
      const profit = total - cogs - fee - label;
      tiers.push({ qty: t.qty, bulk: !!t.bulk, price_cents: t.cents, shipping_cents: shipIn, weight_oz: q ? q.weight_oz : null, cogs_cents: cogs, fee_cents: fee, ship_cost_cents: label, profit_cents: profit, margin_pct: total ? Math.round(100 * profit / total) : 0 });
    }
    out.push({ key: b.key, name: b.name, tiers });
  }
  return out;
}

// ---- starter inventory (store.config.js → inventory) ----
// Retire supplies you no longer use, add the ones each magnet is made from, and point each size's bill of materials at
// them. Runs once per database (inventory_setup remembers the key), so cost of goods works from the first order.
let inventorySetup = null;
function ensureInventorySetup() {
  return inventorySetup || (inventorySetup = (async () => {
    const inv = STORE.inventory;
    if (!inv || !inv.key || (await getSettings()).inventory_setup === inv.key) return;
    const r = inv.retire || {}, skus = r.skus || [];
    if (skus.length || r.nameLike) {
      const where = `archived = 0 AND (${[skus.length && `sku IN (${skus.map(() => '?').join(',')})`, r.nameLike && 'name LIKE ?'].filter(Boolean).join(' OR ')})`;
      const args = [...skus, ...(r.nameLike ? [r.nameLike] : [])];
      await run(`DELETE FROM bom WHERE item_id IN (SELECT id FROM inventory_items WHERE ${where})`, args);
      await run(`UPDATE inventory_items SET archived = 1, updated_at = datetime('now') WHERE ${where}`, args);
    }
    const ids = {};
    for (const { sku, create = true, ...make } of inv.items || []) {
      const row = (await one(`SELECT * FROM inventory_items WHERE sku = ? AND archived = 0`, [sku])) || (create && make.name ? await saveItem({ sku, ...make }) : null);
      if (row) ids[sku] = row.id;
    }
    for (const [bundle, lines] of Object.entries(inv.bom || {})) await setBom(bundle, lines.filter(l => ids[l.sku]).map(({ sku, ...q }) => ({ item_id: ids[sku], ...q })));
    await setSetting('inventory_setup', inv.key);
  })().then(async () => {
    // Nov 2026: labels run $6-9, not $4.50. Move a label cost still on the old default once; a value you typed stays.
    const s = await getSettings();
    if (s.ship_cost_v2) return;
    if (!s.default_ship_cost_cents || s.default_ship_cost_cents === '450') await setSetting('default_ship_cost_cents', DEFAULTS.default_ship_cost_cents);
    await setSetting('ship_cost_v2', '1');
  }).catch(e => { inventorySetup = null; throw e; }));
}

// ---- fees ----
function estimateFee(total_cents, s) {
  const pct = Number(s.paypal_fee_pct) || 0, fixed = Number(s.paypal_fee_fixed_cents) || 0;
  return Math.round(total_cents * pct / 100 + fixed);
}

// ---- order hooks ----
// Snapshot COGS + fee on the order (called when paid). Real PayPal fee wins over the estimate.
async function snapshotOrderCosts(order, { fee_cents } = {}) {
  await ensureInventorySetup();
  const s = await getSettings();
  const cogs = await cogsFor(order.bundle_key, order.qty);
  const fee = fee_cents != null ? fee_cents : estimateFee(order.total_cents, s);
  const label = order.delivery === 'local' ? 0 : Number(s.default_ship_cost_cents) || 0;   // hand-delivered: no label
  await run(`UPDATE orders SET cogs_cents = COALESCE(cogs_cents, ?), fee_cents = ?, ship_cost_cents = COALESCE(ship_cost_cents, ?) WHERE id = ?`, [cogs, fee, label, order.id]);
  return { cogs_cents: cogs, fee_cents: fee };
}
// Pull materials out of stock once per order (first time it hits printing/shipped).
async function deductInventory(order, actor = 'system') {
  const fresh = await one(`SELECT inventory_deducted FROM orders WHERE id = ?`, [order.id]);
  if (!fresh || fresh.inventory_deducted) return 0;
  await ensureInventorySetup();
  const lines = await bomUsage(order.bundle_key, order.qty);
  for (const l of lines) {
    if (!l.qty) continue;
    await run(`UPDATE inventory_items SET qty_on_hand = qty_on_hand - ?, updated_at = datetime('now') WHERE id = ?`, [l.qty, l.item_id]);
    await run(`INSERT INTO inventory_txns (item_id, type, qty, unit_cost_cents, total_cents, order_id, note) VALUES (?, 'use', ?, ?, ?, ?, ?)`, [l.item_id, -l.qty, l.unit_cost_cents, -l.cents, order.id, `Used for ${order.order_no}`]);
  }
  await run(`UPDATE orders SET inventory_deducted = 1 WHERE id = ?`, [order.id]);
  if (lines.length) await logActivity(order.id, 'system', `Inventory deducted: ${lines.map(l => `${+l.qty.toFixed(2)} ${l.unit} ${l.item_name}`).join(', ')}`, actor);
  return lines.length;
}
const lowStock = () => all(`SELECT * FROM inventory_items WHERE archived = 0 AND reorder_at > 0 AND qty_on_hand <= reorder_at ORDER BY (qty_on_hand / reorder_at)`);
const inventoryValueCents = async () => Number((await one(`SELECT COALESCE(SUM(qty_on_hand * unit_cost_cents), 0) c FROM inventory_items WHERE archived = 0`)).c);

module.exports = { shipConfig, shippingConfig, localConfig, localDelivery, cleanUrl, getSettings, setSetting, items, item, saveItem, receiveStock, adjustStock, bomRows, setBom, bomUsage, cogsFor, bundleEconomics, estimateFee, snapshotOrderCosts, deductInventory, lowStock, inventoryValueCents, ensureInventorySetup };
