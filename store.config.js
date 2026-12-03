// Who this shop is: the name, contact details, colors and local area that show up in emails, the admin, the legal
// pages, the product feed, PayPal checkout and the print studio. Change these for your store.
// Everything here is public (it ends up on the site), so never put a password or API key in this file; those go in
// environment variables (see .env.example). The storefront pages themselves (index.html, order.html, thank-you.html)
// and their colors (styles.css :root) are edited directly. After changing this file, run `npm run build:pages`.
module.exports = {
  name: 'Your Magnet Shop',              // full business name: email footer, PayPal, product feed, legal pages
  shortName: 'Your Shop',                // short name: "— Your Shop" signs emails; "your Your Shop order"; texts to you
  logo: { word: 'Your Shop', tag: 'Photo Magnets' },   // the wordmark on emails, the admin and the print studio
  site: 'https://www.example.com',       // your website's address, as people should land on it
  domain: 'example.com',                 // the same, short, for display (legal pages, print-sheet edges)
  email: 'hello@example.com',            // where customers reach you (legal pages, and the sender if EMAIL_FROM isn't set)
  state: 'California',                   // where the business is: governing law and state privacy rights in the legal pages
  legalUpdated: 'December 3, 2026',      // "last updated" date on the privacy policy and terms
  colors: { ink: '#0f3b52', accent: '#f5a3c7', accentDeep: '#ee86b4' },   // email colors (the site's are in styles.css)
  // One line about what you make, for the AI that reads your supply receipts (Costs → Receipts → Read with AI).
  about: 'a small shop that prints custom photo magnets',

  // Free local delivery: you drive orders over. Customers whose ZIP is on the list see it at checkout. Leave zips empty
  // to turn it off. The list here is only the starting point; edit it any time in the admin (Costs → Local delivery).
  local: {
    area: 'our shop',                    // "within about 25 miles of our shop" (a town name reads better: "Austin")
    areaShort: 'nearby',                 // the short form on the order summary
    miles: 25,
    note: 'the ZIP codes set in store.config.js',
    zips: ''                             // e.g. '78701,78702,78703'
  },

  // Starter inventory: the supplies each magnet is made from, added once per database so cost of goods works from the
  // first order. Set what each one costs you in the admin (Costs). `create: false` = only link it if it already exists.
  // bom = bill of materials per size key in api/_lib/catalog.js (per magnet, or per order for packaging).
  // To apply a changed list to a database that already has one, give it a new key.
  inventory: {
    key: 'starter-v1',
    items: [
      { sku: 'MAGNET-SET', name: 'Magnet supplies, one per magnet (shell + clear face + magnet back)', unit: 'set', unit_cost: 0, qty_on_hand: 0, reorder_at: 100, notes: 'Set the unit cost to what one set costs you, and receive each box you buy.' },
      { sku: 'PHOTO-PAPER', name: 'Glossy photo paper, letter', unit: 'sheet', unit_cost: 0, qty_on_hand: 0, reorder_at: 25, notes: '5 magnets (2.5×3.5) fit on a letter sheet.' },
      { sku: 'INK', name: 'Ink allowance per magnet', unit: 'each', unit_cost: 0.04, qty_on_hand: 5000, reorder_at: 0 },
      { sku: 'MAILER', name: 'Bubble mailer', unit: 'each', unit_cost: 0, qty_on_hand: 0, reorder_at: 25 },
      { sku: 'INSERT', name: 'Thank-you card', unit: 'each', unit_cost: 0, qty_on_hand: 0, reorder_at: 50 }
    ],
    bom: {
      '2.5x3.5': [
        { sku: 'MAGNET-SET', qty_per_magnet: 1 }, { sku: 'PHOTO-PAPER', qty_per_magnet: 0.2 }, { sku: 'INK', qty_per_magnet: 1 },
        { sku: 'MAILER', qty_per_order: 1 }, { sku: 'INSERT', qty_per_order: 1 }
      ]
    }
  }
};
