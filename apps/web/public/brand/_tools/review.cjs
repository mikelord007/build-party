// Renders a review contact sheet of the brand assets.
// Run: node apps/web/public/brand/_tools/review.cjs
// Output: apps/web/public/brand/_review/contact-sheet.png (+ mobile.png)
const fs = require('node:fs');
const path = require('node:path');
const { loadPlaywright } = require('./_pw.cjs');

const BRAND = path.resolve(__dirname, '..');
const REVIEW = path.join(BRAND, '_review');
const svg = (name) => fs.readFileSync(path.join(BRAND, name), 'utf8');
const uri = (name) => 'data:image/svg+xml;base64,' + Buffer.from(svg(name)).toString('base64');
const png = (name) => {
  const p = path.join(BRAND, name);
  return fs.existsSync(p) ? 'data:image/png;base64,' + fs.readFileSync(p).toString('base64') : '';
};

const LIGHT = '#FFF6E9';
const DARK = '#1E1430';

function sheet() {
  const zoom = (name, px, bg, k) =>
    `<figure><div class="zoom" style="background:${bg};width:${px * k}px;height:${px * k}px"><img src="${uri(name)}" width="${px}" height="${px}" style="transform:scale(${k});transform-origin:0 0;image-rendering:pixelated"></div><figcaption>${name} @ ${px}px, x${k}</figcaption></figure>`;
  const real = (name, px, bg) =>
    `<figure><div class="real" style="background:${bg}"><img src="${uri(name)}" width="${px}" height="${px}"></div><figcaption>${px}px actual</figcaption></figure>`;
  const pngZoom = (name, px, k) =>
    png(name) ? `<figure><div class="zoom" style="width:${px * k}px;height:${px * k}px"><img src="${png(name)}" width="${px * k}" height="${px * k}" style="image-rendering:pixelated"></div><figcaption>${name} x${k}</figcaption></figure>` : '';
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  body{margin:0;font:13px/1.4 system-ui,sans-serif;color:#2B1A3F;background:#EDE6DA}
  h2{font-size:13px;letter-spacing:.08em;text-transform:uppercase;margin:0 0 10px;opacity:.7}
  section{padding:20px 24px;border-bottom:1px solid #d8cfbf}
  .row{display:flex;gap:20px;align-items:flex-end;flex-wrap:wrap}
  figure{margin:0} figcaption{font-size:11px;opacity:.7;margin-top:4px}
  .panel{padding:36px 44px;border-radius:12px;display:flex;align-items:center;justify-content:center}
  .zoom{overflow:hidden;border-radius:6px}
  .real{padding:10px;border-radius:6px;display:inline-block;line-height:0}
  .photo{background:linear-gradient(180deg,#3a2a6a 0%,#c85a6a 55%,#ffb25e 100%)}
  </style></head><body>
  <section><h2>Logo on light and dark</h2><div class="row">
    <div class="panel" style="background:${LIGHT}"><img src="${uri('logo-light.svg')}" height="96"></div>
    <div class="panel" style="background:${DARK}"><img src="${uri('logo-dark.svg')}" height="96"></div>
  </div><div class="row" style="margin-top:16px">
    <div class="panel" style="background:#fff;padding:14px 18px"><img src="${uri('logo-light.svg')}" height="32"></div>
    <div class="panel" style="background:#000;padding:14px 18px"><img src="${uri('logo-dark.svg')}" height="32"></div>
    <div class="panel photo" style="padding:14px 18px"><img src="${uri('logo-dark.svg')}" height="40"></div>
    <div class="panel" style="background:${LIGHT};padding:14px 18px"><img src="${uri('logo-light.svg')}" height="24"></div>
    <div class="panel" style="background:${DARK};padding:14px 18px"><img src="${uri('logo-dark.svg')}" height="24"></div>
  </div></section>
  <section><h2>Symbol</h2><div class="row">
    <div class="panel" style="background:${LIGHT}"><img src="${uri('symbol.svg')}" height="220"></div>
    <div class="panel" style="background:${DARK}"><img src="${uri('symbol.svg')}" height="220"></div>
    <div class="panel" style="background:${LIGHT};color:#2B1A3F"><img src="${uri('symbol-mono.svg')}" height="220"></div>
    <div class="panel" style="background:#2B1A3F"><div style="color:#FFF6E9;width:220px;height:220px">${svg('symbol-mono.svg').replace('color="#2B1A3F"', '')}</div></div>
    <div class="panel photo"><img src="${uri('symbol.svg')}" height="120"></div>
  </div><div class="row" style="margin-top:16px">
    ${[64, 48, 40, 32, 24].map((s) => real('symbol.svg', s, LIGHT)).join('')}
    ${[64, 48, 40, 32, 24].map((s) => real('symbol.svg', s, DARK)).join('')}
    ${[48, 32, 24].map((s) => real('symbol-mono.svg', s, LIGHT)).join('')}
  </div></section>
  <section><h2>Favicon at 16 and 32 (zoomed) and actual size</h2><div class="row">
    ${zoom('favicon.svg', 16, LIGHT, 12)}${zoom('favicon.svg', 16, DARK, 12)}${zoom('favicon.svg', 16, '#ffffff', 12)}
    ${zoom('favicon.svg', 32, LIGHT, 6)}${zoom('favicon.svg', 32, DARK, 6)}
    ${pngZoom('favicon-16.png', 16, 12)}${pngZoom('favicon-32.png', 32, 6)}
  </div><div class="row" style="margin-top:16px">
    ${real('favicon.svg', 16, '#fff')}${real('favicon.svg', 16, '#dee1e6')}${real('favicon.svg', 16, '#202124')}${real('favicon.svg', 32, '#fff')}${real('favicon.svg', 32, '#202124')}
    ${zoom('symbol.svg', 16, LIGHT, 12)}${zoom('symbol.svg', 32, LIGHT, 6)}
  </div></section>
  <section><h2>App icon and masks</h2><div class="row">
    <img src="${uri('app-icon.svg')}" width="200" height="200">
    <img src="${uri('app-icon.svg')}" width="200" height="200" style="border-radius:22.5%">
    <img src="${uri('app-icon.svg')}" width="200" height="200" style="border-radius:50%">
    <img src="${uri('app-icon.svg')}" width="96" height="96" style="border-radius:22.5%">
    <img src="${uri('app-icon.svg')}" width="60" height="60" style="border-radius:22.5%">
    <img src="${uri('app-icon.svg')}" width="40" height="40" style="border-radius:22.5%">
  </div></section>
  ${png('og-image.png') ? `<section><h2>Share image 1200x630</h2><img src="${png('og-image.png')}" width="800"></section>` : ''}
  </body></html>`;
}

function mobile() {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>
  body{margin:0;font:13px system-ui,sans-serif}
  .bar{display:flex;align-items:center;gap:10px;padding:10px 14px}
  .hero{padding:28px 20px;text-align:center}
  </style></head><body>
  <div style="background:${LIGHT}"><div class="bar"><img src="${uri('logo-light.svg')}" height="28"></div><div class="hero"><img src="${uri('logo-light.svg')}" style="width:78%"></div></div>
  <div style="background:${DARK}"><div class="bar"><img src="${uri('logo-dark.svg')}" height="28"></div><div class="hero"><img src="${uri('logo-dark.svg')}" style="width:78%"></div>
  <div class="bar"><img src="${uri('symbol.svg')}" height="32"><img src="${uri('symbol.svg')}" height="24"><img src="${uri('favicon.svg')}" height="16"><img src="${uri('favicon.svg')}" height="32"></div></div>
  </body></html>`;
}

(async () => {
  const { chromium } = loadPlaywright();
  fs.mkdirSync(REVIEW, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1500, height: 900 }, deviceScaleFactor: 1 });
  await page.setContent(sheet());
  await page.screenshot({ path: path.join(REVIEW, 'contact-sheet.png'), fullPage: true });
  const m = await browser.newPage({ viewport: { width: 360, height: 640 }, deviceScaleFactor: 2 });
  await m.setContent(mobile());
  await m.screenshot({ path: path.join(REVIEW, 'mobile-360.png'), fullPage: true });
  await browser.close();
  console.log('review sheets written to', REVIEW);
})();
