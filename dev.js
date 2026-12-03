// Local dev without the Vercel CLI: static site + API + local uploads on one port.
require('dotenv').config();
const path = require('path');
const express = require('express');
const app = require('./api/_lib/app');
const host = express();
// DEV_LOGIN=1 node dev.js → GET /__devlogin sets the admin cookie without a form (handy for screenshots/tests). Never set on Vercel.
if (process.env.DEV_LOGIN === '1' && !process.env.VERCEL) {
  const crypto = require('crypto');
  host.get('/__devlogin', (req, res) => {
    const ts = Date.now().toString();
    const sig = crypto.createHmac('sha256', process.env.SESSION_SECRET || 'dev-secret').update(ts).digest('hex');
    res.cookie('magis_admin', `${ts}.${sig}`, { httpOnly: true, path: '/', maxAge: 3600000 }).send('dev admin cookie set');
  });
}
host.use(app);
host.get('/admin', (req, res) => res.redirect(307, '/api/ui/app'));
host.get('/admin/login', (req, res) => res.redirect(307, '/api/ui/login'));
host.use('/uploads', express.static(path.join(__dirname, 'data', 'uploads')));
host.use(express.static(__dirname, { extensions: ['html'] }));
const port = process.env.PORT || 3000;
host.listen(port, () => console.log(`http://localhost:${port}  order → /order  admin → /admin`));
// Mock-data ticker (admin → Settings → Mock data). No-op unless switched on; MOCK_TICKER=0 disables the loop entirely.
if (process.env.MOCK_TICKER !== '0') setInterval(() => require('./api/_lib/mock').tick().catch(e => console.error('mock tick', e.message)), 30000);
