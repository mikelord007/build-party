// Exports favicon-16.png on the pixel grid (design review P2-25: the plain 16 px render of
// favicon.svg is soft, every edge a half-covered pixel).
// Run: PLAYWRIGHT_DIR=apps/web node apps/web/public/brand/_tools/export-favicon-16.cjs
//
// How: favicon.svg is drawn at 32x supersampling, then each 16x16 output pixel takes the colour of
// the favicon palette entry that covers most of it (no blended in-between colours), fully opaque
// when the shape covers at least 45% of the pixel and transparent otherwise. Small facets keep their
// colour (the plurality wins inside the pixel), so the two pieces, the seam and the rock stay readable.
const fs = require('node:fs');
const path = require('node:path');
const { loadPlaywright } = require('./_pw.cjs');

const BRAND = path.resolve(__dirname, '..');
const SIZE = 16;
const SS = 32; // supersampling per output pixel
const COVER = 0.45;

/** Fill colours inside <g id="id">...</g> of the favicon SVG. */
function groupColours(svg, id) {
  const m = svg.match(new RegExp(`<g id="${id}">([\\s\\S]*?)</g>`));
  return m ? [...m[1].matchAll(/fill="(#[0-9A-Fa-f]{6})"/g)].map((x) => x[1].toUpperCase()) : [];
}

async function main() {
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const svg = fs.readFileSync(path.join(BRAND, 'favicon.svg'), 'utf8');
  const palette = [...new Set([...svg.matchAll(/fill="(#[0-9A-Fa-f]{6})"/g)].map((m) => m[1].toUpperCase()))];
  const b64 = await page.evaluate(
    async ({ svg, palette, pieceA, pieceB, SIZE, SS, COVER }) => {
      const big = SIZE * SS;
      const img = new Image();
      img.src = URL.createObjectURL(new Blob([svg.replace('<svg ', `<svg width="${big}" height="${big}" `)], { type: 'image/svg+xml' }));
      await img.decode();
      const c = new OffscreenCanvas(big, big);
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0, big, big);
      const src = g.getImageData(0, 0, big, big).data;
      const groups = palette.map((h) => (pieceA.includes(h) ? 'a' : pieceB.includes(h) ? 'b' : 'rock'));
      const pal = palette.map((h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]);
      const out = new OffscreenCanvas(SIZE, SIZE);
      const og = out.getContext('2d');
      const px = og.createImageData(SIZE, SIZE);
      for (let y = 0; y < SIZE; y++)
        for (let x = 0; x < SIZE; x++) {
          const votes = new Array(pal.length).fill(0);
          let covered = 0;
          for (let sy = 0; sy < SS; sy++)
            for (let sx = 0; sx < SS; sx++) {
              const i = ((y * SS + sy) * big + (x * SS + sx)) * 4;
              const a = src[i + 3] / 255;
              if (a < 0.5) continue;
              covered++;
              let best = 0;
              let bd = Infinity;
              for (let k = 0; k < pal.length; k++) {
                const d = (src[i] - pal[k][0]) ** 2 + (src[i + 1] - pal[k][1]) ** 2 + (src[i + 2] - pal[k][2]) ** 2;
                if (d < bd) {
                  bd = d;
                  best = k;
                }
              }
              votes[best]++;
            }
          const o = (y * SIZE + x) * 4;
          if (covered / (SS * SS) < COVER) continue;
          // The seam between the two pieces is under a pixel wide at this size: a pixel that both
          // pieces share substantially is left empty, so they read as two pieces, not one blob.
          const share = (g) => votes.reduce((s, v, k) => s + (groups[k] === g ? v : 0), 0) / covered;
          if (share('a') > 0.15 && share('b') > 0.15) continue;
          const k = votes.indexOf(Math.max(...votes));
          px.data[o] = pal[k][0];
          px.data[o + 1] = pal[k][1];
          px.data[o + 2] = pal[k][2];
          px.data[o + 3] = 255;
        }
      og.putImageData(px, 0, 0);
      const buf = new Uint8Array(await (await out.convertToBlob({ type: 'image/png' })).arrayBuffer());
      let s = '';
      for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      return btoa(s);
    },
    { svg, palette, pieceA: groupColours(svg, 'piece-a'), pieceB: groupColours(svg, 'piece-b'), SIZE, SS, COVER },
  );
  fs.writeFileSync(path.join(BRAND, 'favicon-16.png'), Buffer.from(b64, 'base64'));
  console.log('exported favicon-16.png 16x16 (pixel grid)');
  await browser.close();
}

if (require.main === module) main();
module.exports = { exportFavicon16: main };
