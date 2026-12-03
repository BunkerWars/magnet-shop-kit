// Dev seed. Run: npm run seed  (local DB only — wipes nothing, just adds sample orders)
require('dotenv').config();
const { run, all, logActivity } = require('./db');
const { quote, printSize } = require('./catalog');
const { siteUrl, randomToken, orderNo } = require('./util');

(async () => {
  const base = siteUrl();
  const samples = [
    { name: 'Maria Rodriguez', email: 'maria@example.com', phone: '+15595550101', address1: '4521 N Blackstone Ave', city: 'Fresno', state: 'CA', zip: '93726', bundle: '2.5x3.5', qty: 12, status: 'awaiting_payment', paid: false, gift_note: null },
    { name: 'Jacob Green', email: 'jacob@example.com', phone: '+15595550102', address1: '1209 Shaw Ave', address2: 'Apt 4', city: 'Clovis', state: 'CA', zip: '93612', bundle: '2.5x3.5', qty: 24, status: 'paid', paid: true, gift_note: 'Happy birthday Grandma! Love, J' },
    { name: 'Danielle Tran', email: 'danielle@example.com', phone: null, address1: '77 Ocean Dr', city: 'San Diego', state: 'CA', zip: '92101', bundle: '2.5x3.5', qty: 6, status: 'printing', paid: true, gift_note: null },
    { name: 'Luis Hernandez', email: 'luis@example.com', phone: '+15595550104', address1: '880 Ranchos Rd', city: 'Madera', state: 'CA', zip: '93637', bundle: '2.5x3.5', qty: 12, status: 'shipped', paid: true, carrier: 'USPS', tracking: '9400111899223197428490', gift_note: null },
  ];
  let n = 0;
  for (const s of samples) {
    const q = quote(s.bundle, s.qty);
    const r = await run(`INSERT INTO orders (order_no, token, status, payment_status, name, email, phone, address1, address2, city, state, zip, bundle_key, bundle_name, qty, subtotal_cents, shipping_cents, total_cents, paid_at, carrier, tracking_number, shipped_at, gift_note, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'seed')`,
      ['tmp', randomToken(), s.status, s.paid ? 'paid' : 'unpaid', s.name, s.email, s.phone, s.address1, s.address2 || null, s.city, s.state, s.zip, q.bundle.key, q.bundle.name, s.qty, q.subtotal_cents, q.shipping_cents, q.total_cents,
       s.paid ? new Date(Date.now() - 86400000 * 2).toISOString().slice(0, 19).replace('T', ' ') : null, s.carrier || null, s.tracking || null, s.status === 'shipped' ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null, s.gift_note]);
    const id = r.lastInsertRowid;
    await run(`UPDATE orders SET order_no = ? WHERE id = ?`, [orderNo(id), id]);
    for (let i = 0; i < s.qty; i++) {
      const orient = q.bundle.shape === 'rectangle' && i % 3 === 0 ? 'landscape' : 'portrait';
      const ps = printSize(q.bundle, orient);
      await run(`INSERT INTO order_photos (order_id, position, url, key, px_w, px_h, orientation) VALUES (?, ?, ?, ?, ?, ?, ?)`, [id, i, `${base}/assets/ph-${(i % 6) + 1}.svg`, null, ps.px_w, ps.px_h, orient]);
    }
    await logActivity(id, 'system', 'Seeded');
    if (s.paid) await logActivity(id, 'payment', `Paid $${(q.total_cents / 100).toFixed(2)} via seed`);
    n++;
  }
  await run(`INSERT INTO inquiries (name, email, company, topic, message) VALUES (?, ?, ?, ?, ?)`, ['Sam Realty', 'sam@example.com', 'Sam Realty Group', 'Bulk / business', 'Could we get 200 magnets with our logo for closing gifts?']);

  // ---- inventory + bill of materials (edit to match what you actually buy) ----
  const costs = require('./costs');
  if (!(await costs.items()).length) {
    await costs.saveItem({ sku: 'MAILER-6x9', name: 'Rigid mailer 6×9', unit: 'each', unit_cost: 0.62, qty_on_hand: 80, reorder_at: 25 });
    await costs.saveItem({ sku: 'INSERT', name: 'Insert / thank-you card', unit: 'each', unit_cost: 0.12, qty_on_hand: 200, reorder_at: 50 });
    await costs.saveItem({ sku: 'INK', name: 'Ink & consumables (per magnet allowance)', unit: 'each', unit_cost: 0.04, qty_on_hand: 5000, reorder_at: 0 });
    await costs.ensureInventorySetup();   // store.config.js inventory: Titan supply sets + glossy paper, and the 2.5×3.5 bill of materials
    console.log('Seeded inventory + BOM for 2.5×3.5.');
  }
  // ---- sample ad spend + traffic so the Marketing tab has something to show ----
  const marketing = require('./marketing');
  const day = i => new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
  for (let i = 0; i < 10; i++) {
    await marketing.spendAdd({ date: day(i), platform: 'meta', campaign: 'grandparents-gift', spend: 12 + (i % 3) * 4, clicks: 30 + i * 3, impressions: 2100 + i * 90 });
    if (i % 2 === 0) await marketing.spendAdd({ date: day(i), platform: 'google', campaign: 'photo-magnets-search', spend: 9.5, clicks: 14, impressions: 400 });
  }
  const sources = [['facebook', 'paid_social', 'grandparents-gift'], ['google', 'cpc', 'photo-magnets-search'], ['google', 'organic', null], ['instagram', 'social', null], ['(direct)', '(none)', null], ['tiktok', 'social', null]];
  for (let i = 0; i < 60; i++) {
    const [source, medium, campaign] = sources[i % sources.length];
    const vid = 'seed' + i, sid = 'sess' + i;
    const at = { source: source === '(direct)' ? null : source, medium: medium === '(none)' ? null : medium, campaign, landing: i % 4 ? '/' : '/2-5x3-5-photo-magnets' };
    const dev = i % 3 ? 'mobile' : 'desktop';
    const meta = { ua: dev === 'mobile' ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1' : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0 Safari/537.36', ip: `73.${i % 7}.${(i * 13) % 255}.${(i * 29) % 255}`, city: ['Fresno', 'Clovis', 'Los Angeles', 'Sacramento'][i % 4], region: 'CA', country: 'US' };
    await marketing.recordEvent({ vid, sid, name: 'page_view', page: at.landing, ft: at, lt: at, device: dev, props: { title: 'Home' } }, meta);
    await marketing.recordEvent({ vid, sid, name: 'page_leave', page: at.landing, ft: at, lt: at, device: dev, props: { seconds: 20 + i * 3, scroll: 40 + i % 60 } }, meta);
    if (i % 2 === 0) { await marketing.recordEvent({ vid, sid, name: 'page_view', page: '/order', ft: at, lt: at, device: dev }, meta); await marketing.recordEvent({ vid, sid, name: 'builder_view', page: '/order', ft: at, lt: at, device: dev }, meta); }
    if (i % 3 === 0) await marketing.recordEvent({ vid, sid, name: 'size_selected', page: '/order', ft: at, lt: at, device: dev, props: { bundle: '2.5x3.5' } }, meta);
    if (i % 5 === 0) await marketing.recordEvent({ vid, sid, name: 'photos_added', page: '/order', ft: at, lt: at, device: dev, props: { count: 6 } }, meta);
    if (i % 10 === 0) await marketing.recordEvent({ vid, sid, name: 'checkout_started', page: '/order', ft: at, lt: at, device: dev, props: { bundle: '2.5x3.5', qty: 12 } }, meta);
  }
  // spread the seeded events over the last 10 days
  await run(`UPDATE events SET created_at = datetime('now', '-' || (abs(random()) % 10) || ' days') WHERE vid LIKE 'seed%'`);
  await run(`UPDATE orders SET utm_source = 'facebook', utm_medium = 'paid_social', utm_campaign = 'grandparents-gift', first_source = 'facebook', first_medium = 'paid_social', first_campaign = 'grandparents-gift', device = 'mobile', vid = 'seed10' WHERE source = 'seed' AND id % 2 = 0`);
  await run(`UPDATE orders SET utm_source = 'google', utm_medium = 'cpc', utm_campaign = 'photo-magnets-search', first_source = 'google', first_medium = 'organic', device = 'desktop', vid = 'seed1' WHERE source = 'seed' AND id % 2 = 1`);
  for (const o of await all(`SELECT * FROM orders WHERE source = 'seed' AND payment_status = 'paid'`)) await costs.snapshotOrderCosts(o, { fee_cents: null });
  console.log(`Seeded ${n} orders, 1 inquiry, 15 ad-spend rows, 60 visitors.`);
})();
