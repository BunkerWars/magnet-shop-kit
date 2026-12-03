// Product catalog — the ONE place to edit sizes, pack tiers and prices.
// Served to the storefront via GET /api/public/catalog and used server-side to price orders.
// Prices are in cents. Tiers are "buy N magnets for $X".

const DPI = 300;               // print resolution of the files customers upload
const BLEED_IN = 0.125;        // extra image past the trim edge, per side (standard 1/8")
const SHIPPING_CENTS = 795;    // fallback flat shipping when no weight rates are passed in (mock data, old scripts)
// Real orders are priced by weight: quote(…, { ship }) with ship = costs.shipConfig(settings), set in admin → Costs.
const FREE_SHIPPING_OVER_CENTS = null;  // free shipping at/above this subtotal; null = never free
const SHIP_DAYS = process.env.SHIP_DAYS || '2-3';

// Since Nov 2026 we only make 2.5×3.5 (pressed on the Titan Press). The other sizes are `retired`: no longer sold or
// shown, but kept so past orders still resolve their size.
const BUNDLES = [
  {
    key: '2.5x3.5', slug: '2-5x3-5-photo-magnets', shape: 'rectangle', w: 2.5, h: 3.5,
    name: '2.5" × 3.5" Rectangle Bundle', short: '2.5×3.5 Rectangle',
    blurb: 'Trading-card size. Save-the-dates, business cards, the family portrait.',
    tiers: [{ qty: 6, cents: 3300 }, { qty: 12, cents: 6000 }, { qty: 24, cents: 10800 }],
    bulk: { min: 50, max: 1000, each_cents: 450 },   // bulk: any count from min to max at the 24-pack's per-magnet price
    featured: true
  },
  {
    key: '2x2', slug: '2x2-photo-magnets', shape: 'square', w: 2, h: 2, retired: true,
    name: '2" × 2" Square Bundle', short: '2×2 Square',
    blurb: 'Our mini. Perfect for faces, pets and little moments. Fits anywhere.',
    tiers: [{ qty: 6, cents: 3300 }, { qty: 12, cents: 6000 }, { qty: 24, cents: 10800 }]
  },
  {
    key: '2.5x2.5', slug: '2-5x2-5-photo-magnets', shape: 'square', w: 2.5, h: 2.5, retired: true,
    name: '2.5" × 2.5" Square Bundle', short: '2.5×2.5 Square',
    blurb: 'The crowd favorite. Instagram-sized squares with room to breathe.',
    tiers: [{ qty: 6, cents: 3600 }, { qty: 12, cents: 6600 }, { qty: 24, cents: 12000 }]
  },
  {
    key: '3x3', slug: '3x3-photo-magnets', shape: 'square', w: 3, h: 3, retired: true,
    name: '3" × 3" Square Bundle', short: '3×3 Square',
    blurb: 'Big and bold. Group shots, landscapes and statement pieces.',
    tiers: [{ qty: 6, cents: 3900 }, { qty: 12, cents: 7200 }, { qty: 24, cents: 13200 }]
  },
  {
    key: '2x3', slug: '2x3-photo-magnets', shape: 'rectangle', w: 2, h: 3, retired: true,
    name: '2" × 3" Rectangle Bundle', short: '2×3 Rectangle',
    blurb: 'Classic photo proportions in a wallet-sized magnet. Portrait or landscape.',
    tiers: [{ qty: 6, cents: 3600 }, { qty: 12, cents: 6600 }, { qty: 24, cents: 12000 }]
  }
];
const ACTIVE = BUNDLES.filter(b => !b.retired);

const getBundle = key => BUNDLES.find(b => b.key === key) || null;

// Pixel size of the file we want for a given bundle + orientation (trim + bleed on every side).
function printSize(bundle, orientation = 'portrait') {
  let w = bundle.w, h = bundle.h;
  if (bundle.shape === 'rectangle' && orientation === 'landscape') [w, h] = [h, w];
  const full_w = w + BLEED_IN * 2, full_h = h + BLEED_IN * 2;
  return { trim_w_in: w, trim_h_in: h, full_w_in: full_w, full_h_in: full_h, px_w: Math.round(full_w * DPI), px_h: Math.round(full_h * DPI) };
}

// Estimated package weight for a magnet count, and the shipping price for it from the rate table.
// ship = { pack_oz, per_magnet_oz, rates: [{ up_to_oz, cents }] } (heavier than the last rate → the last rate).
// Heavier than the last step (bulk orders): keep going at the last two steps' price per pound. order.js mirrors this.
function shippingFor(qty, ship) {
  const weight_oz = Math.round((ship.pack_oz + ship.per_magnet_oz * Number(qty || 0)) * 10) / 10;
  const R = ship.rates, rate = R.find(r => weight_oz <= r.up_to_oz);
  if (rate || !R.length) return { weight_oz, cents: rate ? rate.cents : SHIPPING_CENTS };
  const last = R[R.length - 1], prev = R[R.length - 2];
  const perLb = prev ? Math.max(0, (last.cents - prev.cents) / ((last.up_to_oz - prev.up_to_oz) / 16)) : 0;
  return { weight_oz, cents: Math.round(last.cents + Math.ceil((weight_oz - last.up_to_oz) / 16) * perLb) };
}

// Price an order. Returns null if the bundle/qty combination isn't sold (retired sizes only with { retired: true }).
function quote(bundleKey, qty, { retired = false, ship = null } = {}) {
  const bundle = getBundle(bundleKey);
  if (!bundle || (bundle.retired && !retired)) return null;
  const n = Number(qty), b = bundle.bulk;
  const tier = bundle.tiers.find(t => t.qty === n) || (b && Number.isInteger(n) && n >= b.min && n <= b.max ? { qty: n, cents: n * b.each_cents, bulk: true } : null);
  if (!tier) return null;
  const subtotal_cents = tier.cents;
  const byWeight = ship ? shippingFor(tier.qty, ship) : null;
  const shipping_cents = FREE_SHIPPING_OVER_CENTS && subtotal_cents >= FREE_SHIPPING_OVER_CENTS ? 0 : byWeight ? byWeight.cents : SHIPPING_CENTS;
  return { bundle, tier, subtotal_cents, shipping_cents, weight_oz: byWeight ? byWeight.weight_oz : null, total_cents: subtotal_cents + shipping_cents };
}

const money = cents => `$${(cents / 100).toFixed(2).replace(/\.00$/, '')}`;

// What the storefront gets. With ship rates, every pack carries its own shipping price (by weight).
const publicCatalog = (ship = null) => {
  const bundles = ACTIVE.map(b => ({ ...b, tiers: b.tiers.map(t => { const q = quote(b.key, t.qty, { ship }); return { ...t, each_cents: Math.round(t.cents / t.qty), shipping_cents: q.shipping_cents, weight_oz: q.weight_oz }; }) }));
  const all = bundles.flatMap(b => b.tiers.map(t => t.shipping_cents));
  return { dpi: DPI, bleed_in: BLEED_IN, shipping_cents: Math.min(...all), shipping_by_weight: !!ship, shipping_rule: ship ? { pack_oz: ship.pack_oz, per_magnet_oz: ship.per_magnet_oz, rates: ship.rates } : null,
    free_shipping_over_cents: FREE_SHIPPING_OVER_CENTS, ship_days: SHIP_DAYS, bundles };
};

module.exports = { DPI, BLEED_IN, SHIPPING_CENTS, FREE_SHIPPING_OVER_CENTS, SHIP_DAYS, BUNDLES, ACTIVE, getBundle, printSize, shippingFor, quote, money, publicCatalog };
