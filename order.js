// Order builder: pick size → pick pack → upload & crop photos → ship → pay.
// Photos stay in the browser until checkout; each is cropped to print resolution client-side, then uploaded.

(function () {
  const API = (window.MAGIS_API || '') + '/api/public';
  const $ = s => document.querySelector(s);
  const fmt = c => '$' + (c / 100).toFixed(2).replace(/\.00$/, '');
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const STATES = 'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR'.split(' ');

  const state = { cat: null, bundle: null, tier: null, photos: [], busy: false, submitted: false };
  let uid = 0;

  const els = {
    sizes: $('#sizeChoices'), packs: $('#packChoices'), stepPack: $('#stepPack'), stepPhotos: $('#stepPhotos'), stepShip: $('#stepShip'),
    drop: $('#dropzone'), file: $('#fileInput'), photos: $('#photos'), counter: $('#counter'),
    summary: $('#summaryBody'), pay: $('#payBtn'), progress: $('#progress'), bar: $('#progressBar'), ptext: $('#progressText'), err: $('#err'), form: $('#shipForm')
  };

  // ---------- helpers ----------
  const showErr = m => { els.err.textContent = m; els.err.classList.toggle('is-on', !!m); };
  const unlock = (el, on) => el.classList.toggle('is-locked', !on);
  const totalPhotos = () => state.photos.reduce((n, p) => n + p.copies, 0);

  // trim + bleed for a photo, in inches (orientation-aware)
  function dims(p) {
    const b = state.bundle, bl = state.cat.bleed_in;
    let w = b.w, h = b.h;
    if (b.shape === 'rectangle' && p && p.orient === 'landscape') [w, h] = [h, w];
    return { w, h, fw: w + 2 * bl, fh: h + 2 * bl, pw: Math.round((w + 2 * bl) * state.cat.dpi), ph: Math.round((h + 2 * bl) * state.cat.dpi) };
  }

  // ---------- step 1: sizes ----------
  function renderSizes() {
    const groups = [['Square bundles', 'square'], ['Rectangle bundles', 'rectangle']];
    els.sizes.innerHTML = groups.map(([label, shape]) => `<div class="choices__label">${label}</div>` +
      state.cat.bundles.filter(b => b.shape === shape).map(b => `
        <button type="button" class="choice" data-bundle="${b.key}">
          <span class="shape" style="width:${b.w * 22}px;height:${b.h * 22}px"></span>
          <b>${b.w}" × ${b.h}"</b>
          <span>from ${fmt(b.tiers[0].cents)}</span>
          <small>${b.featured ? '★ most popular' : b.shape}</small>
        </button>`).join('')).join('');
    els.sizes.querySelectorAll('[data-bundle]').forEach(btn => btn.onclick = () => selectBundle(btn.dataset.bundle));
  }

  function selectBundle(key, quiet) {
    const b = state.cat.bundles.find(x => x.key === key);
    if (!b) return;
    const shapeChanged = state.bundle && state.bundle.shape !== b.shape;
    state.bundle = b; state.tier = null;
    if (window.magisTrack) magisTrack('size_selected', { bundle: key });
    els.sizes.querySelectorAll('.choice').forEach(c => c.classList.toggle('is-selected', c.dataset.bundle === key));
    if (b.shape === 'square') state.photos.forEach(p => p.orient = 'portrait');
    renderPacks(); unlock(els.stepPack, true); unlock(els.stepPhotos, false); unlock(els.stepShip, false);
    renderPhotos(); updateCounter(); updateSummary();
    if (!shapeChanged && !quiet) els.stepPack.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // ---------- step 2: packs ----------
  function renderPacks() {
    const bk = state.bundle.bulk;
    els.packs.innerHTML = state.bundle.tiers.map(t => `
      <button type="button" class="choice" data-qty="${t.qty}">
        <b>${t.qty}</b><span>${fmt(t.cents)}</span><small>${fmt(t.each_cents)} each</small><small class="ship">${shipFor(t, true) ? `+ ${fmt(shipFor(t, true))} shipping` : 'free shipping'}</small>
      </button>`).join('') + (bk ? `
      <button type="button" class="choice choice--bulk" data-bulk>
        <b>${bk.min}+</b><span>${fmt(bk.each_cents)} each</span><small>bulk · you pick how many</small>
      </button>
      <div class="bulkbox" id="bulkBox" hidden>
        <label for="bulkQty">How many magnets?</label>
        <div class="bulkbox__row"><input type="number" id="bulkQty" min="${bk.min}" max="${bk.max}" step="1" value="${bk.min}" inputmode="numeric"><span id="bulkPrice"></span></div>
        <small>Any amount from ${bk.min} to ${bk.max} at ${fmt(bk.each_cents)} each. Mix photos, or repeat one (like a logo) as many times as you need. More than ${bk.max}? <a href="/#contact">Get in touch</a>.</small>
      </div>` : '');
    els.packs.querySelectorAll('[data-qty]').forEach(btn => btn.onclick = () => selectTier(Number(btn.dataset.qty)));
    const bb = els.packs.querySelector('[data-bulk]');
    if (bb) {
      const inp = $('#bulkQty');
      bb.onclick = () => selectBulk(Math.floor(Number(inp.value)) || bk.min, true);
      inp.oninput = () => { const n = Math.floor(Number(inp.value)); if (n >= bk.min && n <= bk.max) selectBulk(n); else $('#bulkPrice').textContent = `Enter ${bk.min} to ${bk.max}`; };
      inp.onblur = () => { const n = clamp(Math.floor(Number(inp.value)) || bk.min, bk.min, bk.max); if (String(n) !== inp.value) { inp.value = n; selectBulk(n); } };
    }
  }
  // Shipping for any magnet count, the same way the server prices it (catalog.shippingFor).
  function shipQuote(n) {
    const r = state.cat.shipping_rule; if (!r || !r.rates.length) return null;
    const w = Math.round((r.pack_oz + r.per_magnet_oz * n) * 10) / 10, R = r.rates, hit = R.find(x => w <= x.up_to_oz);
    if (hit) return { weight_oz: w, cents: hit.cents };
    const last = R[R.length - 1], prev = R[R.length - 2], perLb = prev ? Math.max(0, (last.cents - prev.cents) / ((last.up_to_oz - prev.up_to_oz) / 16)) : 0;
    return { weight_oz: w, cents: Math.round(last.cents + Math.ceil((w - last.up_to_oz) / 16) * perLb) };
  }
  function selectBulk(n, fromClick) {
    const bk = state.bundle.bulk, s = shipQuote(n);
    state.tier = { qty: n, cents: n * bk.each_cents, each_cents: bk.each_cents, bulk: true, shipping_cents: s ? s.cents : null, weight_oz: s ? s.weight_oz : null };
    if (fromClick && window.magisTrack) magisTrack('pack_selected', { bundle: state.bundle.key, qty: n, bulk: true });
    els.packs.querySelectorAll('.choice').forEach(c => c.classList.toggle('is-selected', c.hasAttribute('data-bulk')));
    $('#bulkBox').hidden = false;
    const qi = $('#bulkQty'); if (Number(qi.value) !== n && document.activeElement !== qi) qi.value = n;
    $('#bulkPrice').textContent = `${fmt(state.tier.cents)} + ${fmt(shipFor(state.tier, true))} shipping`;
    unlock(els.stepPhotos, true);
    updateCounter(); updateSummary();
    if (fromClick) $('#bulkQty').focus();
  }
  // Shipping is priced by the pack's estimated weight (the server prices the order the same way).
  // Free local delivery (near the shop: store.config.js → local) makes it 0; ignoreLocal = the shipped price, for the pack cards.
  function shipFor(t, ignoreLocal) {
    if (state.local && !ignoreLocal) return 0;
    if (state.cat.free_shipping_over_cents && t.cents >= state.cat.free_shipping_over_cents) return 0;
    return t.shipping_cents != null ? t.shipping_cents : state.cat.shipping_cents;
  }
  // Why shipping costs what it does, in plain words: it's the postage for this pack's weight.
  function shipWhy(t) {
    const w = t.weight_oz, wt = !w ? '' : w < 16 ? `${Math.ceil(w)} oz` : `${Math.ceil(w / 16 * 10) / 10} lb`;
    const lighter = state.bundle.tiers.filter(x => x.qty < t.qty && shipFor(x) < shipFor(t));
    return `Shipping covers the USPS postage for your package, and USPS charges by weight.${wt ? ` ${t.qty} magnets come to about ${wt} packed` : ''}${wt ? (lighter.length ? `, so they cost a bit more to mail than a pack of ${lighter[lighter.length - 1].qty} (${fmt(shipFor(lighter[lighter.length - 1]))}).` : '.') : ''} It ships USPS Ground Advantage with tracking, in a ${w && w > 48 ? 'box' : 'padded mailer'}.`;
  }
  function selectTier(qty) {
    state.tier = state.bundle.tiers.find(t => t.qty === qty);
    const bx = $('#bulkBox'); if (bx) bx.hidden = true;
    if (window.magisTrack) magisTrack('pack_selected', { bundle: state.bundle.key, qty });
    els.packs.querySelectorAll('.choice').forEach(c => c.classList.toggle('is-selected', Number(c.dataset.qty) === qty));
    unlock(els.stepPhotos, true);
    updateCounter(); updateSummary();
    els.stepPhotos.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // ---------- step 3: photos ----------
  els.drop.addEventListener('click', () => els.file.click());
  els.drop.addEventListener('dragover', e => { e.preventDefault(); els.drop.classList.add('is-over'); });
  els.drop.addEventListener('dragleave', () => els.drop.classList.remove('is-over'));
  els.drop.addEventListener('drop', e => { e.preventDefault(); els.drop.classList.remove('is-over'); addFiles(e.dataTransfer.files); });
  els.file.addEventListener('change', () => { addFiles(els.file.files); els.file.value = ''; });

  async function addFiles(list) {
    const files = Array.from(list || []).filter(f => /^image\//.test(f.type) || /\.(jpe?g|png|webp)$/i.test(f.name));
    if (!files.length) return;
    showErr('');
    let failed = 0;
    for (const f of files) {
      try { const p = await loadPhoto(f); state.photos.push(p); renderPhotos(); }
      catch (e) { failed++; console.warn('load failed', f.name, e); }
    }
    if (state.photos.length && window.magisTrack) magisTrack('photos_added', { count: state.photos.length });
    if (failed) showErr(`${failed} file${failed > 1 ? 's' : ''} couldn't be opened. iPhone HEIC photos need to be saved as JPEG first (Settings → Camera → Formats → Most Compatible), or share them from the Photos app.`);
    updateCounter();
  }

  function loadPhoto(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const MAX = 2400;
        const k = Math.min(1, MAX / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement('canvas');
        c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        resolve({ id: ++uid, src: c, natW: c.width, natH: c.height, thumb: thumbOf(c), fx: .5, fy: .5, z: 1, orient: 'portrait', copies: 1, upload: null });
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode')); };
      img.src = url;
    });
  }
  function thumbOf(c) {
    const k = Math.min(1, 900 / Math.max(c.width, c.height));
    if (k === 1) return c.toDataURL('image/jpeg', .85);
    const t = document.createElement('canvas');
    t.width = Math.round(c.width * k); t.height = Math.round(c.height * k);
    t.getContext('2d').drawImage(c, 0, 0, t.width, t.height);
    return t.toDataURL('image/jpeg', .85);
  }

  function renderPhotos() {
    if (!state.bundle) { els.photos.innerHTML = ''; return; }
    const rect = state.bundle.shape === 'rectangle';
    els.photos.innerHTML = state.photos.map(p => {
      const d = dims(p);
      const inset = `${100 * state.cat.bleed_in / d.fh}% ${100 * state.cat.bleed_in / d.fw}%`;
      return `<div class="ptile" data-id="${p.id}">
        <div class="ptile__frame" style="aspect-ratio:${d.fw}/${d.fh}"><img src="${p.thumb}" alt="" draggable="false"><div class="ptile__trim" style="inset:${inset}"></div></div>
        <div class="ptile__tools">
          <input type="range" min="1" max="3" step="0.01" value="${p.z}" data-zoom title="Zoom">
          <button type="button" data-rot title="Rotate">↻</button>
          ${rect ? `<button type="button" data-orient title="Portrait / landscape" class="${p.orient === 'landscape' ? 'is-on' : ''}">${p.orient === 'landscape' ? '▭' : '▯'}</button>` : ''}
          <button type="button" data-minus title="Fewer copies">−</button><input class="ptile__copies" type="number" min="1" max="1000" value="${p.copies}" inputmode="numeric" aria-label="Copies of this photo" data-n><button type="button" data-plus title="More copies">+</button>
          <button type="button" data-del title="Remove">✕</button>
        </div>
        <div class="ptile__hint">${p.copies > 1 ? `${p.copies} magnets of this photo` : 'drag to frame · ↻ rotate · + to repeat'}</div>
      </div>`;
    }).join('');
    els.photos.querySelectorAll('.ptile').forEach(bindTile);
    requestAnimationFrame(layoutAll);
  }

  function layoutAll() { els.photos.querySelectorAll('.ptile').forEach(t => layout(photoOf(t), t)); }
  const photoOf = tile => state.photos.find(p => p.id === Number(tile.dataset.id));

  // Position the thumbnail inside its frame from normalized (fx, fy, z)
  function layout(p, tile) {
    const fr = tile.querySelector('.ptile__frame'), img = fr.querySelector('img');
    const W = fr.clientWidth, H = fr.clientHeight;
    if (!W || !H) return;
    const cover = Math.max(W / p.natW, H / p.natH), s = cover * p.z;
    const iw = p.natW * s, ih = p.natH * s;
    img.style.width = iw + 'px'; img.style.height = ih + 'px';
    img.style.left = (-(iw - W) * p.fx) + 'px'; img.style.top = (-(ih - H) * p.fy) + 'px';
  }

  function bindTile(tile) {
    const p = photoOf(tile);
    const fr = tile.querySelector('.ptile__frame');
    let drag = null;
    fr.addEventListener('pointerdown', e => {
      fr.setPointerCapture(e.pointerId);
      drag = { x: e.clientX, y: e.clientY, fx: p.fx, fy: p.fy };
    });
    fr.addEventListener('pointermove', e => {
      if (!drag) return;
      const W = fr.clientWidth, H = fr.clientHeight;
      const cover = Math.max(W / p.natW, H / p.natH), s = cover * p.z;
      const ox = p.natW * s - W, oy = p.natH * s - H;
      if (ox > 1) p.fx = clamp(drag.fx - (e.clientX - drag.x) / ox, 0, 1);
      if (oy > 1) p.fy = clamp(drag.fy - (e.clientY - drag.y) / oy, 0, 1);
      layout(p, tile);
    });
    const end = () => { drag = null; };
    fr.addEventListener('pointerup', end); fr.addEventListener('pointercancel', end);

    tile.querySelector('[data-zoom]').addEventListener('input', e => { p.z = Number(e.target.value); layout(p, tile); });
    tile.querySelector('[data-rot]').onclick = () => {
      const r = document.createElement('canvas');
      r.width = p.src.height; r.height = p.src.width;
      const ctx = r.getContext('2d');
      ctx.translate(r.width, 0); ctx.rotate(Math.PI / 2); ctx.drawImage(p.src, 0, 0);
      p.src = r; p.natW = r.width; p.natH = r.height; p.thumb = thumbOf(r); p.upload = null;
      renderPhotos();
    };
    const or = tile.querySelector('[data-orient]');
    if (or) or.onclick = () => { p.orient = p.orient === 'landscape' ? 'portrait' : 'landscape'; p.upload = null; renderPhotos(); };
    tile.querySelector('[data-plus]').onclick = () => { p.copies = Math.min(1000, p.copies + 1); renderPhotos(); updateCounter(); };
    tile.querySelector('[data-n]').onchange = e => { p.copies = clamp(Math.floor(Number(e.target.value)) || 1, 1, 1000); renderPhotos(); updateCounter(); };
    tile.querySelector('[data-minus]').onclick = () => { p.copies = Math.max(1, p.copies - 1); renderPhotos(); updateCounter(); };
    tile.querySelector('[data-del]').onclick = () => { state.photos = state.photos.filter(x => x !== p); renderPhotos(); updateCounter(); };
  }

  let rt; window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(layoutAll, 120); });

  function updateCounter() {
    if (!state.tier) { els.counter.innerHTML = ''; return; }
    const have = totalPhotos(), need = state.tier.qty;
    els.counter.className = 'counter ' + (have === need ? 'is-ok' : have > need ? 'is-over' : '');
    let hint = '';
    if (have < need) hint = `<small>Add ${need - have} more, or hit + on a photo to repeat it.</small>${state.photos.length ? ` <button type="button" class="fillbtn" data-fill>Fill the other ${need - have} with ${state.photos.length > 1 ? 'copies of these photos' : 'copies of this photo'}</button>` : ''}`;
    else if (have > need) {
      const bk = state.bundle.bulk, up = state.tier.bulk ? null : state.bundle.tiers.find(t => t.qty >= have);
      hint = `<small>Remove ${have - need}, or ${state.tier.bulk ? (have <= bk.max ? `change the quantity to ${have}` : `keep it to ${bk.max}`) : up ? `bump up to a ${up.qty}-pack` : bk && have >= bk.min ? `switch to bulk (${have} magnets)` : 'pick a bigger pack'}.</small>`;
    }
    else hint = `<small>Perfect. Fill in shipping below.</small>`;
    els.counter.innerHTML = `<span>${have} of ${need} magnets</span>${hint}`;
    const fb = els.counter.querySelector('[data-fill]');
    if (fb) fb.onclick = () => { let left = need - totalPhotos(), i = 0; while (left-- > 0) state.photos[i++ % state.photos.length].copies++; renderPhotos(); updateCounter(); };
    const ready = have === need;
    unlock(els.stepShip, ready);
    updateSummary();
  }

  // ---------- summary / pay button ----------
  function updateSummary() {
    if (!state.bundle) { els.summary.innerHTML = `<div class="summary__row"><span class="muted">Pick a size to get started</span></div>`; els.pay.disabled = true; els.pay.textContent = 'Pick a size'; return; }
    const rows = [`<div class="summary__row"><span>${state.bundle.name.replace(' Bundle', '')}</span><span>${state.tier ? state.tier.qty + ' magnets' + (state.tier.bulk ? ' · bulk' : '') : '—'}</span></div>`];
    if (state.tier) {
      const sub = state.tier.cents, ship = shipFor(state.tier);
      rows.push(`<div class="summary__row"><span>Subtotal <span class="muted">${fmt(state.tier.each_cents)} each</span></span><span>${fmt(sub)}</span></div>`);
      if (state.local) {
        rows.push(`<div class="summary__row"><span>Local delivery <span class="muted">${(state.cat.local_delivery && state.cat.local_delivery.area_short) || 'near us'}</span></span><span>Free</span></div>`);
        rows.push(`<p class="summary__ship">🚗 We'll drive your magnets to you once they're printed, and text or email you to set a time.</p>`);
      } else {
        rows.push(`<div class="summary__row"><span>Shipping <span class="muted">USPS, tracked</span></span><span>${ship ? fmt(ship) : 'Free'}</span></div>`);
        if (ship) rows.push(`<p class="summary__ship">${shipWhy(state.tier)}</p>`);
      }
      rows.push(`<div class="summary__row total"><span>Total</span><span>${fmt(sub + ship)}</span></div>`);
      const ready = totalPhotos() === state.tier.qty;
      els.pay.disabled = !ready || state.busy;
      els.pay.textContent = !ready ? `Add ${state.tier.qty} photos` : (state.cat.payments === 'paypal' ? `Pay ${fmt(sub + ship)} →` : 'Place order →');
    } else { els.pay.disabled = true; els.pay.textContent = 'Pick a pack size'; }
    els.summary.innerHTML = rows.join('');
  }

  // ---------- export + upload + submit ----------
  function exportPhoto(p) {
    const d = dims(p);
    const c = document.createElement('canvas');
    c.width = d.pw; c.height = d.ph;
    const ctx = c.getContext('2d');
    const cover = Math.max(d.pw / p.natW, d.ph / p.natH), s = cover * p.z;
    const iw = p.natW * s, ih = p.natH * s;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, d.pw, d.ph);
    ctx.drawImage(p.src, -(iw - d.pw) * p.fx, -(ih - d.ph) * p.fy, iw, ih);
    return new Promise(res => c.toBlob(b => {
      if (b && b.size > 3.5e6) c.toBlob(b2 => res({ blob: b2, w: d.pw, h: d.ph }), 'image/jpeg', .8);
      else res({ blob: b, w: d.pw, h: d.ph });
    }, 'image/jpeg', .92));
  }

  async function upload(p) {
    if (p.upload) return p.upload;
    const { blob, w, h } = await exportPhoto(p);
    const r = await fetch(API + '/uploads', { method: 'POST', headers: { 'Content-Type': 'image/jpeg', 'X-Px-W': w, 'X-Px-H': h }, body: blob });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Upload failed. Please try again.');
    p.upload = { key: j.key, url: j.url };
    return p.upload;
  }

  function validateForm() {
    const f = els.form;
    for (const el of f.querySelectorAll('[required]')) {
      if (!el.value.trim() || (el.pattern && !new RegExp('^' + el.pattern + '$').test(el.value.trim())) || (el.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(el.value.trim()))) {
        el.focus(); el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return `Please check the ${el.previousElementSibling.textContent.replace(/\(.*\)/, '').trim().toLowerCase()} field.`;
      }
    }
    return null;
  }

  els.pay.addEventListener('click', async () => {
    if (state.busy) return;
    showErr('');
    const bad = validateForm();
    if (bad) return showErr(bad);
    state.busy = true; els.pay.disabled = true;
    if (window.magisTrack) magisTrack('checkout_started', { bundle: state.bundle.key, qty: state.tier.qty, total_cents: state.tier.cents });
    els.progress.classList.add('is-on');
    const n = state.photos.length;
    try {
      for (let i = 0; i < n; i++) {
        els.ptext.textContent = `Preparing photo ${i + 1} of ${n} at print resolution…`;
        els.bar.style.width = Math.round(100 * i / (n + 1)) + '%';
        await upload(state.photos[i]);
      }
      els.ptext.textContent = 'Creating your order…'; els.bar.style.width = '95%';
      const body = Object.fromEntries(new FormData(els.form).entries());
      Object.assign(body, window.magisCtx ? window.magisCtx() : {});
      body.bundle = state.bundle.key; body.qty = state.tier.qty; body.source = 'website';
      body.photos = state.photos.map(p => ({ key: p.upload.key, orientation: p.orient, copies: p.copies }));
      const r = await fetch(API + '/orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Something went wrong creating your order.');
      state.submitted = true;
      els.bar.style.width = '100%'; els.ptext.textContent = j.checkout_url ? 'Sending you to secure checkout…' : 'Order placed!';
      if (window.gtag) gtag('event', 'begin_checkout', { value: (state.tier.cents) / 100, currency: 'USD', items: [{ item_id: state.bundle.key, quantity: state.tier.qty }] });
      location.href = j.checkout_url || j.status_url;
    } catch (e) {
      showErr(e.message);
      state.busy = false; els.progress.classList.remove('is-on'); els.bar.style.width = '0';
      updateSummary();
    }
  });

  // ---------- free local delivery: offered when the ZIP is on the shop's local list (it comes from the catalog) ----------
  function updateDelivery() {
    const L = state.cat && state.cat.local_delivery, box = $('#deliveryBox'), hint = $('#deliveryHint');
    if (!L) { box.hidden = hint.hidden = true; state.local = false; return updateSummary(); }
    const z = ($('#f-zip').value || '').trim().slice(0, 5), near = /^\d{5}$/.test(z) && L.zips.includes(z);
    const wasHidden = box.hidden;
    box.hidden = !near; hint.hidden = near || /^\d{5}$/.test(z);   // the hint only while the ZIP is still being typed
    if (L.area && !hint.dataset.area) { hint.dataset.area = '1'; hint.replaceChildren(`🚗 Near ${L.area}? Enter your ZIP for `, Object.assign(document.createElement('b'), { textContent: 'free local delivery' }), '.'); }
    const pick = v => els.form.querySelector(`[name=delivery][value=${v}]`);
    if (!near) pick('ship').checked = true;
    else if (wasHidden) pick('local').checked = true;   // just became eligible: default to the free option
    state.local = near && pick('local').checked;
    $('#dLocalWhy').textContent = `You're within about ${L.miles} miles of ${L.area || 'us'}, so we'll drive your magnets to you. We'll text or email to set a time.`;
    $('#dShipPrice').textContent = state.tier ? fmt(shipFor(state.tier, true)) : '';
    if (state.local !== state._local) { state._local = state.local; if (state.local && window.magisTrack) magisTrack('local_delivery_selected', { zip: z }); }
    updateSummary();
  }
  ['input', 'change'].forEach(ev => $('#f-zip').addEventListener(ev, updateDelivery));
  els.form.querySelectorAll('[name=delivery]').forEach(r => r.addEventListener('change', updateDelivery));

  window.addEventListener('beforeunload', e => { if (state.photos.length && !state.submitted) { e.preventDefault(); e.returnValue = ''; } });

  // ---------- init ----------
  (async () => {
    const sel = $('#f-state');
    STATES.forEach(s => { const o = document.createElement('option'); o.value = o.textContent = s; sel.appendChild(o); });
    try {
      state.cat = await fetch(API + '/catalog').then(r => r.json());
      $('#shipDays').textContent = state.cat.ship_days;
      if (state.cat.payments !== 'paypal') document.querySelector('.summary__note').textContent = 'Place your order now and we\'ll email you a secure payment link.';
      if (state.cat.storage === false) showErr('Photo uploads aren\'t configured on this deployment yet (BLOB_READ_WRITE_TOKEN). Orders can\'t be placed until that\'s set.');
      renderSizes();
      updateDelivery();
      if (window.magisTrack) magisTrack('builder_view');
      const pre = new URLSearchParams(location.search).get('bundle');
      if (state.cat.bundles.length === 1) {
        // one size: no size step, start at "How many?"
        $('#stepSize').style.display = 'none';
        document.querySelectorAll('.step:not(#stepSize) .step__num').forEach((n, i) => { n.textContent = i + 1; });
        selectBundle(state.cat.bundles[0].key, true);
        const qs = new URLSearchParams(location.search), wantQty = Number(qs.get('qty'));
        if (qs.has('bulk') && state.bundle.bulk) selectBulk(state.bundle.bulk.min);
        else if (state.bundle.tiers.some(t => t.qty === wantQty)) selectTier(wantQty);
        else if (state.bundle.bulk && wantQty >= state.bundle.bulk.min && wantQty <= state.bundle.bulk.max) selectBulk(wantQty);
      } else if (pre && state.cat.bundles.some(b => b.key === pre)) { selectBundle(pre); window.scrollTo({ top: 0 }); }
    } catch (e) {
      els.sizes.innerHTML = '<p class="muted">Couldn\'t load sizes. Please refresh.</p>';
    }
  })();
})();
