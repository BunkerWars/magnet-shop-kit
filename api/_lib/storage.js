// Photo storage. Prod: Vercel Blob (BLOB_READ_WRITE_TOKEN). Local: data/uploads served by dev.js at /uploads.
const fs = require('fs');
const path = require('path');
const { siteUrl } = require('./util');

const TOKEN = process.env.BLOB_READ_WRITE_TOKEN;
const LOCAL_DIR = path.join(__dirname, '..', '..', 'data', 'uploads');

const enabled = () => !!TOKEN || !process.env.VERCEL;   // on Vercel without a token there's nowhere to write

async function putObject(key, buf, contentType) {
  if (TOKEN) {
    const { put } = require('@vercel/blob');
    const r = await put(key, buf, { access: 'public', contentType, addRandomSuffix: true, token: TOKEN });
    return { key: r.pathname, url: r.url };
  }
  fs.mkdirSync(path.dirname(path.join(LOCAL_DIR, key)), { recursive: true });
  fs.writeFileSync(path.join(LOCAL_DIR, key), buf);
  return { key, url: `${siteUrl()}/uploads/${key}` };
}

async function deleteObject(keyOrUrl) {
  try {
    if (TOKEN) { const { del } = require('@vercel/blob'); await del(keyOrUrl, { token: TOKEN }); return; }
    const key = String(keyOrUrl).replace(/^.*\/uploads\//, '');
    fs.unlinkSync(path.join(LOCAL_DIR, key));
  } catch (e) { if (e.code !== 'ENOENT') console.error('delete failed', keyOrUrl, e.message); }
}

// Bytes of a stored photo. The print studio draws these on a canvas, so they have to come through our own origin.
async function readObject(url) {
  if (!TOKEN && url.includes('/uploads/')) {
    const file = path.resolve(LOCAL_DIR, url.replace(/^.*\/uploads\//, '').split('?')[0]);
    if (!file.startsWith(LOCAL_DIR + path.sep)) throw new Error('bad path');
    const buf = fs.readFileSync(file);
    return { buf, type: imageType(buf) || 'application/octet-stream' };
  }
  const r = await fetch(url.startsWith('/') ? siteUrl() + url : url);
  if (!r.ok) throw new Error(`photo fetch ${r.status}`);
  return { buf: Buffer.from(await r.arrayBuffer()), type: r.headers.get('content-type') || 'application/octet-stream' };
}

// Sniff a few magic bytes so we only store real images.
function imageType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

module.exports = { enabled, putObject, deleteObject, readObject, imageType };
