// Open the print studio straight from disk: no server, works offline. (Served at /admin/studio it can also import orders.)
const path = require('path');
const { exec } = require('child_process');

const file = path.join(__dirname, '..', 'api', '_lib', 'ui', 'studio.html');
const cmd = process.platform === 'win32' ? `start "" "${file}"` : process.platform === 'darwin' ? `open "${file}"` : `xdg-open "${file}"`;
exec(cmd, err => { if (err) console.log(`Open this file in Chrome or Edge:\n${file}`); });
console.log(file);
