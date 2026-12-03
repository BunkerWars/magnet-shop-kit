# What you sign up for, and what it costs

Prices were checked on each company's own website on December 3, 2026. They change, so the links are the real
answer. "Required" means the store doesn't run without it.

| Service | What it does | Needed? | Plan | Cost |
|---|---|---|---|---|
| [Vercel](https://vercel.com/pricing) | Hosts the store and admin | Required | **Pro** | $20/month, which includes $20 of usage. The free Hobby plan is for personal, non-commercial use only, so a shop needs Pro. |
| [Vercel Blob](https://vercel.com/docs/vercel-blob/usage-and-pricing) | Stores customers' photos | Required | Part of your Vercel plan | Comes out of Pro's included usage. Storage is about $0.023 per GB a month, so 20 GB of photos is about $0.46. |
| [Turso](https://turso.tech/pricing) | The database (orders, customers, costs) | Required | Free | $0. The free plan includes 5 GB and 500 million row reads a month. The first paid plan is $4.99/month. |
| [Resend](https://resend.com/pricing) | Sends order emails, receives replies | Required | Free | $0 for 3,000 emails a month, at most 100 a day. Pro is $20/month for 50,000. Received emails count toward the quota. |
| [PayPal](https://www.paypal.com/us/business/paypal-business-fees) | Takes payments (PayPal balance or any card) | Required | Business account | Free account. Each sale costs 3.49% + $0.49 (US PayPal Checkout), so about $1.36 on a $25 order. |
| A domain (.com) | yourshop.com | Required | — | About $11–12 a year at [Vercel Domains](https://vercel.com/domains) or [Cloudflare Registrar](https://www.cloudflare.com/products/registrar/). |
| [GitHub](https://github.com/pricing) | Keeps your copy of the code; Vercel deploys from it | Required | Free | $0. Use a private repository. |
| [Pirate Ship](https://www.pirateship.com) | Discounted USPS and UPS labels | Recommended | — | $0. You only pay for postage. |
| [Claude](https://claude.com/pricing) | Claude Code installs and customizes the kit | For setup | Pro | $20/month (Max is $100). The free plan doesn't include Claude Code. You can cancel after setup and come back for changes. |
| [Twilio](https://www.twilio.com/en-us/sms/pricing/us) | Texts you new orders; customers can text back | Optional | Pay as you go | A number is $1.15/month, plus about $0.012 a text with carrier fees. US texting first needs A2P 10DLC registration: about $19.50 once (brand + campaign vetting), more for a Standard brand, then $1.50–10/month. |
| Discord | Posts every paid order in a channel | Optional | — | $0 |
| [Anthropic API](https://platform.claude.com/docs/en/about-claude/pricing) | "Read with AI" for supply receipts | Optional | Pay as you go | About 2–4¢ a receipt with Claude Opus 5.5 ($5 minimum credit purchase). |

## Typical monthly cost

- **The store itself:** about **$21/month**: Vercel Pro $20 plus about $1 for the domain. Turso, Resend, GitHub and
  Pirate Ship stay free at small-shop volume (roughly 50–300 orders a month).
- **The month you set it up:** add $20 for Claude Pro.
- **With texting and AI receipts:** add about $7–15/month for Twilio and a few dollars for receipts.
- **Per order, on top:** PayPal's fee (about 5% on small orders) and postage, which the customer's shipping charge covers.

For comparison: a hosted store platform's plan plus the apps for photo cropping, bulk pricing and shipping rules often
costs more each month than this whole setup, before payment fees.

## Things that catch people

- **Vercel Hobby** forbids commercial use, and its usage caps can lock photo storage for 30 days if you go over. Use Pro.
- **Resend's free plan** allows 100 emails a day. A busy launch day can hit that, since each order sends a few emails.
  Upgrade if you're close.
- **Twilio:** messages from unregistered US numbers get blocked or pay extra carrier fees. Register for 10DLC before
  turning on texts, or leave texting off. Email alerts and Discord work without it.
- **PayPal:** test with Sandbox keys first, then switch to Live keys and `PAYPAL_ENV=live`.
