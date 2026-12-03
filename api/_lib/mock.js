'use strict';
// Mock data engine: a realistic year of orders so the admin panel can be seen fully populated.
//
//   seed   $230k paid this year (configurable). Mostly Fresno-area business accounts — HVAC, plumbing, roofing, solar,
//          realtors, restaurants… — reordering logo magnets every few weeks (bulk quantities, paid by PayPal, Zelle, check
//          or card, some picked up at the shop), plus one-off individuals from around California and the US. Fills every
//          tab: orders in every stage with photos, activity and the emails/texts they triggered; visitors with sessions,
//          journeys, IPs / ISPs and browser details; inquiries; ad spend per campaign; inventory purchases and usage.
//   tick   the "ticker": keeps the panel alive — new visitors, orders, customer texts, inquiries, and orders moving
//          paid → printing → shipped → delivered. Runs when the admin polls /api/admin/stats, on /api/cron, from dev.js,
//          and via `npm run mock -- tick`. Speed is a multiplier on real time (Settings → Mock data).
//   reset  wipes every mock row. Everything mock writes is tagged mock = 1.
//
// Mock customers never receive anything: outbox rows are written as already sent, and notify.deliver({ mock }) skips the
// provider for anything addressed to them later. PayPal is never called for a mock order.
//
// CLI: node api/_lib/mock.js seed [total dollars] | tick | reset | status
if (require.main === module) require('dotenv').config();
const { client, all, one, run } = require('./db');
const { getBundle, quote, printSize } = require('./catalog');
const { parseUA } = require('./marketing');
const emails = require('./emails');
const costs = require('./costs');
const { siteUrl, orderNo, money } = require('./util');
const STORE = require('../../store.config');

const OWNER_EMAIL = process.env.OWNER_EMAIL || STORE.email;
const OWNER_PHONE = process.env.OWNER_PHONE || '+15595550100';
const SMS_FROM = process.env.TWILIO_FROM || '+15595550199';
const EMAIL_FROM = process.env.EMAIL_FROM || `${STORE.name} <${STORE.email}>`;
const DEFAULT_TOTAL_CENTS = 230000 * 100;
const BATCH = 400;

// ---------------------------------------------------------------- randomness (deterministic: same seed → same data)
function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function R(seed) {
  let a = (typeof seed === 'number' ? seed : hash(String(seed))) | 0;
  const f = () => { a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  f.int = (lo, hi) => lo + Math.floor(f() * (hi - lo + 1));
  f.pick = arr => arr[Math.floor(f() * arr.length)];
  f.chance = p => f() < p;
  f.w = pairs => { let t = 0; for (const p of pairs) t += p[1]; let x = f() * t; for (const p of pairs) { x -= p[1]; if (x < 0) return p[0]; } return pairs[pairs.length - 1][0]; };
  f.chars = (n, cs) => { let s = ''; for (let i = 0; i < n; i++) s += cs[Math.floor(f() * cs.length)]; return s; };
  f.hex = n => f.chars(n, '0123456789abcdef');
  f.id = n => f.chars(n, 'abcdefghijklmnopqrstuvwxyz0123456789');
  f.digits = n => f.chars(n, '0123456789');
  f.upper = n => f.chars(n, 'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789');
  f.poisson = lam => { if (!(lam > 0)) return 0; if (lam > 30) { let g = 0; for (let i = 0; i < 12; i++) g += f(); return Math.max(0, Math.round(lam + Math.sqrt(lam) * (g - 6))); } const L = Math.exp(-lam); let k = 0, p = 1; do { k++; p *= f(); } while (p > L); return k - 1; };
  return f;
}

// ---------------------------------------------------------------- time (Fresno local ↔ UTC; DB stores 'YYYY-MM-DD HH:MM:SS' UTC)
const pad = n => String(n).padStart(2, '0');
const ts = d => { const x = new Date(d); return `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}-${pad(x.getUTCDate())} ${pad(x.getUTCHours())}:${pad(x.getUTCMinutes())}:${pad(x.getUTCSeconds())}`; };
const dayStr = d => ts(d).slice(0, 10);
const nthSunday = (y, m, n) => { const w = new Date(Date.UTC(y, m, 1)).getUTCDay(); return 1 + (7 - w) % 7 + 7 * (n - 1); };
function utcOffset(ms) { const y = new Date(ms).getUTCFullYear(); const s = Date.UTC(y, 2, nthSunday(y, 2, 2), 10), e = Date.UTC(y, 10, nthSunday(y, 10, 1), 9); return ms >= s && ms < e ? 7 : 8; }
const local = (y, m, d, h = 12, mi = 0, s = 0) => { const naive = Date.UTC(y, m - 1, d, h, mi, s); return new Date(naive + utcOffset(naive) * 3600000); };
const localParts = at => { const t = at.getTime(); const x = new Date(t - utcOffset(t) * 3600000); return { y: x.getUTCFullYear(), m: x.getUTCMonth() + 1, d: x.getUTCDate(), h: x.getUTCHours(), dow: x.getUTCDay() }; };
const addSec = (d, s) => new Date(d.getTime() + s * 1000);
const addMin = (d, m) => new Date(d.getTime() + m * 60000);
const addHours = (d, h) => new Date(d.getTime() + h * 3600000);
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const isWeekend = at => { const w = localParts(at).dow; return w === 0 || w === 6; };
const doy = (y, m, d) => Math.round((Date.UTC(y, m - 1, d) - Date.UTC(y, 0, 1)) / 86400000);
const dayIdxOf = (at, year) => { const p = localParts(at); return doy(p.y, p.m, p.d) + (p.y - year) * 365; };
function calendar(year, now) {
  const days = [];
  for (let i = 0; i < 400; i++) {
    const d = new Date(Date.UTC(year, 0, 1 + i, 12));
    const start = local(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 0, 0, 0);
    if (start > now) break;
    days.push({ idx: i, y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), dow: d.getUTCDay(), start });
  }
  return days;
}
const BIZ_HOURS = [[8, 1], [9, 3], [10, 4], [11, 3], [12, 1.5], [13, 3], [14, 4], [15, 3], [16, 2], [17, 1]];
const HOME_HOURS = [[7, 1], [8, 2], [9, 2], [10, 3], [11, 3], [12, 3], [13, 3], [14, 3], [15, 3], [16, 3], [17, 3], [18, 4], [19, 5], [20, 6], [21, 5], [22, 3], [23, 1]];
const timeOn = (day, rng, hours) => local(day.y, day.m, day.d, rng.w(hours), rng.int(0, 59), rng.int(0, 59));
// n working days after `from`, at a random hour in [h0, h1]. n = 0 → later the same day.
function workday(from, rng, n, h0, h1) {
  let t = from;
  if (n === 0) { const p = localParts(from); return local(p.y, p.m, p.d, Math.max(p.h + 1, h0), rng.int(0, 59), rng.int(0, 59)); }
  let left = n;
  do { t = addDays(t, 1); if (!isWeekend(t)) left--; } while (left > 0);
  const p = localParts(t); return local(p.y, p.m, p.d, rng.int(h0, h1), rng.int(0, 59), rng.int(0, 59));
}
// Seasonality shared by traffic and revenue (Valentine's, Mother's Day, grads, back-to-school, holidays)
function season(idx, year) {
  const dt = new Date(Date.UTC(year, 0, 1 + idx)), m = dt.getUTCMonth() + 1, d = dt.getUTCDate();
  if (m === 1) return d <= 21 ? 0.72 : 0.85;
  if (m === 2) return d <= 14 ? 1.2 : 0.95;
  if (m === 4) return d >= 20 ? 1.4 : 1.05;
  if (m === 5) return d <= 10 ? 1.4 : 1.05;
  if (m === 6) return d <= 21 ? 1.15 : 1.0;
  if (m === 7) return 0.95;
  if (m === 8) return 1.1;
  if (m === 9) return 1.08;
  if (m === 10) return 1.05;
  if (m === 11) return 1.2;
  if (m === 12) return d <= 15 ? 1.5 : 0.7;
  return 1.0;
}

// ---------------------------------------------------------------- places, ISPs, devices
const CITY = {
  Fresno: { region: 'CA', lat: 36.7378, lng: -119.7871, zips: ['93701', '93702', '93703', '93704', '93705', '93706', '93710', '93711', '93720', '93721', '93722', '93725', '93726', '93727', '93728', '93730'], local: true },
  Clovis: { region: 'CA', lat: 36.8252, lng: -119.7029, zips: ['93611', '93612', '93619'], local: true },
  Madera: { region: 'CA', lat: 36.9613, lng: -120.0607, zips: ['93637', '93638'], local: true },
  Sanger: { region: 'CA', lat: 36.7080, lng: -119.5557, zips: ['93657'], local: true },
  Selma: { region: 'CA', lat: 36.5708, lng: -119.6121, zips: ['93662'], local: true },
  Reedley: { region: 'CA', lat: 36.5963, lng: -119.4504, zips: ['93654'], local: true },
  Kingsburg: { region: 'CA', lat: 36.5138, lng: -119.5540, zips: ['93631'], local: true },
  Fowler: { region: 'CA', lat: 36.6305, lng: -119.6785, zips: ['93625'], local: true },
  Kerman: { region: 'CA', lat: 36.7235, lng: -120.0599, zips: ['93630'], local: true },
  Visalia: { region: 'CA', lat: 36.3302, lng: -119.2921, zips: ['93277', '93291'] },
  Hanford: { region: 'CA', lat: 36.3275, lng: -119.6457, zips: ['93230'] },
  Merced: { region: 'CA', lat: 37.3022, lng: -120.4830, zips: ['95340'] },
  Tulare: { region: 'CA', lat: 36.2077, lng: -119.3473, zips: ['93274'] },
  Bakersfield: { region: 'CA', lat: 35.3733, lng: -119.0187, zips: ['93301', '93308', '93311'] },
  Modesto: { region: 'CA', lat: 37.6391, lng: -120.9969, zips: ['95350', '95354'] },
  Stockton: { region: 'CA', lat: 37.9577, lng: -121.2908, zips: ['95202', '95207'] },
  Sacramento: { region: 'CA', lat: 38.5816, lng: -121.4944, zips: ['95814', '95816', '95819'] },
  'San Jose': { region: 'CA', lat: 37.3382, lng: -121.8863, zips: ['95110', '95112', '95125'] },
  'San Francisco': { region: 'CA', lat: 37.7749, lng: -122.4194, zips: ['94110', '94122'] },
  Oakland: { region: 'CA', lat: 37.8044, lng: -122.2712, zips: ['94601', '94610'] },
  'Santa Cruz': { region: 'CA', lat: 36.9741, lng: -122.0308, zips: ['95060'] },
  'San Luis Obispo': { region: 'CA', lat: 35.2828, lng: -120.6596, zips: ['93401'] },
  'Santa Barbara': { region: 'CA', lat: 34.4208, lng: -119.6982, zips: ['93101'] },
  'Los Angeles': { region: 'CA', lat: 34.0522, lng: -118.2437, zips: ['90012', '90026', '90042', '90291'] },
  'Long Beach': { region: 'CA', lat: 33.7701, lng: -118.1937, zips: ['90802', '90803'] },
  Irvine: { region: 'CA', lat: 33.6846, lng: -117.8265, zips: ['92602', '92618'] },
  Riverside: { region: 'CA', lat: 33.9806, lng: -117.3755, zips: ['92501', '92506'] },
  'San Diego': { region: 'CA', lat: 32.7157, lng: -117.1611, zips: ['92101', '92103', '92109'] },
  Chico: { region: 'CA', lat: 39.7285, lng: -121.8375, zips: ['95926'] },
  Phoenix: { region: 'AZ', lat: 33.4484, lng: -112.0740, zips: ['85004', '85018'], tz: 'America/Phoenix', area: ['602', '480'] },
  Tucson: { region: 'AZ', lat: 32.2226, lng: -110.9747, zips: ['85701'], tz: 'America/Phoenix', area: ['520'] },
  'Las Vegas': { region: 'NV', lat: 36.1699, lng: -115.1398, zips: ['89101', '89117'], area: ['702'] },
  Reno: { region: 'NV', lat: 39.5296, lng: -119.8138, zips: ['89501'], area: ['775'] },
  Portland: { region: 'OR', lat: 45.5152, lng: -122.6784, zips: ['97201', '97209'], area: ['503'] },
  Seattle: { region: 'WA', lat: 47.6062, lng: -122.3321, zips: ['98101', '98103'], area: ['206', '425'] },
  Spokane: { region: 'WA', lat: 47.6588, lng: -117.4260, zips: ['99201'], area: ['509'] },
  Boise: { region: 'ID', lat: 43.6150, lng: -116.2023, zips: ['83702'], tz: 'America/Boise', area: ['208'] },
  'Salt Lake City': { region: 'UT', lat: 40.7608, lng: -111.8910, zips: ['84101', '84105'], tz: 'America/Denver', area: ['801'] },
  Denver: { region: 'CO', lat: 39.7392, lng: -104.9903, zips: ['80202', '80206'], tz: 'America/Denver', area: ['303', '720'] },
  Albuquerque: { region: 'NM', lat: 35.0844, lng: -106.6504, zips: ['87102'], tz: 'America/Denver', area: ['505'] },
  Austin: { region: 'TX', lat: 30.2672, lng: -97.7431, zips: ['78701', '78704'], tz: 'America/Chicago', area: ['512'] },
  Dallas: { region: 'TX', lat: 32.7767, lng: -96.7970, zips: ['75201', '75204'], tz: 'America/Chicago', area: ['214', '469'] },
  Houston: { region: 'TX', lat: 29.7604, lng: -95.3698, zips: ['77002', '77006'], tz: 'America/Chicago', area: ['713', '832'] },
  'Kansas City': { region: 'MO', lat: 39.0997, lng: -94.5786, zips: ['64105'], tz: 'America/Chicago', area: ['816'] },
  Chicago: { region: 'IL', lat: 41.8781, lng: -87.6298, zips: ['60601', '60614'], tz: 'America/Chicago', area: ['312', '773'] },
  Minneapolis: { region: 'MN', lat: 44.9778, lng: -93.2650, zips: ['55401', '55408'], tz: 'America/Chicago', area: ['612'] },
  'St. Paul': { region: 'MN', lat: 44.9537, lng: -93.0900, zips: ['55101', '55104'], tz: 'America/Chicago', area: ['651'] },
  Milwaukee: { region: 'WI', lat: 43.0389, lng: -87.9065, zips: ['53202'], tz: 'America/Chicago', area: ['414'] },
  Nashville: { region: 'TN', lat: 36.1627, lng: -86.7816, zips: ['37201', '37203'], tz: 'America/Chicago', area: ['615'] },
  Detroit: { region: 'MI', lat: 42.3314, lng: -83.0458, zips: ['48226'], tz: 'America/Detroit', area: ['313'] },
  Columbus: { region: 'OH', lat: 39.9612, lng: -82.9988, zips: ['43215'], tz: 'America/New_York', area: ['614'] },
  Atlanta: { region: 'GA', lat: 33.7490, lng: -84.3880, zips: ['30303', '30308'], tz: 'America/New_York', area: ['404'] },
  Orlando: { region: 'FL', lat: 28.5383, lng: -81.3792, zips: ['32801'], tz: 'America/New_York', area: ['407'] },
  Tampa: { region: 'FL', lat: 27.9506, lng: -82.4572, zips: ['33602'], tz: 'America/New_York', area: ['813'] },
  Charlotte: { region: 'NC', lat: 35.2271, lng: -80.8431, zips: ['28202'], tz: 'America/New_York', area: ['704'] },
  Raleigh: { region: 'NC', lat: 35.7796, lng: -78.6382, zips: ['27601'], tz: 'America/New_York', area: ['919'] },
  Richmond: { region: 'VA', lat: 37.5407, lng: -77.4360, zips: ['23219'], tz: 'America/New_York', area: ['804'] },
  Baltimore: { region: 'MD', lat: 39.2904, lng: -76.6122, zips: ['21201'], tz: 'America/New_York', area: ['410'] },
  Philadelphia: { region: 'PA', lat: 39.9526, lng: -75.1652, zips: ['19102'], tz: 'America/New_York', area: ['215'] },
  Brooklyn: { region: 'NY', lat: 40.6782, lng: -73.9442, zips: ['11201', '11215'], tz: 'America/New_York', area: ['718', '347'] },
  Boston: { region: 'MA', lat: 42.3601, lng: -71.0589, zips: ['02108', '02116'], tz: 'America/New_York', area: ['617'] },
  Honolulu: { region: 'HI', lat: 21.3069, lng: -157.8583, zips: ['96813'], tz: 'Pacific/Honolulu', area: ['808'] }
};
const CA_AREA = ['209', '916', '415', '310', '619', '408', '661', '805', '951', '323', '818', '510', '925', '714'];
for (const [name, c] of Object.entries(CITY)) { c.name = name; c.tz = c.tz || 'America/Los_Angeles'; c.area = c.area || (c.local || ['Visalia', 'Hanford', 'Tulare'].includes(name) ? ['559'] : CA_AREA); }
const LOCAL = Object.values(CITY).filter(c => c.local);
const LOCAL_W = { Fresno: 60, Clovis: 15, Madera: 6, Sanger: 3, Selma: 3, Reedley: 3, Kingsburg: 2, Fowler: 1, Kerman: 2 };   // roughly by population
const localCity = rng => rng.w(LOCAL.map(c => [c, LOCAL_W[c.name] || 1]));
const CA_OTHER = Object.values(CITY).filter(c => !c.local && c.region === 'CA');
const US_OTHER = Object.values(CITY).filter(c => c.region !== 'CA');
const FRESNO_STREETS = ['N Blackstone Ave', 'E Shaw Ave', 'W Shaw Ave', 'N Fresno St', 'E Herndon Ave', 'N Cedar Ave', 'E Kings Canyon Rd', 'N Palm Ave', 'E Olive Ave', 'N Van Ness Ave', 'E Ashlan Ave', 'N First St', 'W Bullard Ave', 'N Marks Ave', 'E Ventura Ave', 'S Cherry Ave', 'N Willow Ave', 'E Nees Ave', 'N Maple Ave', 'E Belmont Ave', 'W Herndon Ave', 'N West Ave', 'E McKinley Ave', 'S Elm Ave', 'N Chestnut Ave', 'E Tulare St', 'N Clovis Ave', 'E Barstow Ave', 'W Ashlan Ave', 'N Brawley Ave', 'E Gettysburg Ave', 'N Fowler Ave', 'E Butler Ave', 'N Hughes Ave', 'Sierra Vista Way', 'E Champlain Dr', 'N Armstrong Ave', 'W Nielsen Ave'];
const US_STREETS = ['Oak St', 'Maple Ave', 'Main St', 'Washington Blvd', 'Lincoln Ave', 'Park Ave', 'Cedar Ln', 'Hillcrest Dr', 'Sunset Blvd', 'Lakeview Dr', 'Elm St', 'Pine St', 'Willow Way', 'Riverside Dr', 'Ocean Ave', 'Valley View Rd', 'Meadow Ln', 'Highland Ave', 'Sycamore Ct', 'Magnolia St', '5th Ave', 'Broadway'];
// [org, asn, ip prefixes, weight]
const ISPS = {
  home_ca: [['Comcast Cable Communications, LLC', 'AS7922', ['73', '76', '98', '24'], 5], ['AT&T Internet', 'AS7018', ['99', '107', '162', '45'], 3], ['Charter Communications Inc', 'AS20115', ['47', '71', '96'], 3], ['Frontier Communications', 'AS5650', ['47', '50'], 1]],
  home_local: [['Comcast Cable Communications, LLC', 'AS7922', ['73', '76', '98'], 5], ['AT&T Internet', 'AS7018', ['99', '107', '162'], 4], ['Ponderosa Telephone Co.', null, ['66'], 1], ['Unwired Broadband', null, ['64'], 1], ['Vast Networks', null, ['65'], 1]],
  mobile: [['Verizon Wireless', 'AS22394', ['174', '70', '75'], 3], ['T-Mobile USA, Inc.', 'AS21928', ['172.58', '172.56', '172.59'], 3], ['AT&T Mobility LLC', 'AS20057', ['107', '166'], 2]],
  business: [['AT&T Internet', 'AS7018', ['12', '32', '64'], 3], ['Comcast Cable Communications, LLC', 'AS7922', ['50', '96', '173'], 3], ['Charter Communications Inc', 'AS20115', ['24', '65', '72'], 2], ['Ponderosa Telephone Co.', null, ['66'], 1], ['Unwired Broadband', null, ['64'], 1]],
  home_us: [['Comcast Cable Communications, LLC', 'AS7922', ['73', '98', '24'], 4], ['Cox Communications Inc.', 'AS22773', ['68', '70', '72'], 2], ['Lumen (CenturyLink)', 'AS209', ['65', '71', '75'], 1], ['Verizon Business', 'AS701', ['71', '96', '100'], 2], ['Charter Communications Inc', 'AS20115', ['47', '71', '96'], 2], ['Google Fiber Inc.', 'AS16591', ['136'], 1], ['Optimum Online', 'AS6128', ['24', '67'], 1]]
};
function pickIsp(rng, kind) {
  const [org, asn, prefixes] = rng.w(ISPS[kind].map(x => [x, x[3]]));
  const p = rng.pick(prefixes); const parts = p.split('.').length;
  let ip = p; for (let i = parts; i < 4; i++) ip += '.' + rng.int(i === 3 ? 1 : 0, 254);
  return { isp: org, asn, ip };
}
const DEVICES = [
  { w: 34, device: 'mobile', ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1', screens: ['390x844', '393x852', '430x932', '375x812'], dpr: 3, cores: 6, memory: null, touch: true, platform: 'iPhone', brands: null, mobile: null },
  { w: 6, device: 'mobile', ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/128.0.6613.98 Mobile/15E148 Safari/604.1', screens: ['390x844', '414x896'], dpr: 3, cores: 6, memory: null, touch: true, platform: 'iPhone', brands: null, mobile: null },
  { w: 18, device: 'mobile', ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36', screens: ['412x915', '384x854'], dpr: 2.625, cores: 8, memory: 8, touch: true, platform: 'Android', brands: 'Chromium 128, Google Chrome 128', mobile: true },
  { w: 10, device: 'mobile', ua: 'Mozilla/5.0 (Linux; Android 14; SM-S928U) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Mobile Safari/537.36', screens: ['384x832', '360x780'], dpr: 3, cores: 8, memory: 8, touch: true, platform: 'Android', brands: 'Chromium 127, Google Chrome 127', mobile: true },
  { w: 4, device: 'mobile', ua: 'Mozilla/5.0 (Linux; Android 13; SM-A156U) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36', screens: ['360x800'], dpr: 2, cores: 8, memory: 4, touch: true, platform: 'Android', brands: 'Chromium 121, Samsung Internet 25', mobile: true },
  { w: 14, device: 'desktop', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36', screens: ['1920x1080', '1536x864', '1366x768', '2560x1440'], dpr: 1, cores: 8, memory: 8, touch: false, platform: 'Windows', brands: 'Chromium 128, Google Chrome 128', mobile: false },
  { w: 3, device: 'desktop', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 Edg/128.0.0.0', screens: ['1920x1080', '1536x864'], dpr: 1.25, cores: 12, memory: 8, touch: false, platform: 'Windows', brands: 'Chromium 128, Microsoft Edge 128', mobile: false },
  { w: 5, device: 'desktop', ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15', screens: ['1440x900', '1728x1117', '1512x982'], dpr: 2, cores: 8, memory: null, touch: false, platform: 'MacIntel', brands: null, mobile: null },
  { w: 4, device: 'desktop', ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36', screens: ['1440x900', '1512x982', '2560x1440'], dpr: 2, cores: 10, memory: 8, touch: false, platform: 'macOS', brands: 'Chromium 128, Google Chrome 128', mobile: false },
  { w: 2, device: 'tablet', ua: 'Mozilla/5.0 (iPad; CPU OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1', screens: ['820x1180', '1024x1366'], dpr: 2, cores: 8, memory: null, touch: true, platform: 'iPad', brands: null, mobile: null }
];
const PRODUCT_PAGES = ['/2-5x3-5-photo-magnets'];
const PAGE_OF = { '2.5x3.5': '/2-5x3-5-photo-magnets' };
const TITLES = { '/': `Custom Photo Magnets | 2.5×3.5 Bundles from $4.50 | ${STORE.shortName}`, '/order': `Build Your Bundle | ${STORE.name}`, '/thank-you': `Your Order | ${STORE.name}`, '/2x2-photo-magnets': `2" × 2" Square Photo Magnets | Bundles of 6, 12 & 24 | ${STORE.shortName}`, '/2-5x2-5-photo-magnets': `2.5" × 2.5" Square Photo Magnets | Bundles of 6, 12 & 24 | ${STORE.shortName}`, '/3x3-photo-magnets': `3" × 3" Square Photo Magnets | Bundles of 6, 12 & 24 | ${STORE.shortName}`, '/2x3-photo-magnets': `2" × 3" Rectangle Photo Magnets | Bundles of 6, 12 & 24 | ${STORE.shortName}`, '/2-5x3-5-photo-magnets': `2.5" × 3.5" Rectangle Photo Magnets | Bundles of 6, 12 & 24 | ${STORE.shortName}` };

// ---------------------------------------------------------------- people & businesses
const FIRST_F = ['Maria', 'Jennifer', 'Ashley', 'Emily', 'Jessica', 'Sarah', 'Amanda', 'Melissa', 'Stephanie', 'Nicole', 'Elizabeth', 'Michelle', 'Kimberly', 'Amy', 'Angela', 'Brittany', 'Rachel', 'Lauren', 'Megan', 'Samantha', 'Guadalupe', 'Rosa', 'Ana', 'Carmen', 'Yesenia', 'Mai', 'Pa', 'Kia', 'Nou', 'Xee', 'Priya', 'Harpreet', 'Simran', 'Ani', 'Lucine', 'Grace', 'Hannah', 'Harper', 'Emma', 'Sophia', 'Chloe', 'Isabella', 'Mia', 'Madison', 'Diane', 'Linda', 'Susan', 'Karen', 'Nancy', 'Patricia', 'Barbara', 'Deborah', 'Teresa', 'Alma', 'Leticia'];
const FIRST_M = ['Michael', 'David', 'James', 'John', 'Robert', 'Daniel', 'Chris', 'Matthew', 'Andrew', 'Joshua', 'Ryan', 'Brandon', 'Tyler', 'Kevin', 'Justin', 'Jose', 'Juan', 'Luis', 'Carlos', 'Miguel', 'Jorge', 'Ricardo', 'Pheng', 'Kou', 'Pao', 'Cheng', 'Bee', 'Fue', 'Neng', 'Gurpreet', 'Jaspreet', 'Raj', 'Armen', 'Vahe', 'Ethan', 'Noah', 'Liam', 'Mason', 'Logan', 'Jacob', 'William', 'Thomas', 'Richard', 'Mark', 'Steven', 'Paul', 'Kenneth', 'George', 'Brian', 'Gary', 'Dennis', 'Ramon', 'Oscar', 'Hector'];
const LAST = ['Vang', 'Xiong', 'Yang', 'Lee', 'Thao', 'Her', 'Moua', 'Lor', 'Vue', 'Cha', 'Rodriguez', 'Garcia', 'Hernandez', 'Lopez', 'Martinez', 'Gonzalez', 'Ramirez', 'Torres', 'Flores', 'Rivera', 'Chavez', 'Mendoza', 'Castillo', 'Ortiz', 'Sarkisian', 'Hagopian', 'Kazarian', 'Singh', 'Kaur', 'Gill', 'Sandhu', 'Dhillon', 'Miller', 'Johnson', 'Anderson', 'Thompson', 'Peterson', 'Nelson', 'Carlson', 'Baker', 'Hughes', 'Wright', 'Silva', 'Souza', 'Azevedo', 'Santos', 'Reyes', 'Cruz', 'Tanaka', 'Nakamura', 'Russo', 'Brown', 'Davis', 'Wilson', 'Moore', 'Taylor', 'Clark', 'Lewis', 'Walker', 'Young', 'Allen', 'King', 'Scott', 'Green', 'Adams', 'Nguyen', 'Tran', 'Pham', 'Kim', 'Park'];
const MAIL = [['gmail.com', 55], ['yahoo.com', 12], ['icloud.com', 12], ['outlook.com', 9], ['hotmail.com', 7], ['aol.com', 3], ['comcast.net', 2]];
const GIFT_NOTES = ['Happy birthday Grandma! Love, the kids', 'For Nana\'s fridge ❤️', 'Happy Mother\'s Day, Mom!', 'Congrats on the new house!', 'Miss you Dad — from Portland', 'Baby Mateo\'s first year 🎉', 'Happy anniversary Mom & Dad', 'Thank you for everything, Lola', 'Class of 2026! 🎓', 'Welcome home baby Nou', 'Happy Father\'s Day, Papa', 'Our wedding day — thank you for being there', 'From your favorite grandkids 😉', 'For Abuela, con mucho amor', 'Get well soon, Grandpa Joe', 'Happy retirement, Coach!'];
const IND_NOTES = ['Customer asked for matte finish (default)', 'Reprint — 2 magnets had a scratch', 'Asked to hold shipment until the 15th', 'Wants extra copies next time', 'Address corrected by phone', 'Photo #4 was low-res, customer said print it'];
const BIZ_NOTES = ['Rush — needs them before the home show Saturday', 'Logo replaced with vector file from customer', 'Net-15 invoice per office manager', 'Same art as last order', 'Wants the phone number bigger next run', 'Picked up by field tech', 'Bookkeeper needs PO number on invoice', 'Reorder — pulled last file', 'Asked about calendar magnets for December'];
const REFUND_REASONS = ['Refunded — colors came out darker than expected, reprinting free', 'Refunded — duplicate order', 'Refunded — package lost by carrier', 'Refunded — customer changed their mind before printing'];
const SMS_IN_BIZ = ['Hey can I add 50 more to this order?', 'Got the magnets, they look great. Thanks Magi!', 'Can you rush this? Trade show is Thursday', 'Invoice received, sending Zelle now', 'My office manager will pick up tomorrow am', 'Same file as last time please', 'Do you do 4x6 for our fridge calendars?', 'Picked up, thanks!', 'Can you send a proof before printing?', 'We need another 100 by end of month'];
const SMS_IN_IND = ['Just got them, they look amazing! Thank you!!', 'Are these dishwasher safe lol', 'Did my order go through? I didn\'t get an email', 'Can I change one of the photos?', 'Tracking says delivered but I don\'t see it?', 'Grandma cried. 10/10', 'How strong are the magnets?', 'Can I add a gift note?'];
const SMS_OUT = ['Yes! Reply with how many and I\'ll add it to the same run.', 'Thanks so much — enjoy!', 'On it. It\'ll be ready Wednesday afternoon.', 'Got it, thank you!', 'Sounds good, we\'re here 9–5.', 'Will do — same art, same size.', 'Not yet, but 3.5" is the biggest right now.', 'You\'re welcome!', 'Sure — sending a proof in a few minutes.', 'Yes, replying with a link now.', 'Very strong — they hold a few sheets of paper easily.', 'Absolutely, just reply with the text.'];
const ADMIN_MAILS = [['Checking in on your order {no}', 'Hi {first},\n\nJust checking in — your ' + STORE.shortName + ' order {no} is moving along. Reply here if you have any questions!\n\n— ' + STORE.shortName + ''], ['Quick update on your ' + STORE.shortName + ' order', 'Hi {first},\n\nHeads up: your order {no} is running about a day behind. It\'s in the print queue and will ship as soon as it\'s done. You\'ll get tracking the moment it leaves.\n\nThanks for your patience!\n— ' + STORE.shortName + ''], ['One of your photos needs a look', 'Hi {first},\n\nOne of the photos in order {no} is a bit low resolution and may print soft. Reply with a higher-quality version and we\'ll swap it in before printing. Or reply "print it" and we\'ll go ahead as-is.\n\n— ' + STORE.shortName + ''], ['How did your magnets turn out?', 'Hi {first},\n\nHope the magnets from order {no} are up on the fridge! If you love them, a quick review means the world to a small shop. And if anything\'s off, just reply and we\'ll fix it.\n\n— ' + STORE.shortName + ''], ['Your proof for order {no}', 'Hi {first},\n\nProof attached for order {no} — same layout as last time with the updated phone number. Reply "approved" and we\'ll print today.\n\n— ' + STORE.shortName + '']];
const INQ_BIZ = [['Bulk / business', 'Do you do bulk pricing on business card magnets? We\'d need about 250 with our logo.'], ['Bulk / business', 'We\'re a plumbing company in Clovis — can you print our logo and phone number on magnets for service calls?'], ['Bulk / business', 'Looking for 500 fridge magnets for a home show next month. What\'s the turnaround?'], ['Bulk / business', 'Can you match our brand colors? I can send the vector file.'], ['Order help', 'Do you offer local pickup? We\'re off Shaw and Blackstone.'], ['Bulk / business', 'Our office ordered from you last year — can you pull up the file and reprint 100?'], ['Custom sizes', 'We need calendar magnets for our clients, do you do 3x3 with a calendar layout?'], ['Order help', 'Can we get an invoice instead of paying online? Our bookkeeper needs a PO.']];
const INQ_IND = [['Custom sizes', 'Can I do 4x6 magnets? I only see up to 3.5.'], ['Shipping', 'Do you ship to Canada?'], ['Wedding / event', 'Save-the-dates for 120 guests — can you do a custom design or just photos?'], ['Order help', 'Is there a discount if I order two packs?'], ['Order help', 'My photos are on Google Photos, can I upload from there?'], ['Other', 'Are the magnets strong enough to hold a few papers?'], ['Shipping', 'How long does shipping to Minnesota take?'], ['Order help', 'I ordered the wrong size, can I change it before it prints?']];
const COLORS = ['0f3b52', '1d4ed8', 'b91c1c', '15803d', 'c2410c', '0f766e', '6d28d9', 'a16207', '334155', '0369a1', 'be123c', '78350f', '047857', '4338ca'];
const TRADES = {
  hvac: { label: 'Heating & Air', bundles: [['2.5x3.5', 1]], cadence: [3, 6] },
  plumbing: { label: 'Plumbing & Drain', bundles: [['2.5x3.5', 1]], cadence: [3, 6] },
  roofing: { label: 'Roofing', bundles: [['2.5x3.5', 1]], cadence: [6, 10] },
  electrical: { label: 'Electrical', bundles: [['2.5x3.5', 1]], cadence: [4, 8] },
  landscaping: { label: 'Landscape & Irrigation', bundles: [['2.5x3.5', 1]], cadence: [6, 10] },
  pest: { label: 'Pest Control', bundles: [['2.5x3.5', 1]], cadence: [3, 5] },
  solar: { label: 'Solar & Battery', bundles: [['2.5x3.5', 1]], cadence: [4, 8] },
  auto: { label: 'Auto Repair', bundles: [['2.5x3.5', 1]], cadence: [6, 10] },
  realty: { label: 'Real Estate', bundles: [['2.5x3.5', 1]], cadence: [3, 6] },
  dental: { label: 'Family Dentistry', bundles: [['2.5x3.5', 1]], cadence: [8, 14] },
  insurance: { label: 'Insurance', bundles: [['2.5x3.5', 1]], cadence: [8, 12] },
  pool: { label: 'Pool Service', bundles: [['2.5x3.5', 1]], cadence: [6, 10] },
  garage: { label: 'Garage Doors', bundles: [['2.5x3.5', 1]], cadence: [8, 12] },
  tree: { label: 'Tree Service', bundles: [['2.5x3.5', 1]], cadence: [10, 16] },
  towing: { label: 'Towing & Roadside', bundles: [['2.5x3.5', 1]], cadence: [4, 8] },
  restaurant: { label: 'Restaurant', bundles: [['2.5x3.5', 1]], cadence: [5, 10] },
  gym: { label: 'Fitness', bundles: [['2.5x3.5', 1]], cadence: [8, 14] },
  salon: { label: 'Beauty Studio', bundles: [['2.5x3.5', 1]], cadence: [8, 14] },
  propmgmt: { label: 'Property Management', bundles: [['2.5x3.5', 1]], cadence: [4, 8] },
  carwash: { label: 'Car Wash', bundles: [['2.5x3.5', 1]], cadence: [8, 12] },
  appliance: { label: 'Appliance Repair', bundles: [['2.5x3.5', 1]], cadence: [6, 10] },
  locksmith: { label: 'Locksmith', bundles: [['2.5x3.5', 1]], cadence: [6, 12] },
  water: { label: 'Water Delivery', bundles: [['2.5x3.5', 1]], cadence: [4, 8] },
  tax: { label: 'Tax & Bookkeeping', bundles: [['2.5x3.5', 1]], cadence: [10, 16] },
  chiro: { label: 'Chiropractic', bundles: [['2.5x3.5', 1]], cadence: [8, 14] },
  vet: { label: 'Veterinary', bundles: [['2.5x3.5', 1]], cadence: [8, 14] },
  moving: { label: 'Moving & Storage', bundles: [['2.5x3.5', 1]], cadence: [6, 10] },
  painting: { label: 'Painting & Drywall', bundles: [['2.5x3.5', 1]], cadence: [8, 14] },
  flooring: { label: 'Floors & Tile', bundles: [['2.5x3.5', 1]], cadence: [8, 14] },
  glass: { label: 'Windows & Glass', bundles: [['2.5x3.5', 1]], cadence: [8, 14] },
  fencing: { label: 'Fencing', bundles: [['2.5x3.5', 1]], cadence: [10, 16] },
  concrete: { label: 'Concrete', bundles: [['2.5x3.5', 1]], cadence: [10, 16] },
  septic: { label: 'Septic & Well', bundles: [['2.5x3.5', 1]], cadence: [8, 14] },
  ag: { label: 'Ag Supply', bundles: [['2.5x3.5', 1]], cadence: [6, 12] },
  church: { label: 'Community Church', bundles: [['2.5x3.5', 1]], cadence: [12, 20] },
  school: { label: 'PTA', bundles: [['2.5x3.5', 1]], cadence: [10, 18] },
  photographer: { label: 'Photography', bundles: [['2.5x3.5', 1]], cadence: [2, 5] },
  venue: { label: 'Events & Weddings', bundles: [['2.5x3.5', 1]], cadence: [6, 12] }
};
// [name, trade, city, contact first, contact last, size]
const ACCOUNTS = [
  ['Valley Comfort Heating & Air', 'hvac', 'Fresno', 'Ray', 'Sandhu', 'large'], ['Central Valley Air Pros', 'hvac', 'Clovis', 'Derek', 'Nelson', 'large'], ['Sierra Breeze HVAC', 'hvac', 'Fresno', 'Marco', 'Castillo', 'mid'], ['Xiong Heating & Cooling', 'hvac', 'Fresno', 'Kou', 'Xiong', 'mid'], ['Bulldog Air Conditioning', 'hvac', 'Fresno', 'Travis', 'Peterson', 'large'], ['Madera Climate Control', 'hvac', 'Madera', 'Eddie', 'Flores', 'mid'],
  ['Central Cal Plumbing', 'plumbing', 'Fresno', 'Joe', 'Silva', 'large'], ['Garcia Bros Plumbing', 'plumbing', 'Fresno', 'Ruben', 'Garcia', 'mid'], ['Clovis Rooter & Drain', 'plumbing', 'Clovis', 'Kyle', 'Anderson', 'mid'], ['Kings Canyon Plumbing', 'plumbing', 'Sanger', 'Hector', 'Mendoza', 'small'], ['Rapid Flow Plumbing', 'plumbing', 'Fresno', 'Pao', 'Vang', 'mid'],
  ['Sierra Roofing Co.', 'roofing', 'Fresno', 'Dan', 'Carlson', 'mid'], ['Valley Shield Roofing', 'roofing', 'Clovis', 'Armen', 'Sarkisian', 'mid'], ['Hernandez Roofing', 'roofing', 'Selma', 'Luis', 'Hernandez', 'small'],
  ['Vang Electric', 'electrical', 'Fresno', 'Pao', 'Vang', 'mid'], ['Shaw Avenue Electric', 'electrical', 'Fresno', 'Brian', 'Hughes', 'mid'], ["Amp'd Electrical Services", 'electrical', 'Clovis', 'Jesse', 'Ramirez', 'small'],
  ['Vue Bros Landscaping', 'landscaping', 'Fresno', 'Neng', 'Vue', 'small'], ['GreenScape Fresno', 'landscaping', 'Fresno', 'Miguel', 'Torres', 'mid'], ['Sandhu Irrigation & Landscape', 'landscaping', 'Kerman', 'Gurpreet', 'Sandhu', 'small'],
  ['Sunbelt Pest Control', 'pest', 'Fresno', 'Chris', 'Baker', 'large'], ['Valley Guard Termite & Pest', 'pest', 'Clovis', 'Ana', 'Lopez', 'large'],
  ['SunCentral Solar', 'solar', 'Fresno', 'Priya', 'Gill', 'large'], ['Fresno Solar Works', 'solar', 'Fresno', 'Matt', 'Thompson', 'mid'], ['Valley Sun Energy', 'solar', 'Madera', 'Carlos', 'Rivera', 'mid'],
  ['Tower District Auto Care', 'auto', 'Fresno', 'Vahe', 'Hagopian', 'mid'], ['Blackstone Tire & Brake', 'auto', 'Fresno', 'Jorge', 'Martinez', 'mid'], ['Herndon Auto Body', 'auto', 'Clovis', 'Steve', 'Miller', 'small'],
  ['Blackstone Realty Group', 'realty', 'Fresno', 'Lucine', 'Kazarian', 'mid'], ['Kaur & Associates Real Estate', 'realty', 'Fresno', 'Harpreet', 'Kaur', 'mid'], ['Clovis Home Team', 'realty', 'Clovis', 'Megan', 'Wright', 'mid'], ['Fig Garden Properties', 'realty', 'Fresno', 'Diane', 'Johnson', 'small'], ['Sierra Foothills Realty', 'realty', 'Sanger', 'Mai', 'Her', 'small'],
  ['Fig Garden Dental', 'dental', 'Fresno', 'Grace', 'Tanaka', 'small'], ['Clovis Family Dentistry', 'dental', 'Clovis', 'Nicole', 'Santos', 'small'],
  ['Moua Insurance Agency', 'insurance', 'Fresno', 'Kia', 'Moua', 'mid'], ['Valley Farm & Auto Insurance', 'insurance', 'Reedley', 'Tom', 'Azevedo', 'mid'],
  ['Kingsburg Pool Service', 'pool', 'Kingsburg', 'Erik', 'Nelson', 'small'], ['Clovis Garage Door Co.', 'garage', 'Clovis', 'Rick', 'Boghosian', 'small'], ['Valley Oak Tree Service', 'tree', 'Fresno', 'Sam', 'Chavez', 'small'], ['Bulldog Towing & Roadside', 'towing', 'Fresno', 'Fue', 'Lee', 'mid'],
  ['Taqueria El Premio', 'restaurant', 'Fresno', 'Rosa', 'Gonzalez', 'mid'], ['Pho 559', 'restaurant', 'Fresno', 'Cheng', 'Thao', 'mid'], ['Sequoia Brewing Co.', 'restaurant', 'Fresno', 'Andrew', 'Nakamura', 'mid'],
  ['Fresno Strength Co.', 'gym', 'Fresno', 'Tyler', 'Reyes', 'small'], ['Luxe Lash & Brow Studio', 'salon', 'Fresno', 'Yesenia', 'Ortiz', 'small'], ['Riverpark Property Management', 'propmgmt', 'Fresno', 'Karen', 'Dhillon', 'mid'], ['Shine Time Car Wash', 'carwash', 'Clovis', 'Raj', 'Dhillon', 'mid'],
  ['Ashlan Appliance Repair', 'appliance', 'Fresno', 'Bee', 'Lor', 'small'], ['Lock Pros Fresno', 'locksmith', 'Fresno', 'Ricardo', 'Cruz', 'small'], ['Sierra Springs Water Delivery', 'water', 'Fresno', 'Paul', 'Souza', 'mid'], ['Thao Tax & Bookkeeping', 'tax', 'Fresno', 'Nou', 'Thao', 'small'],
  ['Herndon Chiropractic', 'chiro', 'Fresno', 'Amy', 'Carlson', 'small'], ['Woodward Park Veterinary', 'vet', 'Fresno', 'Simran', 'Gill', 'small'], ['Central Valley Movers', 'moving', 'Fresno', 'Juan', 'Rodriguez', 'mid'], ['Lopez Painting & Drywall', 'painting', 'Fowler', 'Daniel', 'Lopez', 'small'],
  ['Valley Floors & Tile', 'flooring', 'Fresno', 'Ani', 'Sarkisian', 'small'], ['Clear View Windows & Glass', 'glass', 'Fresno', 'Kevin', 'Anderson', 'small'], ['Sanger Fence Co.', 'fencing', 'Sanger', 'Jose', 'Ramirez', 'small'], ['Ramirez Concrete', 'concrete', 'Selma', 'Ricardo', 'Ramirez', 'small'], ['Madera Well & Pump', 'septic', 'Madera', 'Gary', 'Peterson', 'small'],
  ['Kerman Ag Supply', 'ag', 'Kerman', 'Jaspreet', 'Singh', 'mid'], ['Reedley Orchard Services', 'ag', 'Reedley', 'Mark', 'Tanaka', 'mid'], ['New Hope Community Church', 'church', 'Fresno', 'Xai', 'Yang', 'small'], ['Sierra Vista Elementary PTA', 'school', 'Clovis', 'Jennifer', 'Baker', 'small'], ['Lily Moua Photography', 'photographer', 'Fresno', 'Lily', 'Moua', 'mid'], ['Vineyard Estates Events', 'venue', 'Madera', 'Isabella', 'Silva', 'small']
];
const ONEOFF_KINDS = [['Landscaping', 'Landscape & Irrigation'], ['Plumbing', 'Plumbing & Drain'], ['Roofing', 'Roofing'], ['Electric', 'Electrical'], ['Painting', 'Painting'], ['Trucking', 'Trucking'], ['Tile & Stone', 'Tile & Stone'], ['Cleaning', 'House Cleaning'], ['Handyman', 'Handyman Services'], ['Mobile Detailing', 'Auto Detailing'], ['Tacos', 'Taqueria'], ['Bakery', 'Bakery'], ['Boutique', 'Boutique'], ['Daycare', 'Child Care'], ['Tutoring', 'Tutoring'], ['Photography', 'Photography'], ['Notary', 'Mobile Notary'], ['Bail Bonds', 'Bail Bonds'], ['Smog Check', 'Smog & Repair'], ['Tires', 'Tire Shop'], ['Welding', 'Welding & Fabrication'], ['Pool Care', 'Pool Service'], ['Lawn Care', 'Lawn Care'], ['Hauling', 'Junk Hauling'], ['Concrete', 'Concrete'], ['Fencing', 'Fencing'], ['Drywall', 'Drywall'], ['Cabinets', 'Custom Cabinets'], ['Catering', 'Catering'], ['Food Truck', 'Food Truck'], ['Barbershop', 'Barbershop'], ['Nails', 'Nail Salon'], ['Yoga', 'Yoga Studio'], ['Martial Arts', 'Martial Arts'], ['Dance Studio', 'Dance Studio'], ['Music Lessons', 'Music Lessons'], ['Pet Grooming', 'Pet Grooming'], ['Dog Training', 'Dog Training'], ['Realty', 'Real Estate'], ['Mortgage', 'Home Loans'], ['Insurance', 'Insurance'], ['Tax Service', 'Tax Preparation'], ['Little League', 'Youth Baseball'], ['Dairy', 'Dairy Farm'], ['Farms', 'Family Farm'], ['Pumping', 'Septic Pumping'], ['Auto Glass', 'Auto Glass'], ['Signs', 'Signs & Banners'], ['Screen Printing', 'Apparel']];
const QTY_MIX = { small: [[50, 55], [100, 35], [150, 10]], mid: [[50, 20], [100, 45], [150, 15], [250, 20]], large: [[100, 30], [150, 15], [250, 35], [500, 17], [1000, 3]] };
const BULK = { 50: 0.85, 100: 0.72, 150: 0.66, 250: 0.58, 500: 0.48, 1000: 0.42 };
const slug = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);

function bulkQuote(key, qty) {
  const b = getBundle(key), t = b.tiers[b.tiers.length - 1];
  const per = Math.round(t.cents / t.qty * (BULK[qty] || 0.72));
  return { bundle: b, subtotal_cents: per * qty, shipping_cents: 0, total_cents: per * qty };
}
function makeAccount(row, i) {
  const [name, trade, city, first, last, size] = row;
  const rng = R('acct:' + name), c = CITY[city], t = TRADES[trade];
  const domain = slug(name).slice(0, 28) + '.com';
  return { key: 'acct' + i, name, trade, label: t.label, bundles: t.bundles, cadence: t.cadence, size, city: c, local: true, contact: `${first} ${last}`, first, email: `${slug(first)}@${domain}`, phone: `+1559555${String(100 + i + 1).padStart(4, '0')}`,
    address1: `${rng.int(100, 7999)} ${rng.pick(FRESNO_STREETS)}`, address2: rng.chance(0.3) ? `Suite ${rng.int(100, 320)}` : null, zip: rng.pick(c.zips), color: COLORS[i % COLORS.length], vid: 'mkb' + hash('vid:' + name).toString(36), ip: pickIsp(rng, 'business') };
}
function makeOneOff(rng, i) {
  const [noun, label] = rng.pick(ONEOFF_KINDS), last = rng.pick(LAST), male = rng.chance(0.6), first = rng.pick(male ? FIRST_M : FIRST_F);
  const c = rng.w([[localCity(rng), 80], [rng.pick([CITY.Visalia, CITY.Hanford, CITY.Merced, CITY.Tulare, CITY.Bakersfield]), 20]]);
  const name = rng.w([[`${last}${rng.chance(0.5) ? "'s" : ''} ${noun}`, 5], [`${c.name} ${noun}`, 2], [`${last} & Sons ${noun}`, 1], [`${last} Family ${noun}`, 1]]);
  const domain = slug(name).slice(0, 24) + '.com';
  return { key: 'one' + i, name, label, bundles: [['2.5x3.5', 1]], size: 'small', city: c, local: !!c.local, contact: `${first} ${last}`, first, email: rng.chance(0.5) ? `${slug(first)}@${domain}` : `${slug(first)}.${slug(last)}${rng.int(1, 99)}@${rng.w(MAIL)}`, phone: `+1559555${rng.digits(4)}`,
    address1: `${rng.int(100, 7999)} ${c.local ? rng.pick(FRESNO_STREETS) : rng.pick(US_STREETS)}`, address2: null, zip: rng.pick(c.zips), color: rng.pick(COLORS), vid: 'mk' + rng.id(12), ip: pickIsp(rng, rng.chance(0.6) ? 'business' : 'home_local') };
}
function makePerson(rng, mix = [['local', 40], ['ca', 35], ['us', 25]]) {
  const where = rng.w(mix), c = where === 'local' ? localCity(rng) : where === 'ca' ? rng.pick(CA_OTHER) : rng.pick(US_OTHER);
  const male = rng.chance(0.42), first = rng.pick(male ? FIRST_M : FIRST_F), last = rng.pick(LAST);
  const handle = rng.w([[`${slug(first)}.${slug(last)}${rng.int(1, 99)}`, 4], [`${first[0].toLowerCase()}${slug(last)}${rng.int(1, 999)}`, 3], [`${slug(first)}${slug(last)}${rng.int(70, 99)}`, 2], [`${slug(first)}_${slug(last)}`, 1]]);
  return { name: `${first} ${last}`, first, email: `${handle}@${rng.w(MAIL)}`, phone: rng.chance(0.78) ? `+1${rng.pick(c.area)}555${rng.digits(4)}` : null, city: c, local: !!c.local,
    address1: `${rng.int(100, 9999)} ${c.local ? rng.pick(FRESNO_STREETS) : rng.pick(US_STREETS)}`, address2: rng.chance(0.15) ? rng.pick(['Apt 4B', 'Unit 12', '#203', 'Apt 7', 'Unit B']) : null, zip: rng.pick(c.zips) };
}

// ---------------------------------------------------------------- attribution
const T = (source, medium, campaign, referrer, landing, extra = {}) => ({ source, medium, campaign, referrer, landing, tagged: true, gclid: null, fbclid: null, ttclid: null, ...extra });
const direct = landing => ({ source: '(direct)', medium: '(none)', campaign: null, referrer: null, landing, tagged: false, gclid: null, fbclid: null, ttclid: null });
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
function touchOf(rng, kind, idx, year) {
  const gclid = () => ({ gclid: 'Cj0KCQjw' + rng.chars(52, ALNUM) }), fbclid = () => ({ fbclid: 'IwAR' + rng.chars(40, ALNUM) }), ttclid = () => ({ ttclid: rng.hex(40) });
  const product = rng.pick(PRODUCT_PAGES), G = 'https://www.google.com/', FB = 'https://www.facebook.com/', IG = 'https://www.instagram.com/';
  const mothers = idx >= doy(year, 4, 20) && idx <= doy(year, 5, 10), wedding = idx >= doy(year, 2, 1) && idx <= doy(year, 6, 30), tok = idx >= doy(year, 6, 1) && idx <= doy(year, 8, 31), printshop = idx >= doy(year, 3, 1);
  const pool = {
    biz_first: [[() => T('google', 'cpc', 'business-card-magnets', G, rng.chance(0.6) ? '/2-5x3-5-photo-magnets' : '/', gclid()), 28], [() => T('google', 'organic', null, G, rng.chance(0.5) ? '/' : product), 22], [() => T('facebook', 'paid_social', 'fresno-local-business', FB, '/', fbclid()), 12], [() => T('fresnochamber.com', 'referral', null, 'https://fresnochamber.com/member-directory/', '/'), 5], [() => T('yelp.com', 'referral', null, 'https://www.yelp.com/biz/magis-photo-magnets-fresno', '/'), 5], [() => T('nextdoor.com', 'referral', null, 'https://nextdoor.com/', '/'), 3], [() => direct('/'), 20], [() => printshop ? T('google', 'cpc', 'fresno-print-shop', G, '/', gclid()) : direct('/'), 5]],
    biz_reorder: [[() => T('email', 'newsletter', 'reorder-reminder', null, '/order'), 40], [() => direct(rng.chance(0.6) ? '/order' : '/'), 50], [() => T('google', 'organic', null, G, '/'), 10]],
    ind: [[() => T('facebook', 'paid_social', mothers && rng.chance(0.7) ? 'mothers-day-magnets' : 'grandparents-gift', FB, '/', fbclid()), 20], [() => T('instagram', 'social', null, IG, rng.chance(0.5) ? '/' : product), 10], [() => wedding ? T('instagram', 'paid_social', 'wedding-save-the-dates', IG, '/2-5x3-5-photo-magnets', fbclid()) : T('instagram', 'social', null, IG, '/'), 4], [() => T('google', 'organic', null, G, rng.chance(0.4) ? '/' : product), 22], [() => T('google', 'cpc', 'photo-magnets-search', G, rng.chance(0.5) ? '/' : product, gclid()), 12], [() => T('tiktok', 'social', null, 'https://www.tiktok.com/', '/'), 6], [() => tok ? T('tiktok', 'paid_social', 'fridge-tok', 'https://www.tiktok.com/', '/', ttclid()) : T('tiktok', 'social', null, 'https://www.tiktok.com/', '/'), 3], [() => direct('/'), 15], [() => rng.w([[T('pinterest.com', 'referral', null, 'https://www.pinterest.com/', product), 3], [T('reddit.com', 'referral', null, 'https://www.reddit.com/r/fresno/', '/'), 1], [T('yelp.com', 'referral', null, 'https://www.yelp.com/biz/magis-photo-magnets-fresno', '/'), 2]]), 5], [() => T('facebook', 'social', null, FB, '/'), 3]],
    browse: [[() => T('google', 'organic', null, G, rng.chance(0.4) ? '/' : product), 28], [() => T('google', 'cpc', 'photo-magnets-search', G, product, gclid()), 10], [() => T('google', 'cpc', 'business-card-magnets', G, '/2-5x3-5-photo-magnets', gclid()), 8], [() => T('facebook', 'paid_social', mothers && rng.chance(0.7) ? 'mothers-day-magnets' : 'grandparents-gift', FB, '/', fbclid()), 12], [() => T('facebook', 'paid_social', 'fresno-local-business', FB, '/', fbclid()), 5], [() => T('instagram', wedding && rng.chance(0.3) ? 'paid_social' : 'social', wedding && rng.chance(0.3) ? 'wedding-save-the-dates' : null, IG, '/'), 8], [() => tok ? T('tiktok', 'paid_social', 'fridge-tok', 'https://www.tiktok.com/', '/', ttclid()) : T('tiktok', 'social', null, 'https://www.tiktok.com/', '/'), 5], [() => direct(rng.chance(0.8) ? '/' : '/order'), 14], [() => rng.pick([T('yelp.com', 'referral', null, 'https://www.yelp.com/biz/magis-photo-magnets-fresno', '/'), T('nextdoor.com', 'referral', null, 'https://nextdoor.com/', '/'), T('pinterest.com', 'referral', null, 'https://www.pinterest.com/', product), T('reddit.com', 'referral', null, 'https://www.reddit.com/r/fresno/', '/'), T('fresnochamber.com', 'referral', null, 'https://fresnochamber.com/member-directory/', '/')]), 6], [() => T('bing', 'organic', null, 'https://www.bing.com/', '/'), 2], [() => printshop ? T('google', 'cpc', 'fresno-print-shop', G, '/', gclid()) : direct('/'), 3]]
  };
  return rng.w(pool[kind])();
}
// Daily ad spend per campaign (utm_campaign on orders must match these names for the Marketing tab to join them)
const CAMPAIGNS = [
  { platform: 'meta', name: 'grandparents-gift', daily: 14, cpc: 0.55, ctr: 0.014 },
  { platform: 'meta', name: 'fresno-local-business', daily: 11, cpc: 0.7, ctr: 0.011, weekdays: true },
  { platform: 'meta', name: 'mothers-day-magnets', daily: 22, cpc: 0.5, ctr: 0.018, from: [4, 18], to: [5, 10] },
  { platform: 'meta', name: 'wedding-save-the-dates', daily: 6, cpc: 0.62, ctr: 0.012, from: [2, 1], to: [6, 30] },
  { platform: 'google', name: 'business-card-magnets', daily: 19, cpc: 1.4, ctr: 0.045, weekdays: true },
  { platform: 'google', name: 'photo-magnets-search', daily: 9, cpc: 0.85, ctr: 0.04 },
  { platform: 'google', name: 'fresno-print-shop', daily: 6, cpc: 1.1, ctr: 0.05, from: [3, 1] },
  { platform: 'tiktok', name: 'fridge-tok', daily: 5, cpc: 0.3, ctr: 0.009, from: [6, 1], to: [8, 31] }
];

// ---------------------------------------------------------------- statements
const S = (out, sql, args) => out.push({ sql, args: args.map(a => a === undefined ? null : a instanceof Date ? ts(a) : typeof a === 'boolean' ? (a ? 1 : 0) : a) });
async function flush(out) { for (let i = 0; i < out.length; i += BATCH) await client.batch(out.slice(i, i + BATCH), 'write'); out.length = 0; }
function outboxRow(out, m) {
  const failed = !!m.failed;
  S(out, `INSERT INTO outbox (created_at, channel, to_addr, from_addr, subject, body, html, status, error, sent_at, attempts, direction, kind, read, order_id, mock) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    [m.at, m.channel, m.to, m.from ?? (m.channel === 'sms' ? SMS_FROM : EMAIL_FROM), m.subject || null, m.body, m.status || (failed ? 'failed' : 'sent'), m.error || null, failed ? null : m.at, failed ? 5 : (m.direction === 'in' ? 0 : 1), m.direction || 'out', m.kind || 'auto', m.read ?? 1, m.order_id || null]);
}

// ---------------------------------------------------------------- visitors & sessions
function makeVisitor(rng, { city, biz = false, email = null, name = null, ipKind = null, ip = null, vid = null }) {
  const prof = rng.w(DEVICES.map(d => [d, d.device === 'desktop' && biz ? d.w * 3 : d.w]));
  const isp = ip || pickIsp(rng, ipKind || (prof.device === 'mobile' ? 'mobile' : city.local ? 'home_local' : city.region === 'CA' ? 'home_ca' : 'home_us'));
  const screen = rng.pick(prof.screens), [sw, sh] = screen.split('x').map(Number);
  const lang = city.local ? rng.w([['en-US', 82], ['es-US', 12], ['es-MX', 3], ['en-US', 3]]) : rng.w([['en-US', 92], ['es-US', 5], ['en-GB', 1], ['zh-CN', 1], ['vi-VN', 1]]);
  const hints = { lang, langs: lang.startsWith('es') ? `${lang},es,en-US,en` : 'en-US,en', tz: city.tz, screen, viewport: prof.device === 'mobile' ? `${sw}x${sh - rng.int(150, 200)}` : `${sw - rng.int(0, 17)}x${sh - rng.int(120, 170)}`, depth: 24, dpr: prof.dpr, cores: prof.cores, memory: prof.memory, touch: prof.touch, platform: prof.platform, brands: prof.brands, mobile: prof.mobile, net: '4g', downlink: rng.pick([1.5, 4.2, 6.5, 8.8, 10]), dnt: false, cookies: true };
  for (const k of Object.keys(hints)) if (hints[k] == null) delete hints[k];
  const { browser, os } = parseUA(prof.ua);
  return { vid: vid || 'mk' + rng.id(12), prof, browser, os, ip: isp.ip, first_ip: isp.ip, isp: isp.isp, asn: isp.asn, city, lat: +(city.lat + (rng() - 0.5) * 0.06).toFixed(4), lng: +(city.lng + (rng() - 0.5) * 0.06).toFixed(4), hints, lang, screen, email, name, fingerprint: rng.hex(32), checkouts: 0, sessions: [], lastTagged: null };
}
function effectiveTouch(v, touch) { if (touch.tagged) { v.lastTagged = touch; return touch; } return v.lastTagged || v.firstTouch || touch; }
function pushSession(v, s) { if (!v.firstTouch) v.firstTouch = s.rawTouch; v.sessions.push(s); v.sessions.sort((a, b) => a.start - b.start); return s; }
// A look-around session: landing page, maybe a product page and the builder, maybe part of the funnel.
function browseSession(v, rng, start, touch, biz = false) {
  const t = effectiveTouch(v, touch), ev = [];
  let at = start;
  const pages = [touch.landing || '/'];
  const depth = biz ? rng.w([[1, 2], [2, 4], [3, 4]]) : rng.w([[1, 5], [2, 3], [3, 2], [4, 1]]);
  for (let i = 1; i < depth; i++) { const n = rng.w([['/order', 4], [rng.pick(PRODUCT_PAGES), 4], ['/', 1]]); if (n !== pages[pages.length - 1]) pages.push(n); }
  for (const page of pages) {
    const view = at; ev.push({ at, name: 'page_view', page, props: { title: TITLES[page] } });
    if (page === '/order') {
      at = addSec(at, 2); ev.push({ at, name: 'builder_view', page });
      if (rng.chance(0.6)) { const bundle = rng.pick(Object.keys(PAGE_OF)); at = addSec(at, rng.int(10, 60)); ev.push({ at, name: 'size_selected', page, props: { bundle } });
        if (rng.chance(0.55)) { const qty = rng.pick([6, 12, 24]); at = addSec(at, rng.int(5, 30)); ev.push({ at, name: 'pack_selected', page, props: { bundle, qty } });
          if (rng.chance(0.45)) { at = addSec(at, rng.int(40, 240)); ev.push({ at, name: 'photos_added', page, props: { count: rng.int(1, qty) } });
            if (rng.chance(0.3)) { const q = quote(bundle, qty); at = addSec(at, rng.int(30, 120)); ev.push({ at, name: 'checkout_started', page, props: { bundle, qty, total_cents: q.total_cents } }); v.checkouts++; } } } }
    }
    const secs = Math.max(3, Math.round((at - view) / 1000) + rng.int(4, page === '/' ? 120 : 70));
    at = addSec(view, secs); ev.push({ at, name: 'page_leave', page, props: { seconds: secs, scroll: rng.int(20, 100) } });
    at = addSec(at, rng.int(1, 4));
  }
  return pushSession(v, { sid: rng.id(14), start, end: at, touch: t, rawTouch: touch, events: ev });
}
// The session in which an order was placed: landing → builder → size → pack → photos → pay → (PayPal) → thank-you.
function orderSession(v, o, rng, touch) {
  const t = effectiveTouch(v, touch), ev = [];
  const g = { landing: rng.int(20, 90), order: rng.int(60, 240), size: rng.int(15, 60), pack: rng.int(5, 30), photos: o.biz ? rng.int(40, 120) : rng.int(90, 420), checkout: rng.int(30, 120) };
  const start = addSec(o.created_at, -(g.landing + g.order + g.size + g.pack + g.photos + g.checkout + 6));
  const landing = touch.landing || '/';
  let at = start;
  ev.push({ at, name: 'page_view', page: landing, props: { title: TITLES[landing] } });
  if (landing !== '/order') { at = addSec(at, g.landing); ev.push({ at, name: 'page_leave', page: landing, props: { seconds: g.landing, scroll: rng.int(40, 100) } }); at = addSec(at, 2); ev.push({ at, name: 'page_view', page: '/order', props: { title: TITLES['/order'] } }); }
  const orderView = at;
  at = addSec(at, 2); ev.push({ at, name: 'builder_view', page: '/order' });
  at = addSec(at, g.order); ev.push({ at, name: 'size_selected', page: '/order', props: { bundle: o.bundle_key } });
  at = addSec(at, g.size); ev.push({ at, name: 'pack_selected', page: '/order', props: { bundle: o.bundle_key, qty: o.qty } });
  at = addSec(at, g.pack); ev.push({ at, name: 'photos_added', page: '/order', props: { count: o.biz ? 1 : o.qty } });
  at = addSec(at, g.photos); ev.push({ at, name: 'checkout_started', page: '/order', props: { bundle: o.bundle_key, qty: o.qty, total_cents: o.total_cents } }); v.checkouts++;
  at = o.created_at; ev.push({ at, name: 'page_leave', page: '/order', props: { seconds: Math.round((at - orderView) / 1000), scroll: 100 } });
  if (o.t.paid) {
    at = addSec(o.t.paid, 4); ev.push({ at, name: 'page_view', page: '/thank-you', props: { title: TITLES['/thank-you'] } });
    const secs = rng.int(15, 90); at = addSec(at, secs); ev.push({ at, name: 'page_leave', page: '/thank-you', props: { seconds: secs, scroll: rng.int(50, 100) } });
  }
  const s = pushSession(v, { sid: rng.id(14), start, end: at, touch: t, rawTouch: touch, events: ev, order: o });
  o.vid = v.vid; o.session_id = s.sid; o.device = v.prof.device; o.ip = v.ip;
  o.utm_source = t.source; o.utm_medium = t.medium; o.utm_campaign = t.campaign; o.gclid = t.gclid || v.firstTouch.gclid; o.fbclid = t.fbclid || v.firstTouch.fbclid; o.ttclid = t.ttclid || v.firstTouch.ttclid;
  o.first_source = v.firstTouch.source; o.first_medium = v.firstTouch.medium; o.first_campaign = v.firstTouch.campaign; o.landing_page = v.firstTouch.landing || t.landing; o.referrer = v.firstTouch.referrer || t.referrer;
  return s;
}
function visitorRows(out, v) {
  if (!v.sessions.length) return;
  const first = v.sessions[0], last = v.sessions[v.sessions.length - 1], ft = v.firstTouch, lt = last.touch;
  let pv = 0, lastPage = null, lastSeen = first.start;
  for (const s of v.sessions) for (const e of s.events) { if (e.name === 'page_view') { pv++; lastPage = e.page; } if (e.at > lastSeen) lastSeen = e.at; }
  S(out, `INSERT INTO visitors (vid, created_at, last_seen_at, sessions, last_session, device, first_source, first_medium, first_campaign, first_term, first_content, first_referrer, first_landing, last_source, last_medium, last_campaign, last_term, last_content, last_referrer, last_landing, gclid, fbclid, ttclid, ip, country, region, city, ua, browser, os, email, name, page_views, last_page, first_ip, latitude, longitude, timezone, language, screen, hints, isp, asn, fingerprint, checkouts, relinks, mock)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT(vid) DO UPDATE SET last_seen_at = MAX(visitors.last_seen_at, excluded.last_seen_at), sessions = visitors.sessions + excluded.sessions, page_views = visitors.page_views + excluded.page_views, checkouts = visitors.checkouts + excluded.checkouts,
      last_session = excluded.last_session, last_source = excluded.last_source, last_medium = excluded.last_medium, last_campaign = excluded.last_campaign, last_referrer = excluded.last_referrer, last_landing = excluded.last_landing,
      last_page = COALESCE(excluded.last_page, visitors.last_page), ip = excluded.ip, email = COALESCE(visitors.email, excluded.email), name = COALESCE(visitors.name, excluded.name)`,
    [v.vid, first.start, lastSeen, v.sessions.length, last.sid, v.prof.device, ft.source, ft.medium, ft.campaign, null, null, ft.referrer, ft.landing, lt.source, lt.medium, lt.campaign, null, null, lt.referrer, lt.landing, lt.gclid || ft.gclid, lt.fbclid || ft.fbclid, lt.ttclid || ft.ttclid,
     v.ip, 'US', v.city.region, v.city.name, v.prof.ua, v.browser, v.os, v.email, v.name, pv, lastPage, v.first_ip, v.lat, v.lng, v.city.tz, v.lang, v.screen, JSON.stringify(v.hints), v.isp, v.asn, v.fingerprint, v.checkouts, 0]);
  S(out, `INSERT OR IGNORE INTO ip_info (ip, fetched_at, org, asn, city, region, country, loc, timezone, hostname, mock) VALUES (?, ?, ?, ?, ?, ?, 'US', ?, ?, NULL, 1)`, [v.ip, first.start, v.isp, v.asn, v.city.name, v.city.region, `${v.lat},${v.lng}`, v.city.tz]);
  for (const s of v.sessions) for (const e of s.events) {
    const oid = e.name === 'order_created' || e.name === 'order_paid' ? (s.order && s.order.id) : null;
    S(out, `INSERT INTO events (created_at, vid, session_id, name, page, props, source, medium, campaign, device, order_id, ip, mock) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`, [e.at, v.vid, s.sid, e.name, e.page, e.props ? JSON.stringify(e.props) : null, s.touch.source, s.touch.medium, s.touch.campaign, v.prof.device, oid, v.ip]);
  }
}

// ---------------------------------------------------------------- orders
function feeFor(o) { return o.via === 'paypal' ? Math.round(o.total_cents * 0.0349 + 49) : o.via === 'card' ? Math.round(o.total_cents * 0.026 + 10) : 0; }
function shipCostFor(o, rng) { const q = o.qty; const base = q <= 24 ? rng.int(415, 560) : q <= 100 ? rng.int(840, 995) : q <= 250 ? rng.int(1250, 1600) : q <= 500 ? rng.int(2100, 2800) : rng.int(3800, 4500); return o.carrier === 'UPS' ? Math.round(base * 1.25) : o.carrier === 'FedEx' ? Math.round(base * 1.3) : base; }
function trackingFor(carrier, rng) { return carrier === 'USPS' ? '9400' + rng.digits(18) : carrier === 'UPS' ? '1Z' + rng.upper(16) : rng.digits(12); }
function logoUrl(base, b, bundle) { return `${base}/api/public/mock-logo.svg?n=${encodeURIComponent(b.name)}&t=${encodeURIComponent(b.label)}&c=${b.color}&p=${b.phone.slice(-10)}&s=${encodeURIComponent(b.city.name + ', CA')}&r=${bundle.shape === 'rectangle' ? 'card' : 'sq'}`; }

// The order as it will sit in the `orders` table, plus mock-only helpers (t = planned timeline, biz, via, pickup…).
function baseOrder(rng, cust, key, qty, q, { biz = null, web, via, source, at }) {
  const bundle = q.bundle;
  return { id: null, order_no: null, token: rng.hex(24), created_at: at, updated_at: at, status: 'awaiting_payment', payment_status: 'unpaid',
    name: cust.name, email: cust.email, phone: cust.phone, address1: cust.address1, address2: cust.address2, city: cust.city.name, state: cust.city.region, zip: cust.zip, country: 'US',
    bundle_key: key, bundle_name: bundle.name, qty, subtotal_cents: q.subtotal_cents, shipping_cents: q.shipping_cents, total_cents: q.total_cents,
    paypal_order_id: null, paypal_capture_id: null, paid_at: null, carrier: null, tracking_number: null, shipped_at: null, gift_note: null, notes: null, source,
    utm_source: null, utm_medium: null, utm_campaign: null, utm_term: null, utm_content: null, gclid: null, fbclid: null, ttclid: null, first_source: null, first_medium: null, first_campaign: null, landing_page: null, referrer: null, device: null, vid: null, session_id: null,
    cogs_cents: null, fee_cents: null, ship_cost_cents: null, inventory_deducted: 0, payment_reminder_sent: 0,
    biz, web, via, pickup: false, local: !!cust.local, t: {}, counted: false, bundle };
}
function makeBusinessOrder(b, rng, at, { first = false } = {}) {
  const qty = rng.w(QTY_MIX[b.size]), key = rng.w(b.bundles), q = bulkQuote(key, qty);
  const web = rng.chance(first ? 0.65 : 0.5);
  const o = baseOrder(rng, { name: b.contact, email: b.email, phone: b.phone, address1: b.address1, address2: b.address2, city: b.city, zip: b.zip, local: b.local }, key, qty, q,
    { biz: b, web, via: web ? 'paypal' : rng.w([['zelle', 4], ['check', 2], ['card', 4]]), source: web ? 'website' : rng.w([['phone', 3], ['email', 2], ['invoice', 1]]), at });
  o.pickup = b.local && rng.chance(0.35);
  if (rng.chance(0.12)) o.notes = rng.pick(BIZ_NOTES);
  o.first = first;
  return o;
}
function makeIndividualOrder(rng, at, person) {
  const key = '2.5x3.5', qty = rng.w([[6, 30], [12, 48], [24, 22]]), q = quote(key, qty);
  const o = baseOrder(rng, person, key, qty, q, { web: true, via: 'paypal', source: 'website', at });
  if (rng.chance(0.3)) o.gift_note = rng.pick(GIFT_NOTES);
  if (rng.chance(0.05)) o.notes = rng.pick(IND_NOTES);
  return o;
}
// When each step would happen, from the moment the order was placed. Nothing is applied yet.
function planTimeline(o, rng, { abandon = false, refund = false, unpaid = false } = {}) {
  const t = o.t;
  if (abandon) { t.reminder = addMin(o.created_at, 120 + rng.int(0, 14)); t.cancel = addMin(addDays(o.created_at, 7), rng.int(0, 14)); return o; }
  if (unpaid) return o;
  t.paid = o.web ? addMin(o.created_at, rng.int(1, 6)) : addMin(o.created_at, rng.int(30, 60 * 24 * 3));
  const p = localParts(t.paid);
  t.printing = p.h < 13 && p.dow > 0 && p.dow < 6 && rng.chance(0.5) ? local(p.y, p.m, p.d, rng.int(13, 16), rng.int(0, 59)) : workday(t.paid, rng, o.qty >= 250 ? rng.int(1, 2) : 1, 9, 12);
  t.shipped = o.pickup ? workday(t.printing, rng, rng.int(1, 3), 9, 17) : workday(t.printing, rng, o.qty >= 500 ? rng.int(2, 3) : o.qty >= 250 ? rng.int(1, 2) : 1, 14, 17);
  t.delivered = o.pickup ? t.shipped : addHours(addDays(t.shipped, o.local ? rng.int(1, 2) : o.state === 'CA' ? rng.int(2, 4) : rng.int(3, 6)), rng.int(-4, 4));
  if (refund) t.refunded = addHours(addDays(t.delivered, rng.int(1, 6)), rng.int(0, 8));
  return o;
}
// Apply one lifecycle step to the in-memory order and emit its side rows (activity, emails/texts, inventory, events).
function applyStatus(o, status, at, rng, ctx, out) {
  const A = (type, body, actor = 'system', when = at) => S(out, `INSERT INTO activities (order_id, created_at, type, body, actor) VALUES (?, ?, ?, ?, ?)`, [o.id, when, type, body, actor]);
  const E = (name, when = at) => S(out, `INSERT INTO events (created_at, vid, session_id, name, page, props, source, medium, campaign, device, order_id, ip, mock) VALUES (?, ?, ?, ?, '/thank-you', NULL, ?, ?, ?, ?, ?, NULL, 1)`, [when, o.vid || `o${o.id}`, o.session_id, name, o.utm_source || '(direct)', o.utm_medium || '(none)', o.utm_campaign, o.device, o.id]);
  const mail = (to, msg, kind = 'auto', when = at, extra = {}) => outboxRow(out, { at: when, channel: 'email', to, subject: msg.subject, body: msg.text, kind, order_id: o.id, ...extra });
  const sms = (to, body, kind = 'alert', when = at) => outboxRow(out, { at: when, channel: 'sms', to, body, kind, order_id: o.id });
  const actor = o.web ? 'system' : 'admin';
  if (status === 'created') {
    o.created_at = at; o.status = 'awaiting_payment'; o.payment_status = 'unpaid';
    A('system', `Order placed via ${o.source} — ${o.qty}× ${o.bundle_name}, ${money(o.total_cents)}`, actor);
    E('order_created');
    if (o.web) o.paypal_order_id = rng.upper(17);
    else A('note', o.source === 'invoice' ? `Invoice ${o.order_no} emailed to ${o.email}` : `Order taken by ${o.source} — invoice sent, waiting on payment`, 'admin', addMin(at, rng.int(5, 40)));
  } else if (status === 'reminder') {
    mail(o.email, emails.paymentReminder(o, `https://www.paypal.com/checkoutnow?token=${o.paypal_order_id}`)); A('email', 'Payment reminder sent'); o.payment_reminder_sent = 1;
  } else if (status === 'paid') {
    o.paid_at = at; o.payment_status = 'paid'; if (o.status === 'awaiting_payment') o.status = 'paid';
    if (o.via === 'paypal') o.paypal_capture_id = rng.upper(17);
    o.fee_cents = feeFor(o); o.cogs_cents = ctx.cogs(o.bundle_key, o.qty); o.ship_cost_cents = Number(ctx.settings.default_ship_cost_cents) || 450;
    A('payment', `Paid ${money(o.total_cents)} via ${o.via}${o.paypal_capture_id ? ` (capture ${o.paypal_capture_id})` : ''}`, actor);
    E('order_paid');
    mail(o.email, emails.orderConfirmation(o)); mail(OWNER_EMAIL, emails.ownerNewOrder(o), 'alert');
    sms(OWNER_PHONE, `💰 ${STORE.shortName} order ${o.order_no}: ${o.qty}× ${o.bundle_name} · ${money(o.total_cents)} · ${o.name}, ${o.city} ${o.state}`);
  } else if (status === 'printing') {
    o.status = 'printing'; A('status', 'Paid · to print → Printing', 'admin');
    const lines = ctx.usage(o.bundle_key, o.qty);
    for (const l of lines) {
      S(out, `INSERT INTO inventory_txns (created_at, item_id, type, qty, unit_cost_cents, total_cents, order_id, note, mock) VALUES (?, ?, 'use', ?, ?, ?, ?, ?, 1)`, [at, l.item_id, -l.qty, l.unit_cost_cents, -l.cents, o.id, `Used for ${o.order_no}`]);
      if (ctx.live) S(out, `UPDATE inventory_items SET qty_on_hand = qty_on_hand - ?, updated_at = ? WHERE id = ?`, [l.qty, at, l.item_id]);
    }
    o.inventory_deducted = 1;
    if (lines.length) A('system', `Inventory deducted: ${lines.map(l => `${+l.qty.toFixed(2)} ${l.unit} ${l.item_name}`).join(', ')}`, 'admin', addSec(at, 1));
  } else if (status === 'shipped') {
    o.status = 'shipped'; o.shipped_at = at;
    if (o.pickup) { o.carrier = 'Pickup'; o.tracking_number = null; o.ship_cost_cents = 0; }
    else { o.carrier = rng.w([['USPS', 7], ['UPS', 2], ['FedEx', 1]]); o.tracking_number = trackingFor(o.carrier, rng); o.ship_cost_cents = shipCostFor(o, rng); }
    A('status', 'Printing → Shipped', 'admin');
    if (o.pickup) A('note', rng.pick(['Picked up at the shop', `${o.name.split(' ')[0]} picked up`, 'Picked up — paid in full', 'Office manager picked up']), 'admin', addSec(at, 1));
    mail(o.email, emails.shipped(o), 'auto', at, { failed: o.failMail === 'shipped', error: 'Resend 429: Too many requests, retry later' });
    A('email', `Shipping email sent${o.tracking_number ? ` (${o.tracking_number})` : ''}`, 'admin', addSec(at, 2));
  } else if (status === 'delivered') {
    o.status = 'delivered'; A('status', 'Shipped → Delivered', 'admin');
    mail(o.email, emails.delivered(o), 'auto', at, { failed: o.failMail === 'delivered', error: 'Resend 422: The recipient address is not valid' });
    A('email', 'Delivered email sent', 'admin', addSec(at, 1));
  } else if (status === 'cancelled') { o.status = 'cancelled'; A('status', 'Auto-cancelled: unpaid for 7 days'); }
  else if (status === 'refunded') { o.payment_status = 'refunded'; o.status = 'cancelled'; A('payment', 'Marked refunded', 'admin'); A('status', 'Delivered → Cancelled', 'admin', addSec(at, 1)); A('note', 'Heads up: this order was paid. Refund it from PayPal if needed.', 'system', addSec(at, 2)); A('note', rng.pick(REFUND_REASONS), 'admin', addSec(at, 3)); }
  o.updated_at = at;
}
// Conversations that happen around an order: an admin email, a customer text and the reply, an internal note.
function conversationRows(o, rng, now, out) {
  const A = (type, body, actor, when) => S(out, `INSERT INTO activities (order_id, created_at, type, body, actor) VALUES (?, ?, ?, ?, ?)`, [o.id, when, type, body, actor]);
  const first = o.name.split(' ')[0];
  if (o.paid_at && rng.chance(0.07)) {
    const [subj, body] = rng.pick(ADMIN_MAILS), s = subj.replace(/\{no\}/g, o.order_no), b = body.replace(/\{first\}/g, first).replace(/\{no\}/g, o.order_no);
    const when = addMin(o.paid_at, rng.int(30, 60 * 30)); if (when <= now) { outboxRow(out, { at: when, channel: 'email', to: o.email, subject: s, body: b, kind: 'manual', order_id: o.id }); A('email', `${s} — ${b.slice(0, 200)}`, 'admin', when); }
  }
  if (o.phone && rng.chance(o.biz ? 0.14 : 0.1)) {
    const anchor = o.shipped_at || o.paid_at || o.created_at, when = addMin(anchor, rng.int(20, 60 * 40));
    if (when <= now) {
      const body = rng.pick(o.biz ? SMS_IN_BIZ : SMS_IN_IND), recent = now - when < 4 * 86400000, read = recent && rng.chance(0.7) ? 0 : 1;
      outboxRow(out, { at: when, channel: 'sms', to: SMS_FROM, from: o.phone, body, status: 'received', direction: 'in', kind: 'customer', read, order_id: o.id });
      A('sms', `Customer texted: ${body.slice(0, 200)}`, 'customer', when);
      outboxRow(out, { at: addSec(when, 1), channel: 'email', to: OWNER_EMAIL, subject: `💬 Text from ${o.name} (${o.order_no})`, body: `${body}\n\nReply in admin → Messages: ${siteUrl()}/admin`, kind: 'alert', order_id: o.id });
      if (read && rng.chance(0.65)) { const reply = rng.pick(SMS_OUT), rw = addMin(when, rng.int(8, 90)); if (rw <= now) { outboxRow(out, { at: rw, channel: 'sms', to: o.phone, body: reply, kind: 'manual', order_id: o.id }); A('sms', reply, 'admin', rw); } }
    }
  }
  if (o.notes) A('note', o.notes, 'admin', addMin(o.created_at, rng.int(10, 600)));
}
function orderRow(out, o) {
  S(out, `INSERT INTO orders (id, order_no, token, created_at, updated_at, status, payment_status, name, email, phone, address1, address2, city, state, zip, country, bundle_key, bundle_name, qty, subtotal_cents, shipping_cents, total_cents, paypal_order_id, paypal_capture_id, paid_at, carrier, tracking_number, shipped_at, gift_note, notes, source, utm_source, utm_medium, utm_campaign, utm_term, utm_content, gclid, fbclid, ttclid, first_source, first_medium, first_campaign, landing_page, referrer, device, vid, session_id, cogs_cents, fee_cents, ship_cost_cents, inventory_deducted, payment_reminder_sent, mock)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    [o.id, o.order_no, o.token, o.created_at, o.updated_at, o.status, o.payment_status, o.name, o.email, o.phone, o.address1, o.address2, o.city, o.state, o.zip, o.country, o.bundle_key, o.bundle_name, o.qty, o.subtotal_cents, o.shipping_cents, o.total_cents, o.paypal_order_id, o.paypal_capture_id, o.paid_at, o.carrier, o.tracking_number, o.shipped_at, o.gift_note, o.notes, o.source,
     o.utm_source, o.utm_medium, o.utm_campaign, o.utm_term, o.utm_content, o.gclid, o.fbclid, o.ttclid, o.first_source, o.first_medium, o.first_campaign, o.landing_page, o.referrer, o.device, o.vid, o.session_id, o.cogs_cents, o.fee_cents, o.ship_cost_cents, o.inventory_deducted, o.payment_reminder_sent]);
}
function orderUpdate(out, o) {
  S(out, `UPDATE orders SET status = ?, payment_status = ?, paid_at = ?, paypal_capture_id = ?, carrier = ?, tracking_number = ?, shipped_at = ?, cogs_cents = ?, fee_cents = ?, ship_cost_cents = ?, inventory_deducted = ?, payment_reminder_sent = ?, updated_at = ? WHERE id = ?`,
    [o.status, o.payment_status, o.paid_at, o.paypal_capture_id, o.carrier, o.tracking_number, o.shipped_at, o.cogs_cents, o.fee_cents, o.ship_cost_cents, o.inventory_deducted, o.payment_reminder_sent, o.updated_at, o.id]);
}
function photoRows(out, o, ctx, rng) {
  const url = o.biz ? logoUrl(ctx.base, o.biz, o.bundle) : null;
  for (let i = 0; i < o.qty; i++) {
    const orient = o.bundle.shape !== 'rectangle' ? 'portrait' : o.biz ? 'landscape' : (rng.chance(0.4) ? 'landscape' : 'portrait');
    const ps = printSize(o.bundle, orient);
    S(out, `INSERT INTO order_photos (order_id, position, url, key, px_w, px_h, orientation) VALUES (?, ?, ?, NULL, ?, ?, ?)`, [o.id, i, url || `${ctx.base}/assets/ph-${(i % 6) + 1}.svg`, ps.px_w, ps.px_h, orient]);
  }
}
// Walk an order through every planned step that has already happened by `now`.
function applyTimeline(o, rng, ctx, out, now) {
  applyStatus(o, 'created', o.created_at, rng, ctx, out);
  const t = o.t;
  if (t.reminder) { if (t.reminder <= now) applyStatus(o, 'reminder', t.reminder, rng, ctx, out); if (t.cancel <= now) applyStatus(o, 'cancelled', t.cancel, rng, ctx, out); return; }
  if (!t.paid || t.paid > now) return;
  for (const step of ['paid', 'printing', 'shipped', 'delivered', 'refunded']) if (t[step] && t[step] <= now) applyStatus(o, step, t[step], rng, ctx, out);
}

// ---------------------------------------------------------------- the plan: every order + every known visitor for the year
let PLAN = null;
function buildPlan(st) {
  const key = `${st.total_cents}|${st.now}|${st.nextOrderId}`;
  if (PLAN && PLAN.key === key) return PLAN;
  const now = new Date(st.now), year = localParts(now).y, TARGET = st.total_cents;
  const rng = R(key), cal = calendar(year, now), nDays = cal.length, nWeeks = Math.ceil(nDays / 7);
  const weekOf = at => Math.max(0, Math.min(nWeeks - 1, Math.floor(dayIdxOf(at, year) / 7)));
  // weekly revenue targets: trend × season × jitter, scaled to the total
  const raw = []; for (let w = 0; w < nWeeks; w++) { const d = Math.min(nDays - 1, w * 7 + 3); raw.push((0.72 + 0.65 * d / 365) * season(d, year) * (0.88 + rng() * 0.24) * (w === nWeeks - 1 ? (nDays - w * 7) / 7 : 1)); }
  const scale = TARGET / raw.reduce((a, b) => a + b, 0), weekTarget = raw.map(x => x * scale);
  const dayOf = (w, r) => cal[Math.min(nDays - 1, w * 7 + r.w([[0, 3], [1, 4], [2, 4], [3, 4], [4, 3], [5, 0.6], [6, 0.3]]))];
  // business accounts + one-off businesses on a reorder schedule; scale the cadence until they make ~88% of the total
  const accounts = ACCOUNTS.map((a, i) => { const acc = makeAccount(a, i); const r = R(key + ':start:' + i); acc.startWeek = r.chance(0.6) ? r.int(0, 2) : r.int(3, Math.max(3, Math.min(nWeeks - 2, 28))); return acc; });
  const oneoffs = []; const r1 = R(key + ':oneoffs'); for (let i = 0; i < 110; i++) oneoffs.push(makeOneOff(r1, i));
  let biz = [], cadenceScale = 1;
  for (let iter = 0; iter < 12; iter++) {
    const r = R(key + ':biz:' + iter); biz = [];
    for (const a of accounts) {
      let w = a.startWeek, first = true;
      while (w < nWeeks) {
        const day = dayOf(w, r), at = timeOn(day, r, BIZ_HOURS);
        if (at <= now && !(first === false && r.chance(0.1))) { const o = makeBusinessOrder(a, r, at, { first }); planTimeline(o, r); biz.push(o); first = false; }
        w += Math.max(2, Math.round(r.int(a.cadence[0], a.cadence[1]) * cadenceScale));
      }
    }
    for (const b of oneoffs) {
      const d1 = r.int(0, nDays - 1), at1 = timeOn(cal[d1], r, r.chance(0.7) ? BIZ_HOURS : HOME_HOURS);
      if (at1 <= now) { const o = makeBusinessOrder(b, r, at1, { first: true }); planTimeline(o, r); biz.push(o); }
      if (r.chance(0.3)) { const d2 = d1 + r.int(42, 140); if (d2 < nDays) { const at2 = timeOn(cal[d2], r, BIZ_HOURS); if (at2 <= now) { const o = makeBusinessOrder(b, r, at2); planTimeline(o, r); biz.push(o); } } }
    }
    const sum = biz.reduce((n, o) => n + (o.t.paid && o.t.paid <= now ? o.total_cents : 0), 0);
    if (sum < 0.85 * TARGET) cadenceScale *= 0.85; else if (sum > 0.92 * TARGET) cadenceScale *= 1.15; else break;
  }
  const bizWeek = new Array(nWeeks).fill(0); for (const o of biz) if (o.t.paid && o.t.paid <= now) bizWeek[weekOf(o.t.paid)] += o.total_cents;
  // individuals fill what's left of each week
  const r2 = R(key + ':ind'); const ind = [];
  for (let w = 0; w < nWeeks; w++) {
    const budget = Math.max(weekTarget[w] - bizWeek[w], weekTarget[w] * 0.08); let sum = 0, n = 0, tries = 0;
    while ((sum < budget || n < 3) && tries++ < 120) {
      const day = cal[Math.min(nDays - 1, w * 7 + r2.w([[0, 3], [1, 3], [2, 3], [3, 3], [4, 3], [5, 4], [6, 5]]))], at = timeOn(day, r2, HOME_HOURS);
      if (at > now) continue;
      const o = makeIndividualOrder(r2, at, makePerson(r2)); planTimeline(o, r2);
      if (!o.t.paid || o.t.paid > now) continue;
      ind.push(o); sum += o.total_cents; n++;
    }
  }
  let orders = [...biz, ...ind];
  const paidSum = () => orders.reduce((n, o) => n + (o.t.paid && o.t.paid <= now && !o.t.refunded ? o.total_cents : 0), 0);
  // hit the target exactly: drop individual orders while we're over, then absorb the last few dollars in one bulk quote
  let diff = TARGET - paidSum(), guard = 0;
  while (diff < -60 && guard++ < 5000) { const cands = ind.filter(o => orders.includes(o) && o.total_cents <= -diff + 2000); if (!cands.length) break; const victim = r2.pick(cands); orders = orders.filter(o => o !== victim); diff += victim.total_cents; }
  const anchor = biz.filter(o => orders.includes(o) && o.t.paid && o.t.paid <= now && o.total_cents >= 15000 && o.t.paid < addDays(now, -21)).sort((a, b) => b.total_cents - a.total_cents)[Math.floor(biz.length / 7)];
  if (anchor) { anchor.subtotal_cents += diff; anchor.total_cents += diff; }
  // extras that don't count: abandoned checkouts, a few refunds, recent phone orders still unpaid
  const r3 = R(key + ':extras'); const extras = [];
  const webCount = orders.filter(o => o.web).length;
  for (let i = 0; i < Math.round(webCount * 0.05); i++) { const day = cal[r3.int(0, nDays - 1)], at = timeOn(day, r3, HOME_HOURS); if (at > now) continue; const o = r3.chance(0.3) ? makeBusinessOrder(makeOneOff(r3, 900 + i), r3, at, { first: true }) : makeIndividualOrder(r3, at, makePerson(r3)); o.web = true; o.via = 'paypal'; o.source = 'website'; planTimeline(o, r3, { abandon: true }); extras.push(o); }
  for (let i = 0; i < Math.round(orders.length * 0.012); i++) { const day = cal[r3.int(0, Math.max(0, nDays - 15))], at = timeOn(day, r3, HOME_HOURS); if (at > now) continue; const o = makeIndividualOrder(r3, at, makePerson(r3)); planTimeline(o, r3, { refund: true }); extras.push(o); }
  for (let i = 0; i < 3; i++) { const day = cal[Math.max(0, nDays - 1 - r3.int(0, 4))], at = timeOn(day, r3, BIZ_HOURS); if (at > now) continue; const o = makeBusinessOrder(r3.pick(accounts), r3, at); o.web = false; o.source = r3.pick(['phone', 'email', 'invoice']); o.via = 'zelle'; planTimeline(o, r3, { unpaid: true }); extras.push(o); }
  orders = [...orders, ...extras].sort((a, b) => a.created_at - b.created_at);
  orders.forEach((o, i) => { o.id = st.nextOrderId + i; o.order_no = orderNo(o.id); o.week = weekOf(o.created_at); if (o.t.paid && o.t.paid <= now && !o.t.refunded) o.counted = true; });
  // a couple of recent failed emails so the retry UI has something to show
  const recentShipped = orders.filter(o => o.t.shipped && o.t.shipped <= now && o.t.shipped > addDays(now, -6)); if (recentShipped[1]) recentShipped[1].failMail = 'shipped'; if (recentShipped[4]) recentShipped[4].failMail = 'delivered';
  // visitors: account contacts (returning all year, named), one-off businesses, individuals, abandoned checkouts
  const r4 = R(key + ':vis'); const visitors = [];
  const byBiz = new Map(); for (const o of orders) if (o.biz) { if (!byBiz.has(o.biz.key)) byBiz.set(o.biz.key, []); byBiz.get(o.biz.key).push(o); }
  for (const [, list] of byBiz) {
    const b = list[0].biz, isAcct = b.key.startsWith('acct');
    const v = makeVisitor(r4, { city: b.city, biz: true, email: b.email, name: b.contact, ip: b.ip, vid: b.vid });
    const firstAt = list[0].created_at;
    if (r4.chance(isAcct ? 0.6 : 0.4)) browseSession(v, r4, addHours(addDays(firstAt, -r4.int(1, 5)), r4.int(-6, 6)), touchOf(r4, 'biz_first', dayIdxOf(firstAt, year), year), true);
    let reorderTouch = null;
    for (const o of list) {
      const idx = dayIdxOf(o.created_at, year);
      if (o.web) { const touch = o.first || !v.sessions.length ? touchOf(r4, 'biz_first', idx, year) : (reorderTouch = touchOf(r4, 'biz_reorder', idx, year)); orderSession(v, o, r4, touch); }
      else if (r4.chance(0.45)) browseSession(v, r4, addHours(addDays(o.created_at, -r4.int(0, 3)), -r4.int(1, 30)), v.sessions.length ? direct('/') : touchOf(r4, 'biz_first', idx, year), true);
      if (o.t.reminder) { /* abandoned business checkout */ }
    }
    if (isAcct) for (let at = addDays(firstAt, r4.int(40, 80)); at < now; at = addDays(at, r4.int(45, 90))) browseSession(v, r4, at, r4.chance(0.5) ? direct('/') : touchOf(r4, 'biz_reorder', dayIdxOf(at, year), year), true);
    visitors.push(v);
    if (isAcct && r4.chance(0.4)) { const co = makeVisitor(r4, { city: b.city, biz: true, ip: b.ip }); const n = r4.int(1, 3); for (let i = 0; i < n; i++) { const at = addHours(addDays(firstAt, r4.int(0, Math.max(1, Math.round((now - firstAt) / 86400000)))), r4.int(-5, 5)); if (at <= now) browseSession(co, r4, at, r4.chance(0.5) ? direct('/') : touchOf(r4, 'browse', dayIdxOf(at, year), year), true); } if (co.sessions.length) visitors.push(co); }
  }
  for (const o of orders) {
    if (o.biz) { if (o.t.reminder) { const v = makeVisitor(r4, { city: CITY[o.city], biz: true, email: o.email, name: o.name }); orderSession(v, o, r4, touchOf(r4, 'biz_first', dayIdxOf(o.created_at, year), year)); visitors.push(v); } continue; }
    const v = makeVisitor(r4, { city: CITY[o.city], email: o.email, name: o.name }), idx = dayIdxOf(o.created_at, year);
    const touch = touchOf(r4, 'ind', idx, year);
    if (r4.chance(0.25)) browseSession(v, r4, addHours(addDays(o.created_at, -r4.int(1, 10)), r4.int(-8, 8)), touch);
    orderSession(v, o, r4, v.sessions.length ? (r4.chance(0.5) ? direct('/') : touchOf(r4, 'ind', idx, year)) : touch);
    if (o.t.paid && r4.chance(0.3)) { const at = addHours(addDays(o.t.paid, r4.int(1, 6)), r4.int(-6, 6)); if (at <= now) browseSession(v, r4, at, direct('/thank-you')); }
    visitors.push(v);
  }
  for (const v of visitors) v.week = v.sessions.length ? weekOf(v.sessions[0].start) : 0;
  // inquiries: mostly businesses asking about bulk, some individuals; recent ones still "new"
  const r5 = R(key + ':inq'); const inquiries = [];
  for (let i = 0; i < Math.round(nDays / 6); i++) {
    const day = cal[r5.int(0, nDays - 1)], bizQ = r5.chance(0.45), at = timeOn(day, r5, bizQ ? BIZ_HOURS : HOME_HOURS);
    if (at > now) continue;
    const age = (now - at) / 86400000, status = age > 14 ? r5.w([['replied', 7], ['closed', 3]]) : age > 3 ? r5.w([['replied', 8], ['new', 2]]) : 'new';
    let q;
    if (bizQ) { const acct = r5.chance(0.5) ? r5.pick(accounts) : makeOneOff(r5, 700 + i); const [topic, message] = r5.pick(INQ_BIZ); q = { at, name: acct.contact, email: acct.email, phone: r5.chance(0.7) ? acct.phone : null, company: acct.name, topic, message, status, vid: acct.key.startsWith('acct') && r5.chance(0.7) ? acct.vid : null, utm: touchOf(r5, 'biz_first', dayIdxOf(at, year), year) }; }
    else { const p = makePerson(r5); const [topic, message] = r5.pick(INQ_IND); q = { at, name: p.name, email: p.email, phone: r5.chance(0.5) ? p.phone : null, company: null, topic, message, status, vid: null, utm: touchOf(r5, 'ind', dayIdxOf(at, year), year) }; }
    q.week = weekOf(at); inquiries.push(q);
  }
  // …and a few from the last couple of days that nobody has answered yet
  for (let i = 0; i < 3; i++) {
    const day = cal[Math.max(0, nDays - 1 - r5.int(0, 2))], at = timeOn(day, r5, i ? HOME_HOURS : BIZ_HOURS);
    if (at > now) continue;
    const q = i ? (() => { const p = makePerson(r5); const [topic, message] = r5.pick(INQ_IND); return { at, name: p.name, email: p.email, phone: p.phone, company: null, topic, message, vid: null, utm: touchOf(r5, 'ind', dayIdxOf(at, year), year) }; })()
      : (() => { const b = makeOneOff(r5, 800); const [topic, message] = r5.pick(INQ_BIZ); return { at, name: b.contact, email: b.email, phone: b.phone, company: b.name, topic, message, vid: null, utm: touchOf(r5, 'biz_first', dayIdxOf(at, year), year) }; })();
    q.status = 'new'; q.week = weekOf(at); inquiries.push(q);
  }
  PLAN = { key, now, year, cal, nDays, nWeeks, orders, visitors, inquiries, accounts, oneoffs };
  return PLAN;
}

// ---------------------------------------------------------------- per-day traffic and spend (generated on the fly, seeded per day)
function dayRows(day, plan, ctx, out) {
  const rng = R(plan.key + ':day:' + day.idx), now = plan.now, weekend = day.dow === 0 || day.dow === 6;
  for (const c of CAMPAIGNS) {
    if (c.from && day.idx < doy(day.y, c.from[0], c.from[1])) continue;
    if (c.to && day.idx > doy(day.y, c.to[0], c.to[1])) continue;
    if (c.weekdays && weekend) continue;
    if (day.idx === plan.nDays - 1) continue;   // today's spend isn't in yet
    const spend = Math.round(c.daily * (0.75 + rng() * 0.5) * (1 + 0.3 * day.idx / 365) * 100), clicks = Math.round(spend / 100 / c.cpc * (0.8 + rng() * 0.4));
    S(out, `INSERT INTO ad_spend (created_at, date, platform, campaign, spend_cents, clicks, impressions, notes, mock) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1)`, [local(day.y, day.m, day.d, 23, 59), `${day.y}-${pad(day.m)}-${pad(day.d)}`, c.platform, c.name, spend, clicks, Math.round(clicks / c.ctr)]);
  }
  let lam = (weekend ? 38 : 55) * (0.7 + 0.7 * day.idx / 365) * season(day.idx, day.y);
  const today = day.idx === plan.nDays - 1; if (today) lam *= Math.min(1, Math.max(0.04, (now - day.start) / 86400000));
  const n = rng.poisson(lam);
  for (let i = 0; i < n; i++) {
    const city = rng.w([[localCity(rng), 50], [rng.pick(CA_OTHER), 28], [rng.pick(US_OTHER), 22]]);
    const touch = touchOf(rng, 'browse', day.idx, day.y), biz = touch.campaign === 'business-card-magnets' || touch.campaign === 'fresno-local-business' || rng.chance(0.15);
    const v = makeVisitor(rng, { city, biz });
    let start = today ? new Date(day.start.getTime() + rng() * (now - day.start)) : timeOn(day, rng, biz ? BIZ_HOURS : HOME_HOURS);
    browseSession(v, rng, start, touch, biz);
    if (rng.chance(0.15)) { const back = addHours(addDays(start, rng.int(1, 9)), rng.int(-6, 6)); if (back <= now) browseSession(v, rng, back, rng.chance(0.7) ? direct('/') : touchOf(rng, 'browse', day.idx, day.y), biz); }
    visitorRows(out, v);
  }
}
function inquiryRows(q, out) {
  S(out, `INSERT INTO inquiries (created_at, name, email, phone, company, topic, message, status, utm_source, utm_medium, utm_campaign, vid, mock) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`, [q.at, q.name, q.email, q.phone, q.company, q.topic, q.message, q.status, q.utm.source, q.utm.medium, q.utm.campaign, q.vid]);
  const msg = emails.ownerInquiry(q);
  outboxRow(out, { at: q.at, channel: 'email', to: OWNER_EMAIL, subject: msg.subject, body: msg.text, kind: 'alert' });
  outboxRow(out, { at: q.at, channel: 'sms', to: OWNER_PHONE, body: `✉️ ${STORE.shortName} inquiry from ${q.name} (${q.email})${q.topic ? ` — ${q.topic}` : ''}: ${q.message.slice(0, 160)}`, kind: 'alert' });
  if (q.vid) S(out, `INSERT INTO events (created_at, vid, session_id, name, page, props, source, medium, campaign, device, order_id, ip, mock) VALUES (?, ?, NULL, 'contact_submitted', '/', ?, ?, ?, ?, 'desktop', NULL, NULL, 1)`, [q.at, q.vid, JSON.stringify({ topic: q.topic }), q.utm.source, q.utm.medium, q.utm.campaign]);
}

// ---------------------------------------------------------------- inventory
async function ensureInventory() {
  if ((await costs.items()).length) return;
  const mk = async (sku, name, unit, cost, reorder, supplier) => Number((await run(`INSERT INTO inventory_items (sku, name, unit, unit_cost_cents, qty_on_hand, reorder_at, supplier, mock) VALUES (?, ?, ?, ?, 0, ?, ?, 1)`, [sku, name, unit, cost, reorder, supplier])).lastInsertRowid);
  const set = await mk('TITAN-2535', 'Titan 2.5×3.5 magnet supplies (shell + mylar + magnet back)', 'set', 45, 150, 'Titan Press'), paper = await mk('PAPER-KOALA', 'Koala glossy photo paper 8.5×11 (30 lb)', 'sheet', 30, 25, 'Koala'), mailer = await mk('MAILER-6x9', 'Rigid mailer 6×9', 'each', 62, 100, 'Uline'), card = await mk('INSERT', 'Insert / thank-you card', 'each', 12, 100, 'Local print'), ink = await mk('INK', 'Ink & consumables (per magnet allowance)', 'each', 4, 500, 'Epson');
  await costs.setBom('2.5x3.5', [{ item_id: set, qty_per_magnet: 1 }, { item_id: paper, qty_per_magnet: 0.2 }, { item_id: ink, qty_per_magnet: 1 }, { item_id: mailer, qty_per_order: 1 }, { item_id: card, qty_per_order: 1 }]);
}
// Purchases through the year sized to usage, ending with mailers below their reorder point; then apply every mock movement to stock.
async function finalizeInventory(st, plan) {
  const items = await costs.items();
  const usage = await all(`SELECT item_id, -SUM(qty) used, substr(created_at, 1, 7) ym FROM inventory_txns WHERE mock = 1 AND type = 'use' AND id > ? GROUP BY item_id, ym`, [st.txnStart]);
  const out = [], rng = R(plan.key + ':inv');
  for (const it of items) {
    const rows = usage.filter(u => u.item_id === it.id), used = rows.reduce((n, r) => n + Number(r.used), 0);
    const mailer = /mailer/i.test(it.name), pack = /sheet/i.test(it.unit) ? 50 : /ink/i.test(it.name) ? 500 : 25;
    const final = mailer ? Math.round((it.reorder_at || 100) * 0.62) : Math.max(Math.round((it.reorder_at || 50) * 3), 100);
    let purchases = Math.max(0, Math.round(final + used - it.qty_on_hand));
    const months = [...new Set(plan.cal.map(d => `${d.y}-${pad(d.m)}`))];
    const share = months.map(m => (rows.find(r => r.ym === m) ? Number(rows.find(r => r.ym === m).used) : 0) / (used || 1));
    let left = purchases, n = 0;
    months.forEach((m, i) => {
      let q = i === months.length - 1 ? left : Math.round(purchases * share[i] / pack) * pack; if (i === 0 && purchases) q = Math.max(q, pack * 2);
      q = Math.min(q, left); if (q <= 0) return; left -= q; n++;
      const [y, mo] = m.split('-').map(Number), at = local(y, mo, rng.int(1, 6), rng.int(9, 15), rng.int(0, 59));
      S(out, `INSERT INTO inventory_txns (created_at, item_id, type, qty, unit_cost_cents, total_cents, order_id, note, mock) VALUES (?, ?, 'purchase', ?, ?, ?, NULL, ?, 1)`, [at, it.id, q, it.unit_cost_cents, q * it.unit_cost_cents, `PO ${y}-${String(mo).padStart(2, '0')}${n === 1 && i === 0 ? ' — opening stock' : ''}${it.supplier ? ' · ' + it.supplier : ''}`]);
    });
  }
  await flush(out);
  for (const it of items) await run(`UPDATE inventory_items SET qty_on_hand = qty_on_hand + COALESCE((SELECT SUM(qty) FROM inventory_txns WHERE item_id = ? AND mock = 1 AND id > ?), 0), updated_at = datetime('now') WHERE id = ?`, [it.id, st.txnStart, it.id]);
}

// ---------------------------------------------------------------- context shared by seed + ticker
async function context({ live = false } = {}) {
  const bomBy = {}; for (const r of await costs.bomRows()) (bomBy[r.bundle_key] = bomBy[r.bundle_key] || []).push(r);
  const usage = (key, qty) => (bomBy[key] || []).map(r => { const q = r.qty_per_magnet * qty + r.qty_per_order; return { item_id: r.item_id, item_name: r.item_name, unit: r.unit, qty: q, unit_cost_cents: r.unit_cost_cents, cents: Math.round(q * r.unit_cost_cents) }; });
  return { base: siteUrl(), settings: await costs.getSettings(), live, usage, cogs: (key, qty) => usage(key, qty).reduce((n, l) => n + l.cents, 0) };
}
const loadState = async () => { const s = await costs.getSettings(); try { return s.mock_seed_state ? JSON.parse(s.mock_seed_state) : null; } catch { return null; } };
const saveState = st => costs.setSetting('mock_seed_state', JSON.stringify(st));

// ---------------------------------------------------------------- seed (resumable: one call does ~budgetMs of work, call until done)
async function seedStep({ budgetMs = 6000, total } = {}) {
  const t0 = Date.now();
  let st = await loadState();
  if (!st) {
    const total_cents = Math.round(Number(String(total || '').replace(/[$,]/g, '')) * 100) || DEFAULT_TOTAL_CENTS;
    st = { total_cents, now: new Date().toISOString(), nextOrderId: Number((await one(`SELECT COALESCE(MAX(id), 0) c FROM orders`)).c) + 1, txnStart: Number((await one(`SELECT COALESCE(MAX(id), 0) c FROM inventory_txns`)).c), phase: 'inventory', week: 0 };
    await saveState(st);
  }
  const plan = buildPlan(st);
  const progress = (pct, msg) => ({ done: false, pct: Math.round(pct), msg, orders: plan.orders.length });
  if (st.phase === 'inventory') { await ensureInventory(); st.phase = 'weeks'; await saveState(st); }
  const ctx = await context();
  if (st.phase === 'weeks') {
    for (let w = st.week; w < plan.nWeeks; w++) {
      const out = [];
      for (const day of plan.cal.slice(w * 7, w * 7 + 7)) dayRows(day, plan, ctx, out);
      for (const v of plan.visitors) if (v.week === w) visitorRows(out, v);
      for (const o of plan.orders) if (o.week === w) { const rng = R(plan.key + ':o:' + o.id), side = []; applyTimeline(o, rng, ctx, side, plan.now); conversationRows(o, rng, plan.now, side); orderRow(out, o); photoRows(out, o, ctx, rng); out.push(...side); }   // orders row first: activities/photos reference it
      for (const q of plan.inquiries) if (q.week === w) inquiryRows(q, out);
      await flush(out);
      st.week = w + 1; await saveState(st);
      if (Date.now() - t0 > budgetMs && w + 1 < plan.nWeeks) return progress(5 + 90 * (w + 1) / plan.nWeeks, `Week ${w + 1} of ${plan.nWeeks} · ${plan.orders.filter(o => o.week <= w).length} orders so far`);
    }
    st.phase = 'finalize'; await saveState(st);
  }
  if (st.phase === 'finalize') {
    await finalizeInventory(st, plan);
    await costs.setSetting('mock_seeded_at', new Date().toISOString());
    await costs.setSetting('mock_ticker', 'on');
    if (!ctx.settings.mock_speed) await costs.setSetting('mock_speed', '10');
    await costs.setSetting('mock_last_tick', new Date().toISOString());
    await run(`DELETE FROM settings WHERE key = 'mock_seed_state'`);
    PLAN = null;
    const paid = plan.orders.filter(o => o.counted).reduce((n, o) => n + o.total_cents, 0);
    return { done: true, pct: 100, orders: plan.orders.length, msg: `Seeded ${plan.orders.length} orders (${money(paid)} paid this year), ${plan.visitors.length} known visitors, ${plan.inquiries.length} inquiries. Ticker is on.` };
  }
  return { done: true, pct: 100, msg: 'Nothing to do' };
}
async function seed(opts = {}) {
  let r; do { r = await seedStep(opts); if (opts.log) opts.log(`${r.pct}% ${r.msg}`); } while (!r.done);
  return r;
}

// ---------------------------------------------------------------- ticker
async function tick({ force = false } = {}) {
  const s = await costs.getSettings();
  if (!force && s.mock_ticker !== 'on') return null;
  if (s.mock_seed_state) return { skipped: 'seeding' };
  const now = new Date(), last = s.mock_last_tick ? new Date(s.mock_last_tick) : addMin(now, -5);
  const from = new Date(Math.max(last.getTime(), now.getTime() - 3600000));
  if (!force && now - from < 15000) return { skipped: 'too soon' };
  await costs.setSetting('mock_last_tick', now.toISOString());
  const speed = Math.max(0.1, Number(s.mock_speed) || 10), hours = Math.max(now - from, 20000) / 36e5;
  const rng = R(now.toISOString() + Math.random()), ctx = await context({ live: true }), out = [], year = localParts(now).y;
  const stats = { window_min: Math.round((now - from) / 60000), visitors: 0, orders: 0, texts: 0, inquiries: 0, moved: 0 };
  const hold = h => ts(new Date(now.getTime() - h * 3600000 / speed));
  const within = () => new Date(from.getTime() + rng() * (now - from));
  const fromRow = r => ({ ...r, web: r.source === 'website', via: r.source === 'website' ? 'paypal' : rng.w([['zelle', 4], ['check', 2], ['card', 4]]), local: LOCAL.some(c => c.name === r.city) && r.state === 'CA', pickup: r.carrier === 'Pickup', biz: r.qty >= 50 ? { name: r.name } : null, bundle: getBundle(r.bundle_key), t: {} });
  const move = async (rows, status) => { for (const r of rows) { const o = fromRow(r); if (status === 'shipped') o.pickup = o.local && rng.chance(0.35); applyStatus(o, status, addMin(now, -rng.int(0, 5)), rng, ctx, out); orderUpdate(out, o); stats.moved++; } };
  await move(await all(`SELECT * FROM orders WHERE mock = 1 AND status = 'paid' AND paid_at <= ? ORDER BY paid_at LIMIT 8`, [hold(18)]), 'printing');
  await move(await all(`SELECT * FROM orders WHERE mock = 1 AND status = 'printing' AND updated_at <= ? ORDER BY updated_at LIMIT 8`, [hold(30)]), 'shipped');
  await move(await all(`SELECT * FROM orders WHERE mock = 1 AND status = 'shipped' AND shipped_at <= ? ORDER BY shipped_at LIMIT 12`, [hold(72)]), 'delivered');
  for (const r of await all(`SELECT * FROM orders WHERE mock = 1 AND status = 'awaiting_payment' AND created_at <= ? ORDER BY created_at LIMIT 5`, [hold(3)])) {
    const o = fromRow(r);
    if (rng.chance(0.6)) { applyStatus(o, 'paid', addMin(now, -rng.int(0, 5)), rng, ctx, out); orderUpdate(out, o); stats.moved++; }
    else if (r.created_at <= hold(7 * 24)) { applyStatus(o, 'cancelled', now, rng, ctx, out); orderUpdate(out, o); stats.moved++; }
    else if (o.web && !r.payment_reminder_sent && r.created_at <= hold(2)) { applyStatus(o, 'reminder', now, rng, ctx, out); orderUpdate(out, o); }
  }
  // fresh traffic
  const nv = Math.min(150, rng.poisson(4 * speed * hours));
  for (let i = 0; i < nv; i++) {
    const touch = touchOf(rng, 'browse', doy(year, localParts(now).m, localParts(now).d), year), biz = /business/.test(touch.campaign || '') || rng.chance(0.15);
    const v = makeVisitor(rng, { city: rng.w([[localCity(rng), 50], [rng.pick(CA_OTHER), 28], [rng.pick(US_OTHER), 22]]), biz });
    browseSession(v, rng, within(), touch, biz); visitorRows(out, v); stats.visitors++;
  }
  // new orders
  let nextId = Number((await one(`SELECT COALESCE(MAX(id), 0) c FROM orders`)).c) + 1;
  const accounts = ACCOUNTS.map((a, i) => makeAccount(a, i));
  const no = Math.min(20, rng.poisson(0.2 * speed * hours));
  for (let i = 0; i < no; i++) {
    const at = within(), idx = doy(year, localParts(at).m, localParts(at).d), kind = rng.w([['acct', 48], ['oneoff', 12], ['ind', 40]]);
    let o, v;
    if (kind === 'ind') { const p = makePerson(rng); o = makeIndividualOrder(rng, at, p); v = makeVisitor(rng, { city: p.city, email: p.email, name: p.name }); }
    else { const b = kind === 'acct' ? rng.w(accounts.map(a => [a, a.size === 'large' ? 3 : a.size === 'mid' ? 2 : 1])) : makeOneOff(rng, rng.int(1000, 9999)); o = makeBusinessOrder(b, rng, at, { first: kind !== 'acct' }); v = makeVisitor(rng, { city: b.city, biz: true, email: b.email, name: b.contact, ip: b.ip, vid: b.vid }); }
    o.id = nextId++; o.order_no = orderNo(o.id);
    planTimeline(o, rng, { unpaid: !o.web && rng.chance(0.4) });
    if (o.web) { orderSession(v, o, rng, touchOf(rng, kind === 'ind' ? 'ind' : kind === 'acct' ? 'biz_reorder' : 'biz_first', idx, year)); visitorRows(out, v); }
    const side = []; applyTimeline(o, rng, ctx, side, now); orderRow(out, o); photoRows(out, o, ctx, rng); out.push(...side); stats.orders++;
  }
  // customer texts + inquiries
  const nt = Math.min(6, rng.poisson(0.05 * speed * hours));
  const recent = nt ? await all(`SELECT id, name, phone, order_no, qty FROM orders WHERE mock = 1 AND phone IS NOT NULL AND payment_status = 'paid' AND datetime(paid_at) >= datetime('now', '-30 days') ORDER BY RANDOM() LIMIT ?`, [nt]) : [];
  for (const r of recent) {
    const at = within(), body = rng.pick(r.qty >= 50 ? SMS_IN_BIZ : SMS_IN_IND);
    outboxRow(out, { at, channel: 'sms', to: SMS_FROM, from: r.phone, body, status: 'received', direction: 'in', kind: 'customer', read: 0, order_id: r.id });
    S(out, `INSERT INTO activities (order_id, created_at, type, body, actor) VALUES (?, ?, 'sms', ?, 'customer')`, [r.id, at, `Customer texted: ${body.slice(0, 200)}`]);
    outboxRow(out, { at: addSec(at, 1), channel: 'email', to: OWNER_EMAIL, subject: `💬 Text from ${r.name} (${r.order_no})`, body: `${body}\n\nReply in admin → Messages: ${siteUrl()}/admin`, kind: 'alert', order_id: r.id });
    stats.texts++;
  }
  const nq = Math.min(3, rng.poisson(0.03 * speed * hours));
  for (let i = 0; i < nq; i++) {
    const bizQ = rng.chance(0.5), at = within(); let q;
    if (bizQ) { const b = makeOneOff(rng, rng.int(1000, 9999)); const [topic, message] = rng.pick(INQ_BIZ); q = { at, name: b.contact, email: b.email, phone: b.phone, company: b.name, topic, message, status: 'new', vid: null, utm: touchOf(rng, 'biz_first', doy(year, localParts(at).m, localParts(at).d), year) }; }
    else { const p = makePerson(rng); const [topic, message] = rng.pick(INQ_IND); q = { at, name: p.name, email: p.email, phone: p.phone, company: null, topic, message, status: 'new', vid: null, utm: touchOf(rng, 'ind', doy(year, localParts(at).m, localParts(at).d), year) }; }
    inquiryRows(q, out); stats.inquiries++;
  }
  await flush(out);
  return stats;
}

// ---------------------------------------------------------------- status / settings / reset
async function brief() {
  const s = await costs.getSettings();
  return { orders: Number((await one(`SELECT COUNT(*) c FROM orders WHERE mock = 1`)).c), ticker: s.mock_ticker === 'on', speed: Number(s.mock_speed) || 10, seeding: !!s.mock_seed_state };
}
async function status() {
  const s = await costs.getSettings(), n = async (sql, args = []) => Number((await one(sql, args)).c || 0);
  const year = new Date().getUTCFullYear();
  return {
    seeded_at: s.mock_seeded_at || null, ticker: s.mock_ticker === 'on', speed: Number(s.mock_speed) || 10, last_tick: s.mock_last_tick || null, seeding: s.mock_seed_state ? JSON.parse(s.mock_seed_state) : null,
    orders: await n(`SELECT COUNT(*) c FROM orders WHERE mock = 1`), revenue_year_cents: await n(`SELECT COALESCE(SUM(total_cents), 0) c FROM orders WHERE mock = 1 AND payment_status = 'paid' AND paid_at >= ?`, [`${year}-01-01 00:00:00`]),
    visitors: await n(`SELECT COUNT(*) c FROM visitors WHERE mock = 1`), events: await n(`SELECT COUNT(*) c FROM events WHERE mock = 1`), messages: await n(`SELECT COUNT(*) c FROM outbox WHERE mock = 1`), inquiries: await n(`SELECT COUNT(*) c FROM inquiries WHERE mock = 1`),
    default_total: DEFAULT_TOTAL_CENTS / 100
  };
}
async function setSettings({ ticker, speed } = {}) {
  if (ticker != null) await costs.setSetting('mock_ticker', ticker === true || ticker === 'on' ? 'on' : 'off');
  if (speed != null && Number(speed) > 0) await costs.setSetting('mock_speed', String(Number(speed)));
  if (ticker === true || ticker === 'on') await costs.setSetting('mock_last_tick', new Date().toISOString());
  return brief();
}
async function reset() {
  const ids = `SELECT id FROM orders WHERE mock = 1`;
  await run(`DELETE FROM order_photos WHERE order_id IN (${ids})`);
  await run(`DELETE FROM activities WHERE order_id IN (${ids})`);
  await run(`DELETE FROM uploads WHERE order_id IN (${ids})`);
  await run(`DELETE FROM outbox WHERE mock = 1 OR order_id IN (${ids})`);
  await run(`DELETE FROM events WHERE mock = 1`);
  await run(`DELETE FROM visitor_merges WHERE survivor IN (SELECT vid FROM visitors WHERE mock = 1) OR merged IN (SELECT vid FROM visitors WHERE mock = 1)`);
  await run(`DELETE FROM visitors WHERE mock = 1`);
  await run(`DELETE FROM inquiries WHERE mock = 1`);
  await run(`DELETE FROM ad_spend WHERE mock = 1`);
  await run(`DELETE FROM ip_info WHERE mock = 1`);
  await run(`UPDATE inventory_items SET qty_on_hand = qty_on_hand - COALESCE((SELECT SUM(qty) FROM inventory_txns t WHERE t.item_id = inventory_items.id AND t.mock = 1), 0), updated_at = datetime('now')`);
  await run(`DELETE FROM inventory_txns WHERE mock = 1`);
  await run(`DELETE FROM bom WHERE item_id IN (SELECT id FROM inventory_items WHERE mock = 1)`);
  await run(`DELETE FROM inventory_items WHERE mock = 1`);
  const r = await run(`DELETE FROM orders WHERE mock = 1`);
  await run(`DELETE FROM settings WHERE key IN ('mock_seeded_at', 'mock_ticker', 'mock_last_tick', 'mock_seed_state')`);
  PLAN = null;
  return { ok: true, orders_deleted: r.changes };
}

// ---------------------------------------------------------------- placeholder logo for business orders (served at /api/public/mock-logo.svg)
function logoSvg(q = {}) {
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const name = String(q.n || 'Your Business').slice(0, 44), trade = String(q.t || '').slice(0, 44), sub = String(q.s || 'Fresno, CA').slice(0, 40);
  const color = /^[0-9a-f]{6}$/i.test(String(q.c || '')) ? '#' + q.c : '#0f3b52';
  const digits = String(q.p || '').replace(/\D/g, '').slice(-10), phone = digits.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : '';
  const sq = q.r === 'sq', W = sq ? 600 : 750, H = sq ? 600 : 525;
  const words = name.split(/\s+/).filter(w => /^[a-z0-9]/i.test(w)), initials = (words.slice(0, 2).map(w => w[0]).join('') || 'M').toUpperCase();
  let l1 = name, l2 = ''; if (name.length > 16 && words.length > 1) { const i = Math.ceil(words.length / 2); l1 = words.slice(0, i).join(' '); l2 = words.slice(i).join(' '); }
  const F = 'font-family="Arial, Helvetica, sans-serif"';
  const fit = (s, maxW, max) => Math.max(20, Math.min(max, Math.floor(maxW / (0.56 * Math.max(1, s.length)))));
  if (!sq) {
    const band = 250, x = band + 34, tw = W - x - 30, fs = Math.min(fit(l1, tw, 46), l2 ? fit(l2, tw, 46) : 46), y = l2 ? 170 : 205, y2 = l2 ? y + fs + 10 : y, bar = y2 + 28;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="#fff"/><rect width="${band}" height="${H}" fill="${color}"/><circle cx="${band / 2}" cy="${H / 2 - 30}" r="94" fill="#fff" fill-opacity=".16"/><circle cx="${band / 2}" cy="${H / 2 - 30}" r="76" fill="#fff"/><text x="${band / 2}" y="${H / 2 - 30}" text-anchor="middle" dominant-baseline="central" ${F} font-weight="700" font-size="66" fill="${color}">${esc(initials)}</text><text x="${band / 2}" y="${H / 2 + 100}" text-anchor="middle" ${F} font-size="19" fill="#fff" fill-opacity=".9" letter-spacing="3">${esc(trade.toUpperCase().slice(0, 22))}</text><text x="${x}" y="${y}" ${F} font-weight="700" font-size="${fs}" fill="#1b2b36">${esc(l1)}</text>${l2 ? `<text x="${x}" y="${y2}" ${F} font-weight="700" font-size="${fs}" fill="#1b2b36">${esc(l2)}</text>` : ''}<rect x="${x}" y="${bar}" width="70" height="6" fill="${color}"/><text x="${x}" y="${bar + 44}" ${F} font-size="26" fill="#334155">${esc(trade)}</text><text x="${x}" y="${bar + 90}" ${F} font-weight="700" font-size="34" fill="${color}">${esc(phone)}</text><text x="${x}" y="${H - 42}" ${F} font-size="20" fill="#64748b">${esc(sub)}</text></svg>`;
  }
  const fs = Math.min(fit(l1, W - 60, 44), l2 ? fit(l2, W - 60, 44) : 44), y = l2 ? 330 : 350;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="#fff"/><rect width="${W}" height="240" fill="${color}"/><circle cx="${W / 2}" cy="130" r="84" fill="#fff" fill-opacity=".16"/><circle cx="${W / 2}" cy="130" r="68" fill="#fff"/><text x="${W / 2}" y="130" text-anchor="middle" dominant-baseline="central" ${F} font-weight="700" font-size="60" fill="${color}">${esc(initials)}</text><text x="${W / 2}" y="${y}" text-anchor="middle" ${F} font-weight="700" font-size="${fs}" fill="#1b2b36">${esc(l1)}</text>${l2 ? `<text x="${W / 2}" y="${y + fs + 8}" text-anchor="middle" ${F} font-weight="700" font-size="${fs}" fill="#1b2b36">${esc(l2)}</text>` : ''}<rect x="${W / 2 - 35}" y="${y + (l2 ? fs + 30 : 24)}" width="70" height="6" fill="${color}"/><text x="${W / 2}" y="${y + (l2 ? fs + 30 : 24) + 44}" text-anchor="middle" ${F} font-size="24" fill="#334155">${esc(trade)}</text><text x="${W / 2}" y="${y + (l2 ? fs + 30 : 24) + 90}" text-anchor="middle" ${F} font-weight="700" font-size="32" fill="${color}">${esc(phone)}</text><text x="${W / 2}" y="${H - 34}" text-anchor="middle" ${F} font-size="19" fill="#64748b">${esc(sub)}</text></svg>`;
}

module.exports = { seedStep, seed, tick, brief, status, setSettings, reset, logoSvg, DEFAULT_TOTAL_CENTS };

// ---------------------------------------------------------------- CLI
if (require.main === module) {
  const [cmd, arg] = process.argv.slice(2);
  (async () => {
    if (cmd === 'seed') console.log(await seed({ total: arg, log: console.log }));
    else if (cmd === 'tick') console.log(await tick({ force: true }));
    else if (cmd === 'reset') console.log(await reset());
    else console.log(await status());
    process.exit(0);
  })().catch(e => { console.error(e); process.exit(1); });
}
