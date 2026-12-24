// Copies clients/shared/connection-screen.js to every place that ships it. Run after editing it.
'use strict';
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'clients/shared/connection-screen.js'), 'utf8').replace(/\r\n/g, '\n');
const START = '<script id="connectionScreen">\n';
const END = '</script><!-- /connectionScreen -->';
for (const dir of ['clients/windows-px8/ui', 'clients/tizen', 'clients/webos']) {
  fs.writeFileSync(path.join(root, dir, 'connection-screen.js'), source);
}
const page = path.join(root, 'web/index.html');
const raw = fs.readFileSync(page, 'utf8');
const eol = raw.includes('\r\n') ? '\r\n' : '\n';
const html = raw.replace(/\r\n/g, '\n');
const a = html.indexOf(START);
const b = html.indexOf(END);
if (a < 0 || b < a) throw new Error('web/index.html lost its connectionScreen markers');
fs.writeFileSync(page, (html.slice(0, a + START.length) + source + html.slice(b)).replace(/\n/g, eol));
console.log('connection screen copied to 4 clients');
