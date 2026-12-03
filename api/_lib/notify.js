// Outbound SMS / email / Discord. Serverless-friendly: send immediately; on failure the
// message sits in `outbox` and /api/cron retries it. No provider creds → console log.
const { run, all } = require('./db');

const TW_SID = process.env.TWILIO_ACCOUNT_SID;
const TW_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TW_FROM = process.env.TWILIO_FROM;
const RESEND_KEY = process.env.RESEND_API_KEY;
const STORE = require('../../store.config');
const EMAIL_FROM = process.env.EMAIL_FROM || `${STORE.name} <${STORE.email}>`;
const EMAIL_REPLY_TO = process.env.EMAIL_REPLY_TO || null;   // e.g. your inbox address when sending from a verified subdomain
const DISCORD_WEBHOOK = process.env.DISCORD_WEBHOOK_URL;

function normalizePhone(p) {
  const digits = String(p || '').replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return p;
}

async function sendSms(to, body) {
  if (!TW_SID || !TW_TOKEN || !TW_FROM) { console.log(`[SMS → ${to}] ${body}`); return; }
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TW_SID}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${TW_SID}:${TW_TOKEN}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({ To: to, From: TW_FROM, Body: body })
  });
  if (!res.ok) throw new Error(`Twilio ${res.status}: ${await res.text()}`);
}

// Returns Resend's email id, so a later bounce webhook can find the row. headers: e.g. In-Reply-To for threaded replies.
// attachments: [{ filename, url }]; Resend fetches each file from its URL (`path`).
async function sendEmail(to, subject, text, html, headers, attachments) {
  if (!RESEND_KEY) { console.log(`[EMAIL → ${to}] ${subject}\n${text}${attachments?.length ? `\n[${attachments.length} attachment(s)]` : ''}`); return null; }
  const payload = { from: EMAIL_FROM, to: [to], subject, text };
  if (html) payload.html = html;
  if (EMAIL_REPLY_TO) payload.reply_to = EMAIL_REPLY_TO;
  if (headers && Object.keys(headers).length) payload.headers = headers;
  if (attachments && attachments.length) payload.attachments = attachments.map(a => ({ filename: a.filename, path: a.url }));
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
  return (await res.json().catch(() => ({}))).id || null;
}

// Owner alert into a Discord channel. subject → embed title, text → embed body.
async function sendDiscord(subject, text) {
  if (!DISCORD_WEBHOOK) throw new Error('DISCORD_WEBHOOK_URL not set');
  const res = await fetch(DISCORD_WEBHOOK, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ embeds: [{ title: String(subject || '').slice(0, 256), description: String(text || '').slice(0, 4000), color: 0xee86b4 }] })
  });
  if (!res.ok) throw new Error(`Discord ${res.status}: ${await res.text()}`);
}

const send = (r) => r.channel === 'sms' ? sendSms(r.to_addr, r.body) : r.channel === 'discord' ? sendDiscord(r.subject, r.body) : sendEmail(r.to_addr, r.subject, r.body, r.html, r.headers, r.attachments);

// Insert into outbox, attempt send now, mark result.
// opts: { order_id, kind: 'auto' | 'manual' | 'alert', mock, headers (email only), attachment_ids (email only: rows in `attachments`) }
// mock: the customer is mock data (api/_lib/mock.js) — record the message as sent, never hit a provider.
async function deliver(channel, to_addr, subject, body, html, opts = {}) {
  if (!to_addr) return null;
  const kind = opts.kind || 'auto';
  const from_addr = channel === 'sms' ? (TW_FROM || null) : channel === 'email' ? EMAIL_FROM : null;
  const { lastInsertRowid: id } = await run(`INSERT INTO outbox (channel, to_addr, from_addr, subject, body, html, attempts, direction, kind, read, order_id, mock) VALUES (?, ?, ?, ?, ?, ?, 1, 'out', ?, 1, ?, ?)`,
    [channel, to_addr, from_addr, subject, body, html || null, kind, opts.order_id || null, opts.mock ? 1 : 0]);
  const ids = channel === 'email' ? (opts.attachment_ids || []).map(Number).filter(Boolean) : [];
  if (ids.length) await run(`UPDATE attachments SET outbox_id = ? WHERE outbox_id IS NULL AND id IN (${ids.map(() => '?').join(',')})`, [id, ...ids]);
  const attachments = ids.length ? await all(`SELECT filename, url FROM attachments WHERE outbox_id = ? ORDER BY id`, [id]) : [];
  if (opts.mock) { await run(`UPDATE outbox SET status = 'sent', sent_at = datetime('now') WHERE id = ?`, [id]); return id; }
  try {
    const ext = await send({ channel, to_addr, subject, body, html, headers: opts.headers, attachments });
    await run(`UPDATE outbox SET status = 'sent', sent_at = datetime('now'), ext_id = ? WHERE id = ?`, [ext || null, id]);
  } catch (e) {
    await run(`UPDATE outbox SET status = 'failed', error = ? WHERE id = ?`, [String(e.message).slice(0, 500), id]);
    console.error('send failed', id, e.message);
  }
  return id;
}

const queueSms = (to, body, opts) => deliver('sms', normalizePhone(to), null, body, null, opts);
// msg = { subject, text, html }
const queueEmail = (to, msg, opts) => deliver('email', to, msg.subject, msg.text, msg.html, opts);
// No-op when DISCORD_WEBHOOK_URL is unset (deliver skips an empty to_addr).
const queueDiscord = (msg, opts) => deliver('discord', DISCORD_WEBHOOK ? 'discord' : null, msg.subject, msg.text, null, opts);

// Provider status — the admin shows "logged only" when nothing is configured.
const providers = () => ({ email: !!RESEND_KEY, sms: !!(TW_SID && TW_TOKEN && TW_FROM), discord: !!DISCORD_WEBHOOK, sms_from: TW_FROM || null, email_from: EMAIL_FROM });

// Retry failed/pending (called by cron). Gives up after 5 attempts.
async function flushOutbox() {
  const rows = await all(`SELECT * FROM outbox WHERE status IN ('pending','failed') AND attempts < 5 ORDER BY id LIMIT 50`);
  let sent = 0;
  for (const r of rows) {
    try {
      if (r.channel === 'email') r.attachments = await all(`SELECT filename, url FROM attachments WHERE outbox_id = ? ORDER BY id`, [r.id]);
      const ext = await send(r);
      await run(`UPDATE outbox SET status = 'sent', sent_at = datetime('now'), attempts = attempts + 1, error = NULL, ext_id = ? WHERE id = ?`, [ext || null, r.id]);
      sent++;
    } catch (e) {
      await run(`UPDATE outbox SET status = 'failed', attempts = attempts + 1, error = ? WHERE id = ?`, [String(e.message).slice(0, 500), r.id]);
    }
  }
  return sent;
}

module.exports = { queueSms, queueEmail, queueDiscord, flushOutbox, normalizePhone, providers, TW_FROM, EMAIL_FROM, RESEND_KEY };
