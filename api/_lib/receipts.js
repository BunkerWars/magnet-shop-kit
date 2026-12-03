// Restock receipts: upload a photo or PDF, Claude reads it into lines matched to inventory items, you check them and
// "Add to stock" receives each line (moving-average unit cost, a purchase txn per line). Needs ANTHROPIC_API_KEY for the
// reading step; without it you can still store receipts and fill the lines in by hand.
const { one, all, run } = require('./db');
const costs = require('./costs');
const storage = require('./storage');

const MODEL = 'claude-opus-5-5';
const keySet = () => !!process.env.ANTHROPIC_API_KEY;
let client = null;
function anthropic() {
  if (!client) {
    const sdk = require('@anthropic-ai/sdk');
    const Anthropic = sdk.default || sdk;
    client = new Anthropic({ timeout: 50_000, maxRetries: 1 });   // stays inside Vercel's 60 s function limit
  }
  return client;
}

const nul = type => ({ anyOf: [{ type }, { type: 'null' }] });
// Structured output schema (every object closed, every field required, nullable where a receipt may not say).
const SCHEMA = {
  type: 'object',
  properties: {
    vendor: nul('string'),
    purchased_on: { anyOf: [{ type: 'string', format: 'date' }, { type: 'null' }] },
    subtotal_cents: nul('integer'), tax_cents: nul('integer'), shipping_cents: nul('integer'), total_cents: nul('integer'),
    lines: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          description: { type: 'string' },
          qty: { type: 'number' },
          line_total_cents: nul('integer'),
          kind: { type: 'string', enum: ['supply', 'other'] },
          item_id: nul('integer'),
          inv_qty: nul('number'),
          new_item_name: nul('string'),
          new_item_unit: nul('string'),
          note: nul('string')
        },
        required: ['description', 'qty', 'line_total_cents', 'kind', 'item_id', 'inv_qty', 'new_item_name', 'new_item_unit', 'note'],
        additionalProperties: false
      }
    },
    notes: nul('string')
  },
  required: ['vendor', 'purchased_on', 'subtotal_cents', 'tax_cents', 'shipping_cents', 'total_cents', 'lines', 'notes'],
  additionalProperties: false
};

const SYSTEM = `You read purchase receipts and invoices for ${require('../../store.config').name}, ${require('../../store.config').about}. You get the receipt and the shop's inventory list, and you return the receipt as data.

Amounts are integer cents in the receipt's currency. Use null for anything the receipt doesn't show; never invent a number.

For each purchased line:
- kind "supply" if it's something the shop uses to make or ship magnets (photo paper, magnet supply sets, ink, mailers, insert cards, tape, packaging); otherwise "other" (personal items, fees, unrelated goods).
- item_id: the id of the inventory item it restocks, only when it is clearly the same thing. Otherwise null.
- inv_qty: how many of that inventory item's unit this line adds, counting pack sizes. Example: 2 packs of 100 sheets for an item whose unit is "sheet" is 200. Null when you can't tell the pack size or there's no item_id; say why in note.
- For a supply with no matching item, set new_item_name (short, clear) and new_item_unit (the unit you'd count it in, like "sheet", "set", "each"); otherwise both null.
- note: one short sentence only when something needs a human check (unclear pack size, a guess), otherwise null.

notes: anything about the whole receipt worth knowing (a refund, a partial order), otherwise null.`;

// Bytes of a stored receipt → the content block Claude takes (PDF document or image).
async function fileBlock(r) {
  const { buf, type } = await storage.readObject(r.url);
  const media = (r.content_type || type || '').split(';')[0];
  if (media === 'application/pdf') return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buf.toString('base64') } };
  const img = storage.imageType(buf) || (/^image\/(jpeg|png|webp|gif)$/.test(media) ? media : null);
  if (!img) throw Object.assign(new Error('Claude reads JPEG, PNG, WebP or PDF receipts. Save this one as one of those.'), { status: 400 });
  return { type: 'image', source: { type: 'base64', media_type: img, data: buf.toString('base64') } };
}

// Read one receipt with Claude and store what it found. Returns the updated receipt.
async function read(id) {
  const r = await one(`SELECT * FROM receipts WHERE id = ?`, [id]);
  if (!r) throw Object.assign(new Error('Receipt not found'), { status: 404 });
  if (r.status === 'applied') throw Object.assign(new Error('Already added to stock'), { status: 400 });
  if (!keySet()) throw Object.assign(new Error('Add ANTHROPIC_API_KEY in Vercel to read receipts with AI. You can still fill in the lines yourself.'), { status: 503 });
  const inventory = (await costs.items()).map(i => ({ id: i.id, sku: i.sku, name: i.name, unit: i.unit, supplier: i.supplier }));
  try {
    const block = await fileBlock(r);
    const response = await anthropic().beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',                         // a safety decline re-runs on a fallback model instead of failing
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
      system: SYSTEM,
      messages: [{ role: 'user', content: [block, { type: 'text', text: `Inventory items (JSON):\n${JSON.stringify(inventory)}\n\nRead this receipt.` }] }]
    });
    if (response.stop_reason === 'refusal') throw new Error('The AI declined to read this file.');
    if (response.stop_reason === 'max_tokens') throw new Error('The receipt was too long to read in one go.');
    const text = response.content.find(b => b.type === 'text')?.text;
    const out = JSON.parse(text || '{}');
    const known = new Set(inventory.map(i => i.id));
    const lines = (out.lines || []).map(l => ({ ...l, item_id: known.has(l.item_id) ? l.item_id : null }));   // ignore ids that aren't ours
    const data = { lines, notes: out.notes || null, model: response.model };
    await run(`UPDATE receipts SET status = 'read', error = NULL, vendor = ?, purchased_on = ?, subtotal_cents = ?, tax_cents = ?, shipping_cents = ?, total_cents = ?, data = ? WHERE id = ?`,
      [out.vendor || null, out.purchased_on || null, out.subtotal_cents ?? null, out.tax_cents ?? null, out.shipping_cents ?? null, out.total_cents ?? null, JSON.stringify(data), id]);
  } catch (e) {
    // Marked failed (not left "new"), so the admin page doesn't retry it on every load; "Read again" still works.
    await run(`UPDATE receipts SET status = 'failed', error = ? WHERE id = ?`, [String(e.message || e).slice(0, 400), id]);
    throw Object.assign(new Error(e.status === 400 ? e.message : `Couldn't read it: ${e.message || e}`), { status: e.status === 400 ? 400 : 502 });
  }
  return get(id);
}

const get = async id => { const r = await one(`SELECT * FROM receipts WHERE id = ?`, [id]); if (r) r.data = r.data ? JSON.parse(r.data) : { lines: [] }; return r; };
const list = async () => (await all(`SELECT id, created_at, filename, content_type, url, status, vendor, purchased_on, total_cents, error, applied_at FROM receipts ORDER BY id DESC LIMIT 200`));

// Add the checked lines to stock. body: { vendor, purchased_on, total_cents, tax_cents, shipping_cents, include_extras,
//   lines: [{ description, item_id | new_item_name + new_item_unit, inv_qty, line_total_cents, skip }] }
// include_extras spreads tax + shipping over the stocked lines by their share of the total (landed cost).
async function apply(id, b) {
  const r = await get(id);
  if (!r) throw Object.assign(new Error('Receipt not found'), { status: 404 });
  if (r.status === 'applied') throw Object.assign(new Error('Already added to stock'), { status: 400 });
  const lines = (b.lines || []).filter(l => !l.skip && (l.item_id || l.new_item_name) && Number(l.inv_qty) > 0);
  if (!lines.length) throw Object.assign(new Error('Pick an inventory item and a quantity for at least one line'), { status: 400 });
  const extras = b.include_extras ? (Number(b.tax_cents) || 0) + (Number(b.shipping_cents) || 0) : 0;
  const base = lines.reduce((n, l) => n + (Number(l.line_total_cents) || 0), 0);
  const vendor = String(b.vendor || r.vendor || '').trim() || null;
  const note = `Receipt #${id}${vendor ? ' · ' + vendor : ''}${b.purchased_on ? ' · ' + b.purchased_on : ''}`;
  const applied = [], madeByName = new Map();
  for (const l of lines) {
    let itemId = Number(l.item_id) || null;
    if (!itemId) {
      // A new product: reuse one with the same name (from this receipt or already in inventory) rather than duplicating it.
      const name = String(l.new_item_name).trim(), key = name.toLowerCase();
      itemId = madeByName.get(key) || (await one(`SELECT id FROM inventory_items WHERE archived = 0 AND lower(name) = ?`, [key]))?.id
        || (await costs.saveItem({ name, unit: l.new_item_unit || 'each', supplier: vendor, url: l.url })).id;
      madeByName.set(key, itemId);
    }
    const url = costs.cleanUrl(l.url);
    if (url) await run(`UPDATE inventory_items SET url = ? WHERE id = ? AND (url IS NULL OR url = '')`, [url, itemId]);   // keep a link you set yourself
    const cost = Math.round((Number(l.line_total_cents) || 0) + (base ? extras * (Number(l.line_total_cents) || 0) / base : 0));
    await costs.receiveStock(itemId, Number(l.inv_qty), cost, note);
    applied.push({ description: l.description, item_id: itemId, inv_qty: Number(l.inv_qty), cost_cents: cost });
  }
  const data = { ...r.data, lines: b.lines, applied };
  await run(`UPDATE receipts SET status = 'applied', applied_at = datetime('now'), vendor = ?, purchased_on = ?, total_cents = ?, tax_cents = ?, shipping_cents = ?, data = ? WHERE id = ?`,
    [vendor, b.purchased_on || r.purchased_on || null, num(b.total_cents, r.total_cents), num(b.tax_cents, r.tax_cents), num(b.shipping_cents, r.shipping_cents), JSON.stringify(data), id]);
  return get(id);
}
const num = (v, d) => v === '' || v == null ? d ?? null : Math.round(Number(v));

// Save edits without adding to stock (vendor, date, totals, lines, notes).
async function save(id, b) {
  const r = await get(id);
  if (!r) throw Object.assign(new Error('Receipt not found'), { status: 404 });
  const data = { ...r.data, lines: Array.isArray(b.lines) ? b.lines : r.data.lines, ...(b.source ? { source: b.source } : {}) };
  // Lines filled in (by hand or the free in-browser reader) make it "ready to check"; applied stays applied.
  const status = r.status === 'applied' ? 'applied' : (data.lines || []).length ? 'read' : r.status;
  await run(`UPDATE receipts SET vendor = ?, purchased_on = ?, subtotal_cents = ?, total_cents = ?, tax_cents = ?, shipping_cents = ?, notes = ?, data = ?, status = ?, error = CASE WHEN ? = 'read' THEN NULL ELSE error END WHERE id = ?`,
    [b.vendor ?? r.vendor, b.purchased_on ?? r.purchased_on, num(b.subtotal_cents, r.subtotal_cents), num(b.total_cents, r.total_cents), num(b.tax_cents, r.tax_cents), num(b.shipping_cents, r.shipping_cents), b.notes ?? r.notes, JSON.stringify(data), status, status, id]);
  return get(id);
}

module.exports = { read, get, list, apply, save, aiReady: keySet, MODEL };
