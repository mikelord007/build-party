// Exports every PNG in the brand folder from the SVG sources.
// Run: node apps/web/public/brand/_tools/export-pngs.cjs
// (run build-svgs.cjs first if you changed the geometry)
const fs = require('node:fs');
const path = require('node:path');
const { loadPlaywright } = require('./_pw.cjs');
const { C, SYMBOL, markGeometry, markSvg, wordmarkSvg, STROKE } = require('./build-svgs.cjs');

const BRAND = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(BRAND, name), 'utf8');

// ---------------------------------------------------------------- share image
// 1200x630, built from the same mark and lettering as the logo, so no font is needed.
function ogSvg() {
  const wm = wordmarkSvg('Build Party', C.cream, C.coral, '      ');
  const tag = wordmarkSvg('Build worlds together', '#FFE2B8', C.gold, '      ');
  const symScale = 1.9;
  const wmScale = 1.2;
  const tagScale = 0.45;
  const tree = (x, y, s, a, b) =>
    `<g transform="translate(${x} ${y}) scale(${s})"><rect x="-3" y="-8" width="6" height="12" fill="#2A1638"/><polygon points="0,-62 17,-30 -17,-30" fill="${b}"/><polygon points="0,-62 0,-30 -17,-30" fill="${a}"/><polygon points="0,-44 22,-6 -22,-6" fill="${b}"/><polygon points="0,-44 0,-6 -22,-6" fill="${a}"/></g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630" width="1200" height="630">
  <title>Build Party. Build worlds together</title>
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#1F1338"/>
      <stop offset="0.38" stop-color="#4A2560"/>
      <stop offset="0.6" stop-color="#B0486C"/>
      <stop offset="0.72" stop-color="#F0795C"/>
      <stop offset="0.8" stop-color="#FFB563"/>
    </linearGradient>
    <linearGradient id="water" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#E9786A"/>
      <stop offset="0.35" stop-color="#8E4374"/>
      <stop offset="1" stop-color="#2B1A4A"/>
    </linearGradient>
    <radialGradient id="halo" cx="0.5" cy="0.5" r="0.5">
      <stop offset="0" stop-color="#FFE7A8" stop-opacity="0.9"/>
      <stop offset="0.45" stop-color="#FFB563" stop-opacity="0.35"/>
      <stop offset="1" stop-color="#FFB563" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="shade" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#1A0F30" stop-opacity="0.62"/>
      <stop offset="0.55" stop-color="#1A0F30" stop-opacity="0.18"/>
      <stop offset="0.8" stop-color="#1A0F30" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <g id="sky">
    <rect width="1200" height="630" fill="url(#sky)"/>
    <g id="stars" fill="#FFE9C9">
      <path d="M150 70l4 4-4 4-4-4z" opacity=".7"/><path d="M420 48l3 3-3 3-3-3z" opacity=".5"/><path d="M640 96l3 3-3 3-3-3z" opacity=".55"/>
      <path d="M1010 60l4 4-4 4-4-4z" opacity=".6"/><path d="M820 36l3 3-3 3-3-3z" opacity=".45"/><path d="M1120 150l3 3-3 3-3-3z" opacity=".4"/><path d="M300 130l3 3-3 3-3-3z" opacity=".4"/>
    </g>
    <circle id="sun-halo" cx="985" cy="330" r="340" fill="url(#halo)"/>
    <circle id="sun" cx="985" cy="318" r="104" fill="#FFE7A8"/>
    <g id="clouds" fill="#FF9C7A" opacity=".5">
      <polygon points="560,300 640,286 742,292 800,304 700,312 600,310"/>
      <polygon points="980,250 1060,238 1160,246 1200,256 1200,264 1040,262"/>
    </g>
  </g>
  <g id="far-hills">
    <polygon points="0,470 0,410 90,372 170,398 260,350 350,402 450,384 520,420 600,470" fill="#7B3B6E"/>
    <polygon points="260,350 350,402 300,470 200,470" fill="#69305F"/>
    <polygon points="470,470 590,404 680,430 760,470" fill="#8A4374"/>
  </g>
  <g id="water">
    <rect y="470" width="1200" height="160" fill="url(#water)"/>
    <g id="sun-reflection" fill="#FFE1A0">
      <rect x="910" y="478" width="150" height="6" rx="3" opacity=".85"/>
      <rect x="932" y="494" width="118" height="6" rx="3" opacity=".7"/>
      <rect x="900" y="512" width="150" height="6" rx="3" opacity=".5"/>
      <rect x="948" y="532" width="96" height="6" rx="3" opacity=".38"/>
      <rect x="922" y="556" width="130" height="6" rx="3" opacity=".25"/>
      <rect x="960" y="584" width="70" height="6" rx="3" opacity=".16"/>
    </g>
  </g>
  <g id="castle-island" transform="translate(80 0)">
    <polygon points="700,474 760,430 840,388 905,352 962,384 1040,420 1120,452 1200,440 1200,474" fill="#3C2157"/>
    <polygon points="905,352 962,384 1040,420 1120,452 1200,440 1200,474 930,474" fill="#2E1848"/>
    <polygon points="760,430 840,388 905,352 880,400 800,440" fill="#5A2E6A"/>
    <g id="castle" fill="#2A1540">
      <rect x="868" y="300" width="74" height="60"/>
      <rect x="852" y="272" width="26" height="92"/>
      <rect x="932" y="282" width="26" height="82"/>
      <polygon points="848,272 865,236 882,272"/>
      <polygon points="928,282 945,250 962,282"/>
      <rect x="872" y="290" width="10" height="10"/><rect x="892" y="290" width="10" height="10"/><rect x="912" y="290" width="10" height="10"/>
      <rect x="863.500" y="214" width="3" height="24"/>
    </g>
    <polygon id="castle-flag" points="867,214 886,220 867,227" fill="${C.gold}"/>
    <rect id="castle-window" x="899" y="322" width="12" height="18" rx="6" fill="#FFC24B"/>
    <ellipse cx="950" cy="476" rx="250" ry="5" fill="#241238" opacity=".55"/>
  </g>
  <g id="near-shore">
    <polygon points="0,630 0,560 70,540 170,556 260,584 330,630" fill="#241238"/>
    <polygon points="1200,630 1200,546 1130,560 1050,592 990,630" fill="#241238"/>
    ${tree(60, 548, 1.25, '#3A1F52', '#2A1540')}
    ${tree(128, 556, 0.9, '#3A1F52', '#2A1540')}
    ${tree(1150, 558, 1.3, '#3A1F52', '#2A1540')}
    ${tree(1085, 580, 0.85, '#3A1F52', '#2A1540')}
  </g>
  <rect id="legibility-shade" width="1200" height="630" fill="url(#shade)"/>
  <g id="lockup" transform="translate(84 128)">
    <g id="symbol" transform="translate(-14 -24) scale(${symScale})">
${markSvg(markGeometry(SYMBOL), 'colour', '      ')}
    </g>
    <g id="wordmark" transform="translate(196 50) scale(${wmScale})" fill="none" stroke="${C.cream}" stroke-width="${STROKE}" stroke-linecap="round" stroke-linejoin="round">
${wm.svg}
    </g>
    <g id="tagline" transform="translate(200 196) scale(${tagScale})" fill="none" stroke="#FFE2B8" stroke-width="${STROKE * 0.86}" stroke-linecap="round" stroke-linejoin="round">
${tag.svg}
    </g>
  </g>
</svg>
`;
}

async function shot(browser, svg, w, h, out, transparent) {
  const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  const sized = svg.replace('<svg ', `<svg width="${w}" height="${h}" style="display:block" `);
  await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">${sized}</body></html>`);
  await page.screenshot({ path: path.join(BRAND, out), omitBackground: !!transparent, clip: { x: 0, y: 0, width: w, height: h } });
  await page.close();
  console.log('exported', out, `${w}x${h}`);
}

(async () => {
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ headless: true });
  const icon = read('app-icon.svg');
  const fav = read('favicon.svg');
  await shot(browser, icon, 512, 512, 'app-icon-512.png');
  await shot(browser, icon, 192, 192, 'app-icon-192.png');
  await shot(browser, icon, 180, 180, 'apple-touch-icon.png');
  await shot(browser, fav, 32, 32, 'favicon-32.png', true);
  const og = ogSvg();
  fs.writeFileSync(path.join(__dirname, 'og-image.source.svg'), og);
  await shot(browser, og.replace(' width="1200" height="630"', ''), 1200, 630, 'og-image.png');
  await browser.close();
  // 16 px is snapped to the pixel grid (a plain render is soft): see export-favicon-16.cjs.
  await require('./export-favicon-16.cjs').exportFavicon16();
})();
