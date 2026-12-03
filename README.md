# Magnet Shop Kit

**A free, open-source online store and back office for custom photo-magnet shops.**
You own the code and the customer list. There's no platform fee and no apps to rent. The store runs for about $21 a
month plus payment fees, and Claude Code sets it up for you.

It's the store that runs [Magi's Photo Magnets](https://www.magismagnets.com/shop-kit), a real photo-magnet shop, and
it was built around how magnets are actually made, sold and shipped. These are the things general store platforms make you buy apps for, or can't do at all.

![The storefront](screenshots/store-home.png)

## What's in it

**Storefront and checkout**
- An order builder made for magnets: pick a pack, drop in photos, then crop each one (drag, zoom, portrait or
  landscape, repeat copies). Every photo is rendered in the customer's browser at 300 DPI with bleed, so print files are
  ready when the order comes in.
- Packs of 6/12/24 plus **bulk orders** (50 to 1,000 at a per-magnet price).
- **Shipping priced by weight**, explained to the customer before they pay.
- **Free local delivery** for the ZIP codes you choose.
- PayPal checkout (PayPal balance or any card), order status page, and the emails at each step.
- Product pages, structured data, a sitemap, and a **ChatGPT shopping product feed**, all generated for you.

**Back office (/admin)**

![The admin overview](screenshots/admin-overview.png)

- An **Orders board** (Paid → Printing → Shipped → Delivered) with an order drawer showing the photos, messages,
  activity and what the order cost you.
- **Print studio**: lays magnets out on sheets for your press or trimmer, with cut lines and a calibration sheet.
  Presets for the Titan 2.5×3.5 punch.
- **Shipping**:
  - Upload a label PDF and the carrier, service and tracking number are read for you, with the check digit
    verified. A store receipt also gives the weight and cost.
  - One click makes a Pirate Ship spreadsheet, and Pirate Ship's export imports back to mark orders shipped.
  - Several orders can share one box, and one order can go out in several boxes.
- **Customers**: lifetime value, every order, and the full email and text conversation, all in one place.
- **Costs and margins**: inventory, bill of materials per size, real PayPal fees, label costs, and profit per order.
  Supply receipts can be read with AI.
- **Marketing**: first-party visitor tracking (no third-party pixels), the conversion funnel, channels and campaigns,
  ad spend, ROAS, and abandoned checkouts with automatic payment reminders.
- **Messages**: reply to customers by email or text from the admin.

| | |
|---|---|
| ![Orders board](screenshots/admin-orders.png) | ![Order drawer](screenshots/admin-order.png) |
| ![Reading a shipping label](screenshots/admin-ship.png) | ![Shipments](screenshots/admin-shipments.png) |
| ![Customers](screenshots/admin-customers.png) | ![Costs and margins](screenshots/admin-costs.png) |
| ![Marketing](screenshots/admin-marketing.png) | ![Print studio](screenshots/admin-studio.png) |
| ![Order builder](screenshots/store-builder.png) | ![Checkout with local delivery](screenshots/store-checkout.png) |

## What it costs

About **$21/month**: Vercel Pro $20 plus a domain. The database, email, code hosting and Pirate Ship stay free at
small-shop volume. Payment fees come on top (PayPal: 3.49% + $0.49 a sale), and Claude Pro ($20) is needed for the
month you set up. Texting and AI receipts are optional extras. The full list with links is in **[SERVICES.md](SERVICES.md)**.

## Install it with Claude

You need a computer (Windows, Mac or Linux), a [Claude](https://claude.com/pricing) Pro or Max plan for Claude Code,
and an afternoon. Most of the time goes into creating accounts and waiting for your email domain to verify.

1. Install [Claude Code](https://claude.com/claude-code), [Node.js](https://nodejs.org) 20 or newer, and
   [Git](https://git-scm.com).
2. Download the kit from https://www.magismagnets.com/shop-kit (or this repository's green **Code** button →
   **Download ZIP**) and unzip it.
3. Open the folder in Claude Code and paste this:

```
Set up this Magnet Shop Kit as the online store for my magnet business. Read SETUP.md and follow it step by step:
show me the demo first, interview me about my shop, customize the store, walk me through creating the accounts it
needs (I'll create them and type any passwords or secret keys myself), deploy it, and test a real order with me.
Keep a checklist in SETUP-PROGRESS.md so we can stop and pick up later. Ask me before anything that costs money or
can't be undone.
```

Claude shows you the demo store, asks about your shop (name, prices, shipping, photos, colors), rewrites the store for
you, explains each account before you sign up, and tests an order with you at the end.

Prefer doing it yourself? [SETUP.md](SETUP.md) is the same playbook, step by step.

## Try it locally in five minutes

```bash
npm install
cp .env.example .env
npm run build:pages
npm run mock:seed     # a year of demo orders in a local practice database
npm run dev           # store: http://localhost:3000   admin: /admin (admin@localhost / changeme)
```

## Making it yours

| Change | Where |
|---|---|
| Shop name, contact email, local delivery area, starting supplies | `store.config.js` |
| Sizes, packs, prices, bulk | `api/_lib/catalog.js` |
| Colors and fonts | `styles.css` (`:root`) |
| Home page copy and photos | `index.html`, `assets/` |
| Privacy policy and terms | `scripts/legal.js` (not legal advice; have someone look it over) |
| Shipping weights and prices, supply costs, local ZIP codes | admin → Costs |

After changing the config, the catalog or the legal text, run `npm run build:pages`. Or just ask Claude: open the
folder in Claude Code and describe the change.

## How it's built

Static HTML/CSS/JS storefront and one Node/Express function on Vercel, with Turso (libSQL), Vercel Blob, Resend and
PayPal. No framework and no build step besides `npm run build:pages`. [CLAUDE.md](CLAUDE.md) maps the code.

## Limits today

- US addresses and USD only. English only.
- PayPal is the payment processor (Stripe isn't built in).
- One admin login.
- Shipping labels are bought in Pirate Ship (or anywhere else) and imported or uploaded. Labels aren't bought inside
  the admin.

## License

MIT: free to use, change and share, including for your own business. See [LICENSE](LICENSE).
