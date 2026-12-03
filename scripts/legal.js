// Privacy policy and terms of service, rendered into privacy.html and terms.html by scripts/build-pages.js.
// Written to match what the site actually does (see api/_lib: marketing.js tracking, scheduler.js cleanup, notify.js
// providers). If you change a data flow or a policy, change it here and run `npm run build:pages`.
// Not legal advice: have a lawyer look these over.
const STORE = require('../store.config');   // the shop's name, email, website and state
const escH = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const NAME = escH(STORE.name), DOMAIN = escH(STORE.domain), STATE = escH(STORE.state);
const UPDATED = STORE.legalUpdated;
const EMAIL = STORE.email;
const mail = `<a href="mailto:${EMAIL}">${EMAIL}</a>`;

const privacy = {
  slug: 'privacy',
  title: 'Privacy Policy',
  desc: `How ${STORE.name} collects, uses and protects your information and the photos you upload.`,
  updated: UPDATED,
  html: `
<p>This policy explains what information ${NAME} ("we", "us") collects when you visit ${DOMAIN} or order from us, how we use it, and the choices you have. We're a small shop in ${STATE} that prints custom photo magnets. Questions? Email ${mail}.</p>

<h2 id="collect">What we collect</h2>
<h3>When you order</h3>
<ul>
  <li><b>Contact and shipping details:</b> your name, email, shipping address, and phone number if you give one, plus any gift note.</li>
  <li><b>Your photos:</b> the photos you upload, cropped the way you set them in the order builder.</li>
  <li><b>Order details:</b> what you ordered, prices, shipping, and the order's status and tracking.</li>
  <li><b>Payment:</b> payments go through PayPal. We receive confirmation that you paid and PayPal's transaction details. We never see or store your full card or bank numbers.</li>
</ul>
<h3>When you contact us</h3>
<p>Your name, email, company (if you add one) and your message, plus the emails and texts we exchange about your order.</p>
<h3>Automatically, when you browse</h3>
<p>We use our own first-party tracking, not third-party ad pixels or analytics services. It records:</p>
<ul>
  <li><b>A visitor ID</b> stored in a cookie named <code>magis_vid</code> and in your browser's local storage, kept for up to 400 days, so we can tell a returning visitor from a new one.</li>
  <li><b>Pages you view and steps you take</b> in the order builder, the page that referred you, and campaign tags in the link you came from (like utm_source, or ad click IDs such as gclid or fbclid).</li>
  <li><b>Technical details:</b> your IP address, approximate location derived from it (city and region), internet provider, browser, operating system, device type, screen size, language and time zone.</li>
  <li><b>A coarse server-side match</b> built from your IP address and browser headers. We use it only to reconnect a returning visitor whose cookie was cleared. We don't use canvas or font fingerprinting.</li>
</ul>

<h2 id="use">How we use it</h2>
<ul>
  <li>To print, pack and ship your order, and to send order emails and texts: confirmation, payment reminders for unfinished checkouts, shipping and tracking updates, and answers to your questions.</li>
  <li>To fix problems with an order, including reprints.</li>
  <li>To understand which pages, ads and campaigns bring people to the site, so we can improve it.</li>
  <li>To prevent fraud and abuse, keep records required by law, and run our business.</li>
</ul>
<p>We don't use your photos for anything except making your order. We won't show them in our marketing unless you give us permission first.</p>

<h2 id="share">Who we share it with</h2>
<p>We don't sell your personal information, and we don't share it for cross-context behavioral advertising. We share only what's needed with the services that help us run the shop:</p>
<ul>
  <li><b>PayPal</b>, to take payments.</li>
  <li><b>Vercel</b> (hosting and photo storage) and <b>Turso</b> (our database).</li>
  <li><b>Resend</b> (email) and <b>Twilio</b> (text messages), to send you order updates and replies.</li>
  <li><b>Shipping carriers and label services</b> (such as USPS, UPS and Pirate Ship), which receive your name and address to deliver your package.</li>
  <li><b>ipinfo.io</b>, which may look up the internet provider for an IP address.</li>
  <li><b>Discord</b>, where we receive internal alerts about new orders.</li>
  <li><b>Google Fonts</b>, which serves the site's fonts and receives your IP address when your browser loads them.</li>
</ul>
<p>We may also share information if the law requires it, to protect our rights or someone's safety, or as part of selling or transferring the business.</p>

<h2 id="photos">How long we keep it</h2>
<ul>
  <li>Photos uploaded to the builder but never ordered are deleted automatically after 48 hours.</li>
  <li>Photos on orders that were cancelled without payment are deleted after 14 days.</li>
  <li>Photos on completed orders are kept with the order so we can reprint them if something goes wrong. Ask us any time and we'll delete them.</li>
  <li>Order and payment records are kept as long as we need them for our business and tax records.</li>
</ul>

<h2 id="choices">Your choices and rights</h2>
<ul>
  <li><b>Access, correct or delete:</b> email ${mail} and we'll send you a copy of your information, fix it, or delete it, unless we have to keep something by law (like tax records).</li>
  <li><b>Texts:</b> reply STOP to any text from us to stop them.</li>
  <li><b>Tracking:</b> you can clear or block cookies and local storage in your browser. The site still works, and you can still order.</li>
</ul>
<p><b>${STATE} residents</b> have the right to know what personal information we collect, use and disclose; to ask us to delete or correct it; and to opt out of its sale or sharing. We don't sell or share it, and we won't treat you differently for using these rights. To make a request, email ${mail}. We'll confirm your request by checking the email address on your order.</p>

<h2 id="children">Children</h2>
<p>The site isn't directed to children under 13, and we don't knowingly collect information from them. Parents often order magnets of their kids. Those photos are used only to make the order and are handled as described above.</p>

<h2 id="security">Security</h2>
<p>The site uses HTTPS, and access to orders and photos is limited to us. No system is perfectly secure, but we take reasonable steps to protect your information.</p>

<h2 id="changes">Changes</h2>
<p>If we change this policy, we'll update the date at the top. For big changes, we'll make it clear on the site.</p>

<h2 id="contact">Contact</h2>
<p>${NAME} · ${mail}</p>`
};

const terms = {
  slug: 'terms',
  title: 'Terms of Service',
  desc: `The terms for ordering custom photo magnets from ${STORE.name}: your photos, pricing, shipping, reprints and refunds.`,
  updated: UPDATED,
  html: `
<p>These terms cover your use of ${DOMAIN} and any order you place with ${NAME} ("we", "us"). By placing an order, you agree to them. Questions? Email ${mail}.</p>

<h2 id="orders">Orders</h2>
<p>You build your order online by choosing a pack (or a bulk quantity) and uploading your photos. Your order is confirmed once it's paid. Every magnet is made to order with your photos.</p>
<p>We may decline or cancel an order, for example if a photo breaks the rules below or we can't fulfill it. If we do, we'll refund what you paid in full.</p>

<h2 id="photos">Your photos</h2>
<ul>
  <li>You must own the photos you upload or have permission to use them, including any logos, artwork or trademarks in business orders.</li>
  <li>You keep ownership of your photos. You give us permission to use them only to print your order, and to keep a copy so we can reprint it if needed.</li>
  <li>We won't use your photos in our marketing without asking you first.</li>
  <li>We won't print content that's illegal, infringes someone else's rights, or is hateful, violent, sexually explicit, or exploits minors. If an order includes it, we'll cancel and refund it.</li>
  <li>We print each photo as you cropped it in the builder. Low-resolution photos can print soft. If one looks like a problem, we'll reach out before printing.</li>
</ul>

<h2 id="pricing">Prices and payment</h2>
<p>Prices are in US dollars and shown in the order builder before you pay, including shipping. Payment is taken through PayPal. Colors on your screen may look slightly different from the printed magnet.</p>

<h2 id="shipping">Shipping</h2>
<ul>
  <li>We ship within the United States only.</li>
  <li>Shipping is priced by the weight of your package and shown before you pay.</li>
  <li>We print and ship within 2–3 business days after payment, by USPS with tracking. Delivery times after that are the carrier's estimates, not guarantees.</li>
  <li>Please double-check your address. If a package is returned because the address was wrong, we'll work with you to resend it, and you may need to pay the new postage.</li>
  <li>If a package is lost in transit, email us and we'll work with you and the carrier to make it right.</li>
</ul>

<h2 id="changes">Changes and cancellations</h2>
<p>Need to change a photo or your address, or cancel? Email us as soon as you can. Before printing starts, we can usually make the change or cancel with a full refund. Once printing starts, the order can't be cancelled. Orders left unpaid for 7 days are cancelled automatically.</p>

<h2 id="returns">Returns and reprints</h2>
<p>Because every order is made with your photos, we can't accept returns or exchanges for a change of mind.</p>
<p>If anything arrives damaged, misprinted, or isn't what you ordered, we'll reprint it free. Just reply to your order confirmation email with a photo of the problem. If we can't fix it with a reprint, we'll refund you.</p>

<h2 id="refunds">Refunds</h2>
<p>Refunds go back to your original payment method through PayPal.</p>

<h2 id="liability">Limits of liability</h2>
<p>We stand behind our magnets with free reprints and refunds as described above. Beyond that, and as far as the law allows, we're not liable for indirect or consequential losses, and our total liability for any order is limited to what you paid for it. Nothing in these terms limits rights you have under consumer protection laws that can't be waived.</p>

<h2 id="law">Governing law</h2>
<p>These terms are governed by the laws of the State of ${STATE}.</p>

<h2 id="updates">Changes to these terms</h2>
<p>We may update these terms. The date at the top shows the latest version, and the terms in effect when you placed your order apply to that order.</p>

<h2 id="contact">Contact</h2>
<p>${NAME} · ${mail}</p>`
};

module.exports = { pages: [privacy, terms] };
