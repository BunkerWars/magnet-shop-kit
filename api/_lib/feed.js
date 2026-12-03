// Product feed for ChatGPT shopping (OpenAI commerce product feed spec):
//   https://developers.openai.com/commerce/specs/file-upload/products
// One row per purchasable pack (6 / 12 / 24 and the bulk minimum), grouped as variants of one listing. Built live from the
// catalog and the shipping settings, so prices and shipping are always what checkout charges. Served at
//   /feeds/chatgpt.jsonl.gz (submit this as the hosted URL) · /feeds/chatgpt.csv · /feeds/chatgpt.jsonl (to read)
const zlib = require('zlib');
const catalog = require('./catalog');
const costs = require('./costs');
const { siteUrl } = require('./util');

const BRAND = require('../../store.config').name;
const CATEGORY = 'Home & Garden > Decor > Refrigerator Magnets';
const MATERIAL = 'Metal shell, glossy photo paper, clear mylar face, magnetic back';
const usd = cents => `${(Math.round(cents) / 100).toFixed(2)} USD`;
const dollars = cents => `$${(cents / 100).toFixed(2).replace(/\.00$/, '')}`;

async function rows() {
  const ship = await costs.shippingConfig();
  const SITE = siteUrl();
  const out = [];
  for (const b of catalog.ACTIVE) {
    const group = `MAGIS-${b.key.replace(/\W/g, '')}`;   // MAGIS-2535
    const packs = [...b.tiers.map(t => ({ qty: t.qty, cents: t.cents })), ...(b.bulk ? [{ qty: b.bulk.min, cents: b.bulk.min * b.bulk.each_cents, bulk: true }] : [])];
    const img = p => `${SITE}/assets/products/photo-magnets-${p.bulk ? 'bulk' : p.qty}.png`;
    for (const p of packs) {
      const q = catalog.quote(b.key, p.qty, { ship });
      const each = dollars(Math.round(p.cents / p.qty));
      const label = p.bulk ? `Bulk Order of ${p.qty}` : `Pack of ${p.qty}`;
      const howMany = p.bulk
        ? `Bulk order: ${p.qty} magnets at ${each} each; any amount from ${b.bulk.min} to ${b.bulk.max.toLocaleString('en-US')} is the same ${each} per magnet. Popular for business logos, realtor gifts, events and party favors.`
        : `Pack of ${p.qty} magnets (${each} each). Use ${p.qty} different photos or repeat favorites.`;
      out.push({
        item_id: `${group}-${p.bulk ? 'BULK' + p.qty : p.qty}`,
        group_id: group,
        listing_has_variations: true,
        variant_dict: { pack_size: p.bulk ? `${p.qty}+ magnets (bulk)` : `${p.qty} magnets` },
        title: `Custom Photo Magnets, ${b.w} x ${b.h} in, ${label}`,
        description: `Turn your own photos into glossy ${b.w} x ${b.h} inch fridge magnets, the size of a trading card. Upload your photos in the online builder, crop each one and choose portrait or landscape per photo. ${howMany} Each magnet is printed at ${catalog.DPI} DPI on glossy photo paper and pressed into a rigid metal shell with a clear mylar face and a magnetic back. Printed and shipped within ${catalog.SHIP_DAYS} business days by USPS Ground Advantage with tracking. If anything arrives wrong or damaged, we reprint it free.`,
        url: `${SITE}/${b.slug}?pack=${p.bulk ? 'bulk' : p.qty}`,
        brand: BRAND,
        seller_name: BRAND,
        seller_url: `${SITE}/`,
        image_url: img(p),
        additional_image_urls: packs.filter(x => x !== p).map(img),
        price: usd(p.cents),
        availability: 'in_stock',
        condition: 'new',
        product_category: CATEGORY,
        material: MATERIAL,
        size: `${b.w} x ${b.h} in`,
        dimensions: { length: String(b.h), width: String(b.w), unit: 'in' },
        weight: (ship.per_magnet_oz * p.qty).toFixed(2), item_weight_unit: 'oz',
        shipping_price: usd(q.shipping_cents),
        return_policy: `${SITE}/terms#returns`,
        seller_privacy_policy: `${SITE}/privacy`,
        seller_tos: `${SITE}/terms`,
        is_eligible_search: true,
        target_countries: ['US'],
        store_country: 'US'
      });
    }
  }
  return out;
}

const jsonl = async () => (await rows()).map(r => JSON.stringify(r)).join('\n') + '\n';
const jsonlGz = async () => zlib.gzipSync(Buffer.from(await jsonl(), 'utf8'));
// CSV: header row; arrays of URLs comma-separated in one quoted cell; objects and other arrays as JSON (per the spec).
async function csv() {
  const rs = await rows();
  const cols = [...new Set(rs.flatMap(r => Object.keys(r)))];
  const cell = (k, v) => {
    if (v == null) return '';
    const s = k === 'additional_image_urls' ? v.join(',') : typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(','), ...rs.map(r => cols.map(k => cell(k, r[k])).join(','))].join('\r\n') + '\r\n';
}

module.exports = { rows, jsonl, jsonlGz, csv };
