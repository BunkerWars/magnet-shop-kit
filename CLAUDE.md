# Magnet Shop Kit: notes for Claude Code

A storefront and back office for a custom photo-magnet shop. Static pages plus one Express serverless function on
Vercel, a Turso (libSQL) database, Vercel Blob for photos, Resend for email, PayPal Checkout for payments.

**First-time setup of a new shop: follow SETUP.md.**

## Where things live

| What | Where |
|---|---|
| Shop name, contact, email colors, local delivery area, starter inventory | `store.config.js` (public, never secrets) |
| Sizes, pack tiers, prices, bulk | `api/_lib/catalog.js` |
| Storefront pages | `index.html`, `order.html` + `order.js` (the builder), `thank-you.html` |
| Storefront look | `styles.css` (`:root` colors), `magis.css` (shop additions) |
| Generated pages | `scripts/build-pages.js` → product page, `privacy.html`, `terms.html`, `sitemap.xml`, `robots.txt` (legal text in `scripts/legal.js`). Rerun after changing the catalog, config or legal text. |
| All API routes | `api/_lib/app.js` (Vercel rewrites `/api/*`, `/admin*`, `/feeds/*` to `api/index.js`) |
| Order lifecycle and its emails | `api/_lib/orders.js`, `api/_lib/emails.js` |
| Shipments, Pirate Ship, shared boxes | `api/_lib/shipments.js` |
| Costs, inventory, shipping prices, local delivery | `api/_lib/costs.js` (settings are editable in admin → Costs) |
| Admin, login, print studio | `api/_lib/ui/*.html`, served by `renderUi()` in app.js, which fills `{{STORE_NAME}}`, `{{STORE_SHORT}}`, `{{STORE_LOGO}}`, `{{STORE_DOMAIN}}` and `{{STORE_LOCAL_NOTE}}` |
| Database schema and migrations | `api/_lib/db.js` (tables are created on the first request; add columns with `ALTER TABLE … ADD COLUMN` in migrate()) |
| Background jobs | `api/_lib/scheduler.js`, run by the Vercel cron every 15 minutes (`vercel.json`) |
| Demo data | `api/_lib/mock.js` (`npm run mock:seed` / `mock:reset`). All rows are flagged `mock = 1` and never contact anyone. |

## Rules

- **Secrets only in environment variables** (Vercel → Settings → Environment Variables, or a local `.env`, which is
  gitignored). Never commit them, print them, or ask the owner to paste them into the chat.
- **Test on a throwaway local database with every sender switched off.** Start the server like this:
  `PORT=3000 DEV_LOGIN=1 MOCK_TICKER=0 TURSO_DATABASE_URL=file:<absolute path>/test.db TURSO_AUTH_TOKEN= BLOB_READ_WRITE_TOKEN= RESEND_API_KEY= PAYPAL_CLIENT_ID= PAYPAL_CLIENT_SECRET= TWILIO_AUTH_TOKEN= DISCORD_WEBHOOK_URL= OWNER_EMAIL=owner@example.com node dev.js`.
  `DEV_LOGIN=1` enables `/__devlogin` for headless browser tests. With no email key, emails are only printed to the
  console but still marked `sent` in the outbox; only an `ext_id` shows that Resend accepted one.
- **Deploying = pushing to the branch Vercel builds** (usually `main`). Ask the owner before pushing.
- Customer-facing text: plain, warm, short. Every email has a text and an HTML version; keep them in step.
- Money is integer cents everywhere. Weights are ounces.
- Keep the output of existing features identical unless the change is meant to alter it. A quick way to check: run a
  feature before and after your change and compare.
