// Generates assets/ph-1..6.svg (placeholder "photos") and assets/favicon.svg. Replace ph-*.svg with real product shots any time.
const fs = require('fs');
const path = require('path');
const out = path.join(__dirname, '..', 'assets');
fs.mkdirSync(out, { recursive: true });
const scenes = [
  { a: '#f5a3c7', b: '#ee86b4', art: '<circle cx="300" cy="230" r="90" fill="#fff5c2"/><path d="M0 420 Q150 300 300 400 T600 380 V600 H0Z" fill="#0f3b52" opacity=".85"/>' },
  { a: '#9fd3e6', b: '#0f3b52', art: '<path d="M0 450 L160 250 L260 380 L380 200 L600 450 V600 H0Z" fill="#fff" opacity=".85"/><circle cx="470" cy="150" r="50" fill="#fbd7e6"/>' },
  { a: '#fbd7e6', b: '#f5a3c7', art: '<path d="M300 470 C120 350 90 200 200 170 C260 155 300 200 300 230 C300 200 340 155 400 170 C510 200 480 350 300 470Z" fill="#0f3b52" opacity=".9"/>' },
  { a: '#f3ebe0', b: '#f5a3c7', art: '<circle cx="300" cy="340" r="80" fill="#0f3b52"/><circle cx="215" cy="240" r="38" fill="#0f3b52"/><circle cx="385" cy="240" r="38" fill="#0f3b52"/><circle cx="160" cy="330" r="34" fill="#0f3b52"/><circle cx="440" cy="330" r="34" fill="#0f3b52"/>' },
  { a: '#0f3b52', b: '#1b5a7a', art: '<rect x="170" y="300" width="260" height="150" rx="14" fill="#f5a3c7"/><rect x="200" y="230" width="200" height="90" rx="12" fill="#fbd7e6"/><rect x="292" y="150" width="16" height="80" fill="#fff5c2"/><circle cx="300" cy="140" r="16" fill="#ffd166"/>' },
  { a: '#bfe3d8', b: '#9fd3e6', art: '<path d="M0 380 Q75 330 150 380 T300 380 T450 380 T600 380 V600 H0Z" fill="#0f3b52" opacity=".85"/><path d="M0 440 Q75 390 150 440 T300 440 T450 440 T600 440 V600 H0Z" fill="#fff" opacity=".5"/><circle cx="440" cy="170" r="60" fill="#fff5c2"/>' }
];
scenes.forEach((s, i) => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600" width="600" height="600"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${s.a}"/><stop offset="1" stop-color="${s.b}"/></linearGradient></defs><rect width="600" height="600" fill="url(#g)"/>${s.art}</svg>`;
  fs.writeFileSync(path.join(out, `ph-${i + 1}.svg`), svg);
});
// favicon: horseshoe magnet on a navy round tile
fs.writeFileSync(path.join(out, 'favicon.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0f3b52"/><path d="M18 14 v18 a14 14 0 0 0 28 0 V14" fill="none" stroke="#f5a3c7" stroke-width="10" stroke-linecap="butt"/><path d="M18 14 v10 M46 14 v10" stroke="#fff" stroke-width="10"/></svg>`);
console.log('placeholders written');
