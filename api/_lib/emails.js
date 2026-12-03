// Email templates. Each returns { subject, text, html }.
const { siteUrl, firstName, money, trackingUrl } = require('./util');
const { SHIP_DAYS } = require('./catalog');
const STORE = require('../../store.config');

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const NAVY = STORE.colors.ink, PINK = STORE.colors.accent, PINK_DEEP = STORE.colors.accentDeep;
const SIGN = `— ${STORE.shortName}`;

function layout(title, inner) {
  const host = siteUrl().replace(/^https?:\/\//, '');
  return `<!doctype html><html><body style="margin:0;background:#faf5ee;font-family:Nunito,'Segoe UI',Arial,sans-serif;color:#1b2b36;line-height:1.55">
  <div style="max-width:560px;margin:0 auto;padding:24px 16px">
    <div style="text-align:center;padding:8px 0 18px">
      <div style="font-family:Pacifico,'Brush Script MT',cursive;font-size:40px;color:${PINK_DEEP};line-height:1">${esc(STORE.logo.word)}</div>
      <div style="font-size:11px;letter-spacing:.22em;color:${NAVY};text-transform:uppercase;font-weight:800">${esc(STORE.logo.tag)}</div>
    </div>
    <div style="background:#fff;border:2px solid ${NAVY};border-radius:14px;padding:26px;box-shadow:6px 6px 0 ${PINK}">
      <h1 style="font-size:22px;margin:0 0 12px;color:${NAVY}">${title}</h1>
      ${inner}
    </div>
    <p style="font-size:12px;color:#567;text-align:center;margin-top:22px">${esc(STORE.name)} · <a href="${siteUrl()}" style="color:${NAVY}">${host}</a><br>Questions? Just reply to this email.</p>
  </div></body></html>`;
}
const button = (href, label) => `<p style="margin:20px 0"><a href="${href}" style="display:inline-block;background:${NAVY};color:#fff;text-decoration:none;font-weight:800;padding:12px 22px;border-radius:8px;text-transform:uppercase;letter-spacing:.04em">${label}</a></p>`;
const p = s => `<p style="margin:0 0 12px">${s}</p>`;

function summaryHtml(o) {
  const row = (k, v, bold) => `<tr><td style="padding:6px 0;color:#567">${k}</td><td style="padding:6px 0;text-align:right;${bold ? 'font-weight:800;color:' + NAVY : ''}">${v}</td></tr>`;
  return `<table style="width:100%;border-collapse:collapse;border-top:2px solid #f3ebe0;border-bottom:2px solid #f3ebe0;margin:14px 0;font-size:15px">
    ${row(`${esc(o.bundle_name)} × ${o.qty}`, money(o.subtotal_cents))}
    ${row(o.delivery === 'local' ? 'Local delivery' : 'Shipping', o.shipping_cents ? money(o.shipping_cents) : 'Free')}
    ${row('Total', money(o.total_cents), true)}
  </table>`;
}
function summaryText(o) {
  return `${o.bundle_name} × ${o.qty}: ${money(o.subtotal_cents)}\n${o.delivery === 'local' ? 'Local delivery' : 'Shipping'}: ${o.shipping_cents ? money(o.shipping_cents) : 'Free'}\nTotal: ${money(o.total_cents)}`;
}
const addressText = o => [o.name, o.address1, o.address2, `${o.city}, ${o.state} ${o.zip}`].filter(Boolean).join('\n');
const addressHtml = o => `<div style="background:#faf5ee;border-radius:8px;padding:12px 14px;font-size:14px">${addressText(o).split('\n').map(esc).join('<br>')}</div>`;
const statusLink = o => `${siteUrl()}/thank-you?o=${o.order_no}&t=${o.token}`;

// ---- customer ----
function orderConfirmation(o) {
  const first = firstName(o.name);
  const subject = `Order ${o.order_no} confirmed — your magnets are in the queue!`;
  if (o.delivery === 'local') {   // free local delivery: no tracking, we set a drop-off time
    const text = `Hi ${first},\n\nThanks for your order! We've got your ${o.qty} photos and they're headed to the printer.\n\n${summaryText(o)}\n\nDelivering to:\n${addressText(o)}\n\nWe print within ${SHIP_DAYS} business days, then we'll text or email you to set a time to drop them off. Free local delivery, no shipping.\n\nOrder page: ${statusLink(o)}\n\n${SIGN}`;
    const html = layout(`Thanks, ${esc(first)}! 🧲`, p(`We've got your <b>${o.qty} photos</b> and they're headed to the printer. Here's what you ordered:`) + summaryHtml(o) + p('<b>Delivering to</b> 🚗') + addressHtml(o) + p(`<br>We print within <b>${SHIP_DAYS} business days</b>, then we'll text or email you to set a time to drop them off. Free local delivery, no shipping.`) + button(statusLink(o), 'View my order'));
    return { subject, text, html };
  }
  const text = `Hi ${first},\n\nThanks for your order! We've got your ${o.qty} photos and they're headed to the printer.\n\n${summaryText(o)}\n\nShipping to:\n${addressText(o)}\n\nWe print and ship within ${SHIP_DAYS} business days and you'll get a tracking number by email the moment it leaves.\n\nTrack your order: ${statusLink(o)}\n\n${SIGN}`;
  const html = layout(`Thanks, ${esc(first)}! 🧲`, p(`We've got your <b>${o.qty} photos</b> and they're headed to the printer. Here's what you ordered:`) + summaryHtml(o) + p('<b>Shipping to</b>') + addressHtml(o) + p(`<br>We print and ship within <b>${SHIP_DAYS} business days</b>. You'll get a tracking number by email the moment it leaves.`) + button(statusLink(o), 'Track my order'));
  return { subject, text, html };
}

function orderReceivedUnpaid(o) {
  const first = firstName(o.name);
  const subject = `We got your order ${o.order_no} — payment link coming`;
  const text = `Hi ${first},\n\nWe received your order and your photos are saved. We'll email you a secure payment link shortly. Nothing prints until payment is complete.\n\n${summaryText(o)}\n\nOrder status: ${statusLink(o)}\n\n${SIGN}`;
  const html = layout(`Got it, ${esc(first)}!`, p('We received your order and your photos are saved. We\'ll email you a secure payment link shortly. Nothing prints until payment is complete.') + summaryHtml(o) + button(statusLink(o), 'View order status'));
  return { subject, text, html };
}

function paymentReminder(o, url) {
  const first = firstName(o.name);
  const subject = `Your ${STORE.shortName} order is waiting — finish checkout`;
  const text = `Hi ${first},\n\nYour ${o.qty} photos are cropped, uploaded and ready to print. All that's left is payment.\n\n${summaryText(o)}\n\nFinish checkout: ${url}\n\nIf you didn't mean to order, just ignore this and it'll clear itself out in a week.\n\n${SIGN}`;
  const html = layout(`Your magnets are almost yours`, p(`Your <b>${o.qty} photos</b> are cropped, uploaded and ready to print. All that's left is payment.`) + summaryHtml(o) + button(url, 'Finish checkout') + `<p style="font-size:13px;color:#567">If you didn't mean to order, ignore this and it'll clear itself out in a week.</p>`);
  return { subject, text, html };
}

function shipped(o) {
  const first = firstName(o.name);
  const link = trackingUrl(o.carrier, o.tracking_number);
  const subject = `${o.order_no} is on its way! 📦`;
  const trackTxt = o.tracking_number ? `${o.carrier ? o.carrier + ' ' : ''}tracking: ${o.tracking_number}\n${link}` : 'Tracking will show up on your order page once the carrier scans it.';
  const text = `Hi ${first},\n\nYour ${o.qty} magnets just shipped!\n\n${trackTxt}\n\nShipping to:\n${addressText(o)}\n\nOrder page: ${statusLink(o)}\n\n${SIGN}`;
  const html = layout(`Shipped! 📦`, p(`Your <b>${o.qty} magnets</b> just left us.`) + (o.tracking_number ? p(`${esc(o.carrier || '')} tracking: <b>${esc(o.tracking_number)}</b>`) + button(link, 'Track package') : p('Tracking will show up on your order page once the carrier scans it.')) + p('<b>Shipping to</b>') + addressHtml(o));
  return { subject, text, html };
}

function delivered(o) {   // local orders: "hand-delivered" wording below
  const first = firstName(o.name);
  const review = process.env.REVIEW_URL;
  const subject = `Your magnets have landed 🧲`;
  const how = o.delivery === 'local' ? 'was hand-delivered' : 'shows as delivered';
  const text = `Hi ${first},\n\nYour order ${o.order_no} ${how}. Stick them up and enjoy!\n\nIf anything's off — a bad print, a bent corner — reply to this email and we'll make it right.${review ? `\n\nIf you love them, a quick review means the world to a small shop: ${review}` : ''}\n\n${SIGN}`;
  const html = layout(`They're home!`, p(`Order <b>${o.order_no}</b> ${how}. Stick them up and enjoy!`) + p(`If anything's off — a bad print, a bent corner — reply to this email and we'll make it right.`) + (review ? button(review, 'Leave a review') : ''));
  return { subject, text, html };
}

function custom(o, subject, body) {
  return { subject, text: body, html: layout(esc(subject), body.split(/\n{2,}/).map(x => p(esc(x).replace(/\n/g, '<br>'))).join('')) };
}

// ---- owner ----
function ownerNewOrder(o) {
  const local = o.delivery === 'local';
  const subject = `${local ? '🚗' : '💰'} New order ${o.order_no} — ${o.qty}× ${o.bundle_name} (${money(o.total_cents)})${local ? ' · LOCAL DELIVERY' : ''}`;
  const text = `${o.name} <${o.email}>${o.phone ? ' ' + o.phone : ''}\n\n${summaryText(o)}\n\n${local ? 'Deliver to (free local delivery, you drive it over)' : 'Ship to'}:\n${addressText(o)}${o.gift_note ? `\n\nGift note: ${o.gift_note}` : ''}\n\nOpen in admin: ${siteUrl()}/admin`;
  const html = layout(`New order ${o.order_no}${local ? ' 🚗' : ''}`, p(`${esc(o.name)} &lt;${esc(o.email)}&gt;${o.phone ? ' · ' + esc(o.phone) : ''}`) + summaryHtml(o) + (local ? p('<b>Free local delivery:</b> you drive it over. Text or email them to set a time.') : '') + addressHtml(o) + (o.gift_note ? p(`<br><b>Gift note:</b> ${esc(o.gift_note)}`) : '') + button(`${siteUrl()}/admin`, 'Open admin'));
  return { subject, text, html };
}

function ownerOrderUnpaid(o) {
  const subject = `🕒 Order ${o.order_no} needs a payment link — ${money(o.total_cents)}`;
  const text = `PayPal isn't configured, so this order is waiting for you to collect payment.\n\n${o.name} <${o.email}>\n${summaryText(o)}\n\nMark it paid in admin once you've collected: ${siteUrl()}/admin`;
  return { subject, text, html: layout(subject, p(esc(text).replace(/\n/g, '<br>'))) };
}

function ownerInquiry(i) {
  const subject = `New inquiry from ${i.name}${i.topic ? ` — ${i.topic}` : ''}`;
  const text = `${i.name} <${i.email}>${i.phone ? ' ' + i.phone : ''}${i.company ? '\n' + i.company : ''}\n\n${i.message}\n\nReply: mailto:${i.email}`;
  return { subject, text, html: layout(esc(subject), p(`${esc(i.name)} &lt;${esc(i.email)}&gt;${i.phone ? ' · ' + esc(i.phone) : ''}${i.company ? '<br>' + esc(i.company) : ''}`) + p(esc(i.message).replace(/\n/g, '<br>')) + button(`mailto:${esc(i.email)}`, 'Reply')) };
}

module.exports = { orderConfirmation, orderReceivedUnpaid, paymentReminder, shipped, delivered, custom, ownerNewOrder, ownerOrderUnpaid, ownerInquiry, layout, esc };
