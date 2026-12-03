// Generates one landing page per bundle (from api/_lib/catalog.js), plus sitemap.xml and robots.txt.
// Nav + footer are lifted from index.html so they stay in sync. Run: npm run build
const fs = require('fs');
const path = require('path');
const { ACTIVE: BUNDLES, BLEED_IN, DPI, SHIPPING_CENTS, FREE_SHIPPING_OVER_CENTS, SHIP_DAYS, printSize } = require('../api/_lib/catalog');

const ROOT = path.join(__dirname, '..');
const STORE = require('../store.config');
const SITE = STORE.site.replace(/\/$/, '');   // store.config.js
const index = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const nav = index.match(/<!-- NAV:START -->[\s\S]*?<!-- NAV:END -->/)[0];
const footer = index.match(/<footer class="footer" id="contact">[\s\S]*?<\/footer>/)[0];
const money = c => '$' + (c / 100).toFixed(2).replace(/\.00$/, '');
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

const USES = {
  square: ['Kids and grandkids', 'Pets', 'Instagram favorites', 'Kids\' artwork', 'Travel snapshots', 'Party favors'],
  rectangle: ['Save the dates', 'Family portraits', 'Senior photos', 'Realtor closing gifts', 'Business cards that stick', 'Wedding favors']
};

function page(b) {
  const ps = printSize(b, 'portrait');
  const from = b.tiers[0];
  const others = BUNDLES.filter(x => x.key !== b.key);
  const title = `${b.w}" × ${b.h}" ${b.shape === 'square' ? 'Square' : 'Rectangle'} Photo Magnets | Bundles of 6, 12 &amp; 24 | ${esc(STORE.shortName)}`;
  const desc = `Custom ${b.w}×${b.h} inch ${b.shape} photo magnets: glossy, pressed and printed at 300 DPI. ${b.blurb} Bundles from ${money(from.cents)}, shipped in ${SHIP_DAYS} business days.`;
  const faqs = [
    [`What size is a ${b.w}" × ${b.h}" magnet really?`, `Exactly ${b.w} by ${b.h} inches on the front${b.shape === 'rectangle' ? ', in portrait or landscape' : ''}, the size of a trading card. It's shown at actual size on this page so you can hold your phone up to the fridge.`],
    ['What photo resolution do I need?', `We print at ${DPI} DPI, so the ideal file is about ${ps.px_w} × ${ps.px_h} pixels. Any modern phone photo is far bigger than that. The builder crops at full print resolution so you see exactly what prints.`],
    ['Can I repeat the same photo?', 'Yes. Tap + on any photo in the builder to add copies. One photo, six different photos, or any mix.'],
    ['How fast do they ship?', `Printed and shipped within ${SHIP_DAYS} business days with tracking emailed to you. Shipping covers the USPS postage for your package, which is priced by weight, and is shown for each pack before you pay${FREE_SHIPPING_OVER_CENTS ? `, free over ${money(FREE_SHIPPING_OVER_CENTS)}` : ''}.`]
  ];
  // Same identifiers, images and pack prices as the ChatGPT product feed (api/_lib/feed.js); shipping is priced by weight at
  // checkout, so the offers carry handling/transit times and destination but no fixed shipping amount.
  const group = `MAGIS-${b.key.replace(/\W/g, '')}`, img = n => `${SITE}/assets/products/photo-magnets-${n}.png`;
  const seller = { '@type': 'Organization', '@id': `${SITE}/#store`, name: STORE.name, url: `${SITE}/` };
  const shippingDetails = { '@type': 'OfferShippingDetails', shippingDestination: { '@type': 'DefinedRegion', addressCountry: 'US' },
    deliveryTime: { '@type': 'ShippingDeliveryTime', handlingTime: { '@type': 'QuantitativeValue', minValue: Number(String(SHIP_DAYS).split('-')[0]) || 2, maxValue: Number(String(SHIP_DAYS).split('-').pop()) || 3, unitCode: 'DAY' }, transitTime: { '@type': 'QuantitativeValue', minValue: 2, maxValue: 5, unitCode: 'DAY' } } };
  const offer = (sku, name, cents, url, extra = {}) => ({ '@type': 'Offer', sku, name, price: (cents / 100).toFixed(2), priceCurrency: 'USD', availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/NewCondition', url, seller, shippingDetails, ...extra });
  const ld = {
    '@context': 'https://schema.org', '@type': 'Product', '@id': `${SITE}/${b.slug}#product`, sku: group, productGroupID: group,
    name: `Custom Photo Magnets, ${b.w}" × ${b.h}"`,
    description: desc.replace(/&amp;/g, '&'), brand: { '@type': 'Brand', name: STORE.name },
    image: [...b.tiers.map(t => img(t.qty)), ...(b.bulk ? [img('bulk')] : [])],
    category: 'Home & Garden > Decor > Refrigerator Magnets', material: 'Metal shell, glossy photo paper, clear mylar face, magnetic back', size: `${b.w} x ${b.h} in`,
    width: { '@type': 'QuantitativeValue', value: b.w, unitCode: 'INH' }, height: { '@type': 'QuantitativeValue', value: b.h, unitCode: 'INH' },
    offers: [...b.tiers.map(t => offer(`${group}-${t.qty}`, `Pack of ${t.qty}`, t.cents, `${SITE}/order?qty=${t.qty}`)),
      ...(b.bulk ? [offer(`${group}-BULK${b.bulk.min}`, `Bulk, ${b.bulk.min} to ${b.bulk.max} magnets`, b.bulk.min * b.bulk.each_cents, `${SITE}/order?bulk=1`, {
        eligibleQuantity: { '@type': 'QuantitativeValue', minValue: b.bulk.min, maxValue: b.bulk.max, unitCode: 'C62' },
        priceSpecification: { '@type': 'UnitPriceSpecification', price: (b.bulk.each_cents / 100).toFixed(2), priceCurrency: 'USD', referenceQuantity: { '@type': 'QuantitativeValue', value: 1, unitCode: 'C62' } } })] : [])]
  };
  const faqLd = { '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: faqs.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) };

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <meta name="description" content="${esc(desc)}">
  <link rel="canonical" href="${SITE}/${b.slug}">
  <link rel="icon" href="assets/favicon.svg" type="image/svg+xml">
  <meta property="og:type" content="product">
  <meta property="og:title" content="${esc(b.name)} | ${esc(STORE.shortName)}">
  <meta property="og:description" content="${esc(desc)}">
  <meta property="og:url" content="${SITE}/${b.slug}">
  <meta property="og:image" content="${SITE}/assets/products/social-card.png">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:image" content="${SITE}/assets/products/social-card.png">
  <meta property="product:price:amount" content="${(from.cents / 100).toFixed(2)}">
  <meta property="product:price:currency" content="USD">
  <script type="application/ld+json">${JSON.stringify(ld)}</script>
  <script type="application/ld+json">${JSON.stringify(faqLd)}</script>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Pacifico&family=Bebas+Neue&family=Nunito:wght@400;600;700;800&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="styles.css">
  <link rel="stylesheet" href="magis.css">
</head>
<body>
${nav.replace('<header class="nav" id="nav">', '<header class="nav nav--compact" id="nav">')}

  <section class="city-hero svc-hero">
    <div class="city-hero__overlay"></div>
    <div class="city-hero__content">
      <span class="svc-hero__cat">${b.shape === 'square' ? 'Square bundle' : 'Rectangle bundle'}</span>
      <h1 class="display display--pink">${b.w}" × ${b.h}"<br>Photo Magnets</h1>
      <p class="svc-hero__sub">${b.tiers.map(t => `${t.qty} for ${money(t.cents)}`).join(' · ')}</p>
      <p>${esc(b.blurb)} Printed at ${DPI} DPI and pressed into a glossy, rigid magnet, shipped in ${SHIP_DAYS} business days.</p>
      <div class="city-hero__btns">
        <a href="order?bundle=${b.key}" class="btn btn--pink">Build this bundle</a>
        <a href="/#how" class="btn btn--ghost-light">How it works</a>
      </div>
    </div>
  </section>

  <section class="city-body">
    <div class="container">
      <p class="breadcrumb"><a href="/">Home</a> › <a href="/#sizes">Pricing</a> › ${b.w}" × ${b.h}" ${b.shape}</p>
      <div class="city-body__grid">
        <div>
          <h2>What you get</h2>
          <p class="svc-intro">A bundle of ${b.tiers.map(t => t.qty).join(', ')} custom ${b.w}×${b.h}" ${b.shape} magnets, each printed from a photo you upload and crop yourself. ${b.shape === 'rectangle' ? 'Flip any photo between portrait and landscape in the builder.' : 'Squares are the easiest size to crop: faces, pets and moments all just work.'}</p>
          <table class="spec-table">
            <tr><td>Size</td><td>${b.w}" × ${b.h}"${b.shape === 'rectangle' ? ' (or ' + b.h + '" × ' + b.w + '" landscape)' : ''}</td></tr>
            <tr><td>Print resolution</td><td>${DPI} DPI · ${ps.px_w} × ${ps.px_h} px file with ${BLEED_IN}" bleed</td></tr>
            <tr><td>Material</td><td>Glossy photo print pressed onto a rigid shell under a clear protective cover, with a magnet back. The photo wraps around the edges.</td></tr>
            <tr><td>Pack sizes</td><td>${b.tiers.map(t => `<b>${t.qty}</b> for ${money(t.cents)} (${money(Math.round(t.cents / t.qty))} each)`).join(' · ')}${b.bulk ? ` · <b>${b.bulk.min}+</b> bulk, any amount, ${money(b.bulk.each_cents)} each` : ''}</td></tr>
            <tr><td>Shipping</td><td>USPS with tracking, priced by weight${FREE_SHIPPING_OVER_CENTS ? `, free over ${money(FREE_SHIPPING_OVER_CENTS)}` : ''} · ${SHIP_DAYS} business days</td></tr>
          </table>

          <div class="svc-section">
            <h2>Great for</h2>
            <div class="svc-cards">${USES[b.shape].map(u => `<div class="svc-card"><b>${u}</b></div>`).join('')}</div>
          </div>

          <div class="svc-section">
            <h2>How to order</h2>
            <ol class="svc-steps">
              <li><b>Pick your pack</b><p>${b.tiers.map(t => t.qty).join(', ')} magnets${b.bulk ? `, or any amount from ${b.bulk.min} in bulk` : ''}. Bigger packs cost less per magnet.</p></li>
              <li><b>Add &amp; crop photos</b><p>Drag to frame, slide to zoom, tap + to repeat a favorite. The dashed line shows the cut.</p></li>
              <li><b>Check out</b><p>PayPal or any major card. Confirmation email in seconds.</p></li>
              <li><b>Stick 'em up</b><p>Printed and shipped in ${SHIP_DAYS} business days with tracking.</p></li>
            </ol>
          </div>

          <div class="svc-section">
            <h2>FAQ</h2>
            <div class="faq__list faq__list--left">${faqs.map(([q, a], i) => `<details class="faq__item"${i === 0 ? ' open' : ''}><summary>${q}</summary><p>${a}</p></details>`).join('')}</div>
          </div>
        </div>

        <aside class="city-card" data-price-for="${b.key}">
          <h3>${b.w}" × ${b.h}" ${b.shape}</h3>
          <div class="actual" style="width:${b.w}in;height:${b.h}in;margin:0 auto .4rem"><img src="assets/ph-1.svg" alt=""></div>
          <p class="actual-note">Shown at actual size</p>
          <span class="city-card__price" data-from>from ${money(from.cents)}</span>
          <ul class="bundle__tiers" data-tiers>${b.tiers.map(t => `<li><b>${t.qty}</b><span>${money(t.cents)}</span><small>${money(Math.round(t.cents / t.qty))} ea</small></li>`).join('')}</ul>
          <a href="order?bundle=${b.key}" class="btn btn--pink">Build this bundle</a>
          <ul class="city-card__perks">
            <li>${DPI} DPI photo-quality print</li>
            <li>Ships in ${SHIP_DAYS} business days</li>
            <li>Free reprint if anything's wrong</li>
          </ul>
        </aside>
      </div>
    </div>
  </section>

${others.length ? `  <section class="city-nearby" id="sizes">
    <h2>Other sizes</h2>
    <div class="other-sizes">${others.map(o => `<a href="${o.slug}">${o.w}" × ${o.h}" ${o.shape}</a>`).join('')}</div>
  </section>
` : ''}
${footer}

  <a href="order?bundle=${b.key}" class="btn btn--pink btn--pill order-fab">🧲 Order</a>
  <script>/* ?pack=12 (from shopping feeds): highlight that pack and open the order page with it picked */(function () {
    var p = new URLSearchParams(location.search).get('pack'); if (!p) return;
    var q = p === 'bulk' ? 'bulk=1' : 'qty=' + encodeURIComponent(p);
    document.querySelectorAll('a[href^="order"]').forEach(function (a) { var h = a.getAttribute('href'); a.setAttribute('href', h + (h.indexOf('?') < 0 ? '?' : '&') + q); });
    document.querySelectorAll('[data-tiers] li').forEach(function (li) { var b = li.querySelector('b'); if (b && b.textContent.trim() === p) li.classList.add('is-picked'); });
  })();</script>
  <script src="track.js"></script>
  <script src="script.js"></script>
</body>
</html>
`;
}

// Privacy policy + terms (content in scripts/legal.js), same nav and footer as the rest of the site.
function legalPage(L) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${L.title} | ${esc(STORE.name)}</title>
  <meta name="description" content="${esc(L.desc)}">
  <link rel="canonical" href="${SITE}/${L.slug}">
  <link rel="icon" href="assets/favicon.svg" type="image/svg+xml">
  <meta property="og:type" content="website">
  <meta property="og:title" content="${L.title} | ${esc(STORE.name)}">
  <meta property="og:url" content="${SITE}/${L.slug}">
  <meta property="og:image" content="${SITE}/assets/products/social-card.png">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Pacifico&family=Bebas+Neue&family=Nunito:wght@400;600;700;800&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="styles.css">
  <link rel="stylesheet" href="magis.css">
</head>
<body>
${nav.replace('<header class="nav" id="nav">', '<header class="nav nav--compact" id="nav">')}

  <main class="legal">
    <div class="container legal__wrap">
      <p class="breadcrumb"><a href="/">Home</a> › ${L.title}</p>
      <h1 class="legal__title">${L.title}</h1>
      <p class="legal__updated">Last updated ${L.updated}</p>
      ${L.html}
    </div>
  </main>

${footer}

  <script src="track.js"></script>
  <script src="script.js"></script>
</body>
</html>
`;
}
const { pages: LEGAL } = require('./legal');
// Pages that exist only in this shop's repo (scripts/export-kit.js leaves them out of the free kit): /shop-kit.
const kitPagePath = path.join(__dirname, 'shop-kit-page.js');
const kitPage = fs.existsSync(kitPagePath) ? require(kitPagePath) : null;

const urls = ['', 'order', ...BUNDLES.map(b => b.slug), ...LEGAL.map(l => l.slug), ...(kitPage ? ['shop-kit'] : [])];
for (const b of BUNDLES) fs.writeFileSync(path.join(ROOT, `${b.slug}.html`), page(b));
for (const l of LEGAL) fs.writeFileSync(path.join(ROOT, `${l.slug}.html`), legalPage(l));
if (kitPage) fs.writeFileSync(path.join(ROOT, 'shop-kit.html'), kitPage({ nav, footer, SITE, esc, STORE, ROOT }));
fs.writeFileSync(path.join(ROOT, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map(u => `  <url><loc>${SITE}/${u}</loc><changefreq>weekly</changefreq><priority>${u === '' ? '1.0' : u === 'order' ? '0.9' : LEGAL.some(l => l.slug === u) ? '0.3' : '0.8'}</priority></url>`).join('\n')}\n</urlset>\n`);
fs.writeFileSync(path.join(ROOT, 'robots.txt'), `User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\nDisallow: /thank-you\nSitemap: ${SITE}/sitemap.xml\n`);
console.log(`Built ${LEGAL.length} legal pages · Built ${BUNDLES.length} product pages${kitPage ? ', shop-kit.html' : ''}, sitemap.xml, robots.txt`);
