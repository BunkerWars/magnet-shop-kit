# Setup playbook (for Claude Code)

This is the step-by-step a Claude Code session follows to turn the Magnet Shop Kit into a magnet shop's live store.
The owner starts it by pasting the prompt from README.md. Work through the phases in order. Keep a running checklist
in `SETUP-PROGRESS.md` (no secrets in it) so the owner can stop at any point and pick up in a new session.

## Ground rules

- **The owner creates every account and types every password, card number and secret key themselves.** You explain
  where to click and what to copy where. Never ask them to paste a password or secret key into the chat. Secret keys go
  straight into Vercel → Project → Settings → Environment Variables, or the owner runs `vercel env add NAME production`
  and pastes the value at its prompt. You may generate random secrets (SESSION_SECRET, CRON_SECRET) and pipe them into
  `vercel env add` without printing them.
- **Ask before anything that costs money or is hard to undo:** upgrading a plan, buying a domain, deleting data,
  switching PayPal from sandbox to live, pushing to the production branch.
- **Local runs never touch real data.** Local dev uses a practice database (`data/magis.db`) as long as
  `TURSO_DATABASE_URL` is blank in `.env`. Never put production keys in `.env`.
- **Talk plainly.** Most owners aren't developers. One question batch at a time, short steps, and say what each account
  is for and what it costs (SERVICES.md) before asking them to sign up.
- When something fails, read the error, fix the cause, and say what happened.

## Phase 1: Show the demo (about 10 minutes)

1. Check `node --version` (20 or newer) and `git --version`. If either is missing, tell the owner how to install it.
2. `npm install`, then `cp .env.example .env` (the defaults work locally).
3. `npm run build:pages`, then `npm run mock:seed` to fill the local practice database with a year of demo orders.
4. `npm run dev`. Have the owner open http://localhost:3000 (the store) and http://localhost:3000/admin
   (`admin@localhost` / `changeme`, local only). Give a two-minute tour: order builder, Orders board, an order's drawer,
   Shipments, Customers, Costs, Marketing, Print studio.
5. Ask whether this is what they want before customizing.

## Phase 2: Interview

Ask in small groups and write the answers into `SETUP-PROGRESS.md`:

1. **Business:** full name, short name, the state it's in, contact email, phone for order alerts.
2. **Website:** do they own a domain? If not, they'll buy one in Phase 4 (Vercel or Cloudflare, about $11–12 a year).
3. **Products:** sizes they sell (the kit ships 2.5×3.5 rectangles in packs of 6/12/24 plus bulk from 50) and their prices.
4. **Shipping:** how they ship (Pirate Ship is supported for USPS and UPS), the weight of one finished magnet and of an
   empty mailer (a kitchen scale is fine), turnaround time (`SHIP_DAYS`).
5. **Local delivery:** do they want free local drop-off? If yes, their town and the ZIP codes they'll drive to.
6. **Look:** brand colors, a logo or wordmark text, their story in a few sentences, and 6–12 photos of real magnets
   (have them drop originals into a `photos/` folder in the project).
7. **Extras:** texting (Twilio, needs US 10DLC registration), a Discord channel for order alerts, a review link, and
   AI receipt reading (Anthropic API). All optional.

## Phase 3: Make it theirs (locally)

1. `store.config.js`: name, short name, logo text, site, domain, email, state, email colors, `about`, local area and
   ZIPs, starter inventory.
2. `api/_lib/catalog.js`: sizes, pack tiers, prices, bulk minimum and price. Keep the size keys stable once orders exist.
3. `styles.css` `:root`: the storefront colors and fonts.
4. `index.html`: rewrite the copy in the owner's voice (keep the section structure and the `NAV:START/END` and footer
   markers, which the page builder reuses). Update the meta tags, JSON-LD and footer contact details.
   `order.html` and `thank-you.html`: the name in the title, logo and footer.
5. Photos: resize to about 1600 px on the long side, compress, **strip EXIF/GPS data**, and replace the placeholders
   in `assets/` (`ph-1.svg`…`ph-6.svg`) and the product mockups in `assets/products/`.
6. `scripts/legal.js`: read the privacy policy and terms with the owner. Change the return policy and anything that
   doesn't fit. Say clearly that it's not legal advice.
7. `npm run build:pages`, restart `npm run dev`, and walk through the store and an order on the practice database.
8. `npm run mock:reset` to clear the demo data.

## Phase 4: Accounts and keys

Go in this order. For each: what it's for, what it costs, where to sign up, exactly what to copy and where to put it.
Prices and links are in SERVICES.md.

1. **GitHub**: create a **private** repository, then `git init` / `git add -A` / `git commit` / `git push` (the owner
   signs in to GitHub themselves when git asks).
2. **Vercel**: sign up with GitHub, choose **Pro** (Hobby is for non-commercial use only), "Add New Project" → import
   the repo. No framework and no build command are needed.
3. **Domain**: buy or connect it in Vercel → Project → Settings → Domains and follow its DNS instructions.
4. **Turso** (database): create a database (dashboard or `turso db create`), then copy its URL and an auth token into
   `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`.
5. **Vercel Blob** (photos): Vercel → Storage → Create → Blob → connect it to the project. This sets
   `BLOB_READ_WRITE_TOKEN` by itself.
6. **Resend** (email): add the domain, add the DNS records it shows, wait for "Verified", create an API key →
   `RESEND_API_KEY`. Set `EMAIL_FROM` ("Shop Name <hello@theirdomain.com>"), `EMAIL_REPLY_TO` and `OWNER_EMAIL`.
   Optional: turn on Receiving and add the webhook (see `.env.example`) so customer replies appear in the admin.
7. **PayPal** (payments): a free Business account, then developer.paypal.com → Apps & Credentials. Start on
   **Sandbox** (`PAYPAL_ENV=sandbox` with the sandbox app's Client ID and Secret) for the test order, then switch to the
   Live app and `PAYPAL_ENV=live` once the test passes. Optional webhook: see `.env.example`.
8. **Admin login**: `ADMIN_EMAIL`, a strong `ADMIN_PASSWORD` the owner chooses, `SESSION_SECRET` and `CRON_SECRET`
   (random, generated for them), and `SITE_URL` (their https address).
9. Optional: Twilio (`TWILIO_*`, `OWNER_PHONE`), Discord (`DISCORD_WEBHOOK_URL`), Anthropic (`ANTHROPIC_API_KEY`),
   `REVIEW_URL`, `IPINFO_TOKEN`.

Check the list against `.env.example`, then redeploy (Vercel → Deployments → Redeploy, or push a commit).

## Phase 5: Test for real

1. Open `https://<domain>/api/health`. It should show `"db":"turso"`, `"payments":"paypal"` and `"storage":true`.
2. Sign in at `/admin` with the new password.
3. Place an order with PayPal **sandbox**. Check that the confirmation email arrives (for the customer and the owner),
   that the order shows as Paid, and that the photos open in the order drawer and the Print studio.
4. Move it through Printing → Shipped (enter a tracking number) and check the shipped email and the order page link.
5. If local delivery is on, test a local ZIP at checkout.
6. Switch PayPal to live (ask first). Place a small real order, then refund it in PayPal.
7. In admin → Costs: set the shipping weights and price steps, each supply's unit cost, and check the local ZIP list.

## Phase 6: Go live

- Pirate Ship: upload the "Orders for Pirate Ship" file once and map the columns: Order ID → Order ID (or Passthrough),
  Pounds/Ounces → the weight fields, Rubber Stamp 1 → Rubber Stamp. Pirate Ship remembers the mapping.
- Optional: submit `https://<domain>/feeds/chatgpt.jsonl.gz` as a product feed for ChatGPT shopping, and the sitemap
  to Google Search Console.
- Finish with a short summary for the owner: their links (store, admin, health), where each account lives, the monthly
  costs, and how to ask Claude for changes later ("open this folder in Claude Code and describe the change").
