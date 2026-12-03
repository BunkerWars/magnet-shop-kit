const crypto = require('crypto');

// Public site URL: emails, PayPal return URLs, local upload URLs.
function siteUrl() {
  if (process.env.SITE_URL) return process.env.SITE_URL.replace(/\/$/, '');
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return 'http://localhost:3000';
}

const randomToken = (bytes = 12) => crypto.randomBytes(bytes).toString('hex');
const firstName = name => String(name || '').trim().split(/\s+/)[0] || 'there';
const money = cents => `$${(Number(cents || 0) / 100).toFixed(2)}`;
const orderNo = id => `MG-${1000 + Number(id)}`;

// Very light email check — good enough to stop typos, not a validator.
const looksLikeEmail = s => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(s || '').trim());

// Best-effort tracking link
// The carrier to store with a tracking number. 1Z… numbers are only ever UPS, so they win over a different big carrier
// (USPS is just what the form starts on). Resellers like Stallion, and anything typed in, are kept.
function carrierFor(carrier, num) {
  const n = String(num || '').replace(/[\s-]/g, ''), c = String(carrier || '').trim();
  if (/^1Z[0-9A-Z]{16}$/i.test(n) && (!c || /^(usps|fedex|dhl)$/i.test(c))) return 'UPS';
  return c || null;
}
function trackingUrl(carrier, num) {
  if (!num) return null;
  const n = String(num).replace(/\s/g, '');
  const c = String(carrierFor(carrier, n) || '').toLowerCase();
  if (c.includes('stallion')) return `https://stallion.ca/track/?tracking=${encodeURIComponent(n)}`;
  if (c.includes('usps') || (!c && /^(94|93|92|91|90|82)\d{18,20}$/.test(n))) return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${n}`;
  if (c.includes('ups') || (!c && /^1Z[0-9A-Z]{16}$/i.test(n))) return `https://www.ups.com/track?tracknum=${n}`;
  if (c.includes('fedex') || (!c && /^\d{12,15}$/.test(n))) return `https://www.fedex.com/fedextrack/?trknbr=${n}`;
  if (c.includes('dhl')) return `https://www.dhl.com/us-en/home/tracking.html?tracking-id=${n}`;
  return `https://www.google.com/search?q=${encodeURIComponent(n)}`;
}

module.exports = { siteUrl, randomToken, firstName, money, orderNo, looksLikeEmail, carrierFor, trackingUrl };
