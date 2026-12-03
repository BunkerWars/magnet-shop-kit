// Inbound email + delivery events from Resend (Resend → Webhooks → https://<domain>/api/resend/webhook).
//  - email.received: a customer replied to one of our emails (or wrote to hello@). Lands in admin → Messages.
//  - email.bounced / email.failed: the address doesn't take mail. The outbox row flips to failed so it's visible.
// Setup (one time): Resend → Domains → your domain → turn on Receiving, add its MX record in DNS; Resend → Webhooks →
// add the URL above with email.received, email.bounced and email.failed; put the signing secret in RESEND_WEBHOOK_SECRET.
const crypto = require('crypto');
const { one, all, run, logActivity } = require('./db');
const { queueEmail, queueDiscord, EMAIL_FROM, RESEND_KEY } = require('./notify');
const emails = require('./emails');
const storage = require('./storage');
const { siteUrl, randomToken } = require('./util');

const SECRET = process.env.RESEND_WEBHOOK_SECRET || '';
const OWNER_EMAIL = process.env.OWNER_EMAIL || '';
// Our own domain, minus any sending subdomain (hello@mail.example.com → example.com), so mail from either is ours.
const OWN_DOMAIN = ((String(EMAIL_FROM).match(/@([^>\s]+)/) || [])[1] || '').toLowerCase().split('.').slice(-2).join('.');
const isOwn = addr => !!OWN_DOMAIN && (addr.endsWith('@' + OWN_DOMAIN) || addr.endsWith('.' + OWN_DOMAIN));

// Resend signs webhooks the Svix way: HMAC-SHA256 over "id.timestamp.body" with the base64 secret after "whsec_".
// The header can carry several "v1,<sig>" entries (key rotation); any match passes. Rejects stale timestamps (replays).
function verify(headers, raw, secret = SECRET) {
  const id = headers['svix-id'], ts = headers['svix-timestamp'], sig = headers['svix-signature'];
  if (!secret || !id || !ts || !sig || typeof raw !== 'string') return false;
  if (!(Math.abs(Date.now() / 1000 - Number(ts)) <= 300)) return false;
  const want = crypto.createHmac('sha256', Buffer.from(secret.replace(/^whsec_/, ''), 'base64')).update(`${id}.${ts}.${raw}`).digest();
  return String(sig).split(' ').some(part => {
    const [v, s] = part.split(',');
    const got = v === 'v1' && s ? Buffer.from(s, 'base64') : null;
    return !!got && got.length === want.length && crypto.timingSafeEqual(got, want);
  });
}

const bareAddr = s => (String(s || '').match(/<([^>]+)>/) || [, String(s || '')])[1].trim().toLowerCase();
const displayName = s => { const m = String(s || '').match(/^\s*"?([^"<]+?)"?\s*</); return m ? m[1].trim() : null; };
const header = (h, k) => { if (!h) return null; const key = Object.keys(h).find(x => x.toLowerCase() === k); return key ? String(h[key]) : null; };

function htmlToText(html) {
  if (!html) return '';
  return String(html).replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, '').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Keep just what the customer typed: drop the quoted thread under "On … wrote:", "-----Original Message-----",
// an Outlook "From: … Sent: …" block, "> " quote lines and phone signatures.
function stripQuoted(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n'), out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i], next = lines[i + 1] || '';
    if (/^\s*On\b.*\bwrote:\s*$/i.test(l) || (/^\s*On\b.*\d/.test(l) && /^.*\bwrote:\s*$/i.test(next))) break;
    if (/^\s*-{2,}\s*Original Message\s*-{2,}/i.test(l) || /^\s*_{8,}\s*$/.test(l)) break;
    if (/^\s*From:\s+\S/i.test(l) && lines.slice(i + 1, i + 5).some(x => /^\s*(Sent|Date):\s/i.test(x))) break;
    if (/^\s*(Sent from my |Get Outlook for )/i.test(l)) break;
    if (/^\s*>/.test(l)) continue;
    out.push(l);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Copy an inbound email's attachments from Resend (signed links that expire in about an hour) into our storage, so they
// show in Messages for good. Skips signature icons (small inline images) and anything over 20 MB. Returns how many saved.
const ATTACH_NOTE = /\n*📎 \d+ attachments?: [^\n]*\(open it in Resend[^)]*\)\s*$/;
async function saveAttachments(outboxId, extId) {
  if (!RESEND_KEY || !storage.enabled()) return 0;
  const res = await fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(extId)}/attachments`, { headers: { Authorization: `Bearer ${RESEND_KEY}` } });
  if (!res.ok) throw new Error(`Resend attachments ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const list = ((await res.json()).data || []).filter(a => !(a.content_disposition === 'inline' && a.content_id && a.size < 20000)).slice(0, 10);
  const d = new Date(), dir = `messages/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  let saved = 0;
  for (const a of list) {
    if (!a.download_url || a.size > 20 * 1024 * 1024) continue;
    const r = await fetch(a.download_url);
    if (!r.ok) continue;
    const buf = Buffer.from(await r.arrayBuffer());
    const name = String(a.filename || 'attachment').replace(/[^\w.\- ]+/g, '_').slice(-80) || 'attachment';
    const { key, url } = await storage.putObject(`${dir}/${randomToken(8)}-${name.replace(/ /g, '_')}`, buf, a.content_type || 'application/octet-stream');
    await run(`INSERT INTO attachments (outbox_id, filename, content_type, size, url, key) VALUES (?, ?, ?, ?, ?, ?)`, [outboxId, name, a.content_type || null, buf.length, url, key]);
    saved++;
  }
  return saved;
}

// Emails that arrived before attachments were saved only carry a "📎 N attachments…" note. Resend keeps the email, so
// fetch the files now (the thread view calls this) and drop the note.
async function backfillAttachments(messages) {
  const todo = messages.filter(m => m.direction === 'in' && m.channel === 'email' && m.ext_id && ATTACH_NOTE.test(m.body || '') && !(m.attachments || []).length).slice(0, 3);
  for (const m of todo) {
    try {
      if (await saveAttachments(m.id, m.ext_id)) { m.body = m.body.replace(ATTACH_NOTE, '').trim() || '(attachments only)'; await run(`UPDATE outbox SET body = ? WHERE id = ?`, [m.body, m.id]); }
    } catch (e) { console.error('attachment backfill', m.id, e.message); }
  }
  if (todo.length) for (const m of todo) m.attachments = await all(`SELECT id, filename, content_type, size, url FROM attachments WHERE outbox_id = ? ORDER BY id`, [m.id]);
  return todo.length;
}

async function fetchReceived(id) {
  if (!RESEND_KEY) return null;
  const res = await fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${RESEND_KEY}` } });
  if (!res.ok) throw new Error(`Resend receiving ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

// data = the email.received event's data (metadata only; the body comes from the Receiving API).
// opts: quiet = no owner alert (bulk import); at = when it arrived (Resend's created_at) instead of now.
async function receiveEmail(data, { fetchFull = fetchReceived, quiet = false, at = null } = {}) {
  const extId = data && data.email_id;
  if (!extId) return { skipped: 'no email_id' };
  if (await one(`SELECT id FROM outbox WHERE ext_id = ?`, [extId])) return { skipped: 'duplicate' };   // Resend retries webhooks
  const full = (await fetchFull(extId)) || {};
  const fromRaw = header(full.headers, 'from') || full.from || data.from;
  const from = bareAddr(full.from || data.from || fromRaw);
  if (!from || !from.includes('@')) return { skipped: 'no sender' };
  if (isOwn(from)) return { skipped: 'own address' };                                                  // our own alerts/bounces: no loops
  const to = bareAddr([].concat(full.to || data.to || [])[0] || '');
  const subject = String(full.subject ?? data.subject ?? '').trim().slice(0, 300);
  const text = full.text || htmlToText(full.html);
  const files = [].concat(full.attachments || data.attachments || []).map(a => a.filename).filter(Boolean);
  let body = stripQuoted(text) || String(text || '').trim();
  if (!body) body = files.length ? '(attachments only)' : '(empty email)';
  const order = await one(`SELECT id, order_no, name, mock FROM orders WHERE lower(email) = ? ORDER BY id DESC LIMIT 1`, [from]);
  const msgId = full.message_id || data.message_id || header(full.headers, 'message-id');
  const when = at && !isNaN(Date.parse(at)) ? new Date(at).toISOString().slice(0, 19).replace('T', ' ') : null;   // DB format, UTC
  const { lastInsertRowid: id } = await run(`INSERT INTO outbox (created_at, channel, to_addr, from_addr, subject, body, status, sent_at, attempts, direction, kind, read, order_id, ext_id, msg_id)
    VALUES (COALESCE(?, datetime('now')), 'email', ?, ?, ?, ?, 'received', COALESCE(?, datetime('now')), 0, 'in', 'customer', 0, ?, ?, ?)`, [when, to || '', from, subject || null, body.slice(0, 8000), when, order?.id || null, extId, msgId || null]);
  // Pull the files into our storage; if that fails, leave a note so they can still be found in Resend.
  let saved = 0;
  if (files.length) { try { saved = await saveAttachments(id, extId); } catch (e) { console.error('attachments', extId, e.message); } }
  if (files.length && saved < files.length) { body += `\n\n📎 ${files.length} attachment${files.length > 1 ? 's' : ''}: ${files.join(', ')} (open it in Resend → Emails → Receiving)`; await run(`UPDATE outbox SET body = ? WHERE id = ?`, [body.slice(0, 8000), id]); }
  if (order) await logActivity(order.id, 'email', `Customer emailed: ${body.slice(0, 200)}${saved ? ` (${saved} attachment${saved > 1 ? 's' : ''})` : ''}`, 'customer');
  const auto = /^(auto-replied|auto-generated)/i.test(header(full.headers, 'auto-submitted') || '');
  if (!auto && !quiet) {
    const who = order ? `${order.name} (${order.order_no})` : (displayName(fromRaw) ? `${displayName(fromRaw)} <${from}>` : from), link = `${siteUrl()}/admin#thread=${encodeURIComponent(from)}`;
    const alert = { subject: `↩️ Email from ${who}${subject ? ': ' + subject : ''}`.slice(0, 200), text: `${body.slice(0, 1500)}\n\nReply in admin → Messages: ${link}`,
      html: emails.layout(`Email from ${emails.esc(who)}`, `${subject ? `<p><b>${emails.esc(subject)}</b></p>` : ''}<p style="white-space:pre-wrap">${emails.esc(body.slice(0, 3000))}</p><p><a href="${link}">Reply in admin → Messages</a></p>`) };
    if (OWNER_EMAIL && !isOwn(OWNER_EMAIL.toLowerCase())) await queueEmail(OWNER_EMAIL, alert, { order_id: order?.id, kind: 'alert' });   // an alert to hello@ would just loop back here
    await queueDiscord(alert, { order_id: order?.id, kind: 'alert' });
  }
  return { id, from, order_id: order?.id || null };
}

// email.bounced / email.failed → mark our sent row failed. attempts = 5 keeps the cron from re-sending to a dead address;
// the Retry link in admin still works after the address is fixed.
async function markUndelivered(type, data) {
  if (!data || !data.email_id) return { skipped: 'no email_id' };
  const why = type === 'email.bounced' ? `Bounced: ${data.bounce?.message || data.bounce?.subType || "the address doesn't accept mail"}` : `Not delivered: ${data.failed?.reason || data.reason || 'Resend could not send it'}`;
  const r = await run(`UPDATE outbox SET status = 'failed', error = ?, attempts = 5 WHERE ext_id = ? AND direction = 'out'`, [String(why).slice(0, 500), data.email_id]);
  return { updated: r.changes };
}

// Safety net for missed webhooks: walk every email Resend has received and file any we don't have yet (matched by
// Resend's email id, so running it again imports nothing twice). Quiet: no alert per imported email.
async function syncFromResend({ maxPages = 20 } = {}) {
  if (!RESEND_KEY) throw Object.assign(new Error('RESEND_API_KEY is not set'), { status: 503 });
  const seen = [];
  let after = null;
  for (let p = 0; p < maxPages; p++) {
    const res = await fetch(`https://api.resend.com/emails/receiving?limit=100${after ? '&after=' + encodeURIComponent(after) : ''}`, { headers: { Authorization: `Bearer ${RESEND_KEY}` } });
    if (!res.ok) throw new Error(`Resend list ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const page = await res.json();
    seen.push(...(page.data || []));
    if (!page.has_more || !(page.data || []).length) break;
    after = page.data[page.data.length - 1].id;
  }
  const have = new Set();
  for (let i = 0; i < seen.length; i += 200) {
    const ids = seen.slice(i, i + 200).map(e => e.id);
    for (const r of await all(`SELECT ext_id FROM outbox WHERE ext_id IN (${ids.map(() => '?').join(',')})`, ids)) have.add(r.ext_id);
  }
  const out = { checked: seen.length, already: have.size, imported: 0, ignored: 0, failed: 0, oldest: seen.map(e => e.created_at).sort()[0] || null };
  for (const e of seen.filter(e => !have.has(e.id)).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))) {
    try {
      const r = await receiveEmail({ email_id: e.id, from: e.from, to: e.to, subject: e.subject, message_id: e.message_id, attachments: e.attachments }, { quiet: true, at: e.created_at });
      if (r.id) out.imported++; else out.ignored++;   // ignored = our own address etc.
    } catch (err) { out.failed++; console.error('sync', e.id, err.message); }
  }
  return out;
}

async function handle(event) {
  const type = event && event.type, data = (event && event.data) || {};
  if (type === 'email.received') return receiveEmail(data);
  if (type === 'email.bounced' || type === 'email.failed') return markUndelivered(type, data);
  return { ignored: type || 'unknown' };
}

module.exports = { verify, handle, receiveEmail, markUndelivered, stripQuoted, htmlToText, saveAttachments, backfillAttachments, syncFromResend, enabled: () => !!SECRET };
