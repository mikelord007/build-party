// Build Party brand: SVG source of truth.
//
// The mark is drawn on a 2:1 isometric grid, so the geometry is computed here and
// written out as plain, hand-editable SVG (named groups, no rasters, no fonts).
// Run:  node apps/web/public/brand/_tools/build-svgs.cjs
// Then: node apps/web/public/brand/_tools/export-pngs.cjs
const fs = require('node:fs');
const path = require('node:path');

const OUT = path.resolve(__dirname, '..');

// ---------------------------------------------------------------- colours
const C = {
  coral: '#FF6B4A',
  coralSide: '#E04E2E',
  coralDeep: '#B93A20',
  teal: '#16B8A6',
  tealSide: '#0E9488',
  tealDeep: '#0A7269',
  gold: '#FFC24B',
  violet: '#8263D9',
  violetMid: '#6A4CC2',
  violetDeep: '#4D3497',
  ink: '#2B1A3F',
  cream: '#FFF6E9',
  dusk: '#1E1430',
};

const r = (n) => Math.round(n * 100) / 100;
const pts = (list) => list.map(([x, y]) => `${r(x)},${r(y)}`).join(' ');

// ---------------------------------------------------------------- the mark
// Geometry of "Snap Island": two congruent L-shaped pieces that lock into one
// floating island, with a pennant planted on top.
//   opts.cx, opts.ty   top corner of the island's upper face
//   opts.hw, opts.hh   half width / half height of the upper face (2:1 iso)
//   opts.slab          thickness of the pieces
//   opts.gap           gap between pieces, in face units (0..1)
//   opts.rock          depth of the rock under the island (0 = none)
//   opts.flag          pennant height above the face (0 = none)
function markGeometry(o) {
  const iso = (u, v, dy = 0) => [o.cx + o.hw * (u - v), o.ty + o.hh * (u + v) + dy];
  const g = o.gap;
  const s1 = o.s1 ?? 0.36;
  const s2 = o.s2 ?? 0.64;
  const k = o.k ?? 0.5; // where the seam steps
  const h = o.slab;

  // upper faces
  const topB = [
    [0, 0], [1, 0], [1, s2 - g], [k + g, s2 - g], [k + g, s1 - g], [0, s1 - g],
  ].map(([u, v]) => iso(u, v));
  const topA = [
    [0, s1 + g], [k - g, s1 + g], [k - g, s2 + g], [1, s2 + g], [1, 1], [0, 1],
  ].map(([u, v]) => iso(u, v));

  // side walls (only the two front edges are visible)
  const wallALeft = [iso(0, 1), iso(1, 1), iso(1, 1, h), iso(0, 1, h)];
  const wallARight = [iso(1, s2 + g), iso(1, 1), iso(1, 1, h), iso(1, s2 + g, h)];
  const wallBRight = [iso(1, 0), iso(1, s2 - g), iso(1, s2 - g, h), iso(1, 0, h)];
  // the little inner wall of piece B that shows in the seam's step is hidden by A.

  // rock underneath: three low-poly facets with a blunt, uneven keel
  let rockL = null;
  let rockR = null;
  let rockM = null;
  let rockAll = null;
  if (o.rock > 0) {
    const d = h + (o.rockGap ?? 3);
    const inset = o.rockInset ?? 0.14;
    const L = iso(inset, 1, d);
    const B = iso(1, 1, d);
    const R = iso(1, inset, d);
    const P1 = [o.cx + (o.keel1Dx ?? -9), B[1] + o.rock];
    const P2 = [o.cx + (o.keel2Dx ?? 15), B[1] + o.rock * (o.keel2 ?? 0.55)];
    rockL = [L, B, P1];
    rockR = [B, R, P2];
    rockM = [B, P1, P2];
    rockAll = [L, B, R, P2, P1];
  }

  // pennant
  let pole = null;
  let pennant = null;
  if (o.flag > 0) {
    const [fx, fy] = iso(o.flagU ?? 0.3, o.flagV ?? 0.12);
    const pw = o.poleW ?? 4;
    const top = fy - o.flag;
    pole = { x: fx - pw / 2, y: top, w: pw, h: o.flag + 1, rx: pw / 2 };
    const ph = o.pennantH ?? 15;
    const pl = o.pennantL ?? 19;
    pennant = [[fx + pw / 2 + 1.5, top + 0.5], [fx + pw / 2 + 1.5 + pl, top + 0.5 + ph / 2], [fx + pw / 2 + 1.5, top + 0.5 + ph]];
  }
  return { topA, topB, wallALeft, wallARight, wallBRight, rockL, rockR, rockM, rockAll, pole, pennant };
}

function markSvg(geo, mode = 'colour', indent = '  ') {
  const one = mode !== 'colour' ? mode : null; // single colour (mono) when a colour string is passed
  const f = (c) => (one ? one : c);
  const join = 'stroke-linejoin="round"';
  // a hair of same-colour stroke rounds the low-poly corners so they stay crisp, not spiky
  const poly = (id, p, fill, sw = 1.6) =>
    `${indent}  <polygon id="${id}" points="${pts(p)}" fill="${fill}" stroke="${fill}" stroke-width="${sw}" ${join}/>`;
  const out = [];
  if (geo.rockL) {
    out.push(`${indent}<g id="rock">`);
    if (one) {
      out.push(poly('rock-solid', geo.rockAll, one));
    } else {
      out.push(poly('rock-keel', geo.rockM, C.violetDeep, 1));
      out.push(poly('rock-left', geo.rockL, C.violet, 1));
      out.push(poly('rock-right', geo.rockR, C.violetMid, 1));
    }
    out.push(`${indent}</g>`);
  }
  out.push(`${indent}<g id="piece-b">`);
  out.push(poly('piece-b-side', geo.wallBRight, f(C.tealDeep), one ? 0 : 1.6));
  out.push(poly('piece-b-top', geo.topB, f(C.teal)));
  out.push(`${indent}</g>`);
  out.push(`${indent}<g id="piece-a">`);
  out.push(poly('piece-a-side-left', geo.wallALeft, f(C.coralSide), one ? 0 : 1.6));
  out.push(poly('piece-a-side-right', geo.wallARight, f(C.coralDeep), one ? 0 : 1.6));
  out.push(poly('piece-a-top', geo.topA, f(C.coral)));
  out.push(`${indent}</g>`);
  if (geo.pole) {
    const p = geo.pole;
    out.push(`${indent}<g id="pennant">`);
    out.push(`${indent}  <rect id="pennant-pole" x="${r(p.x)}" y="${r(p.y)}" width="${r(p.w)}" height="${r(p.h)}" rx="${r(p.rx)}" fill="${f(C.gold)}"/>`);
    out.push(poly('pennant-flag', geo.pennant, f(C.gold)));
    out.push(`${indent}</g>`);
  }
  return out.join('\n');
}

// mono needs the faces of each piece to separate by gaps rather than by shade
function monoGeometry(o) {
  const geo = markGeometry(o);
  const lift = o.monoLift ?? 3.2; // gap between upper faces and side walls
  const down = (p, d) => p.map(([x, y]) => [x, y + d]);
  const sx = o.monoSplit ?? 1.7;
  geo.wallALeft = down(geo.wallALeft, lift).map(([x, y], i) => [i === 1 || i === 2 ? x - sx : x, y]);
  geo.wallARight = down(geo.wallARight, lift).map(([x, y], i) => [i === 1 || i === 2 ? x + sx : x, y]);
  geo.wallBRight = down(geo.wallBRight, lift);
  if (geo.rockAll) geo.rockAll = down(geo.rockAll, lift);
  return geo;
}

// ---------------------------------------------------------------- the wordmark
// Custom monoline lettering drawn as stroked centre-lines (round caps and joins).
// No font is involved: it renders identically everywhere and stays editable.
// Metrics: cap height 0..60, x-height 20..60, descender to 78, stroke 11.
const GLYPH = {
  B: { w: 31, d: 'M0 0V60M0 0H13a15 15 0 0 1 0 30H0M0 30H16a15 15 0 0 1 0 30H0' },
  u: { w: 30, d: 'M0 20V45a15 15 0 0 0 30 0V20M30 20V60' },
  i: { w: 0, d: 'M0 22V60', dot: [0, 3.5] },
  l: { w: 9, d: 'M0 0V51a9 9 0 0 0 9 9' },
  d: { w: 34, d: 'M34 40a17 20 0 1 0-34 0a17 20 0 1 0 34 0M34 0V60' },
  P: { w: 30, d: 'M0 60V0H13a17 17 0 0 1 0 34H0' },
  a: { w: 34, d: 'M34 40a17 20 0 1 0-34 0a17 20 0 1 0 34 0M34 20V60' },
  r: { w: 17, d: 'M0 20V60M0 37a17 17 0 0 1 17-17' },
  t: { w: 22, d: 'M9 5V49a11 11 0 0 0 11 11h2M0 20H21' },
  // extra letters, used only by the tagline "Build worlds together"
  w: { w: 40, d: 'M0 20V47a10 13 0 0 0 20 0V32M20 47a10 13 0 0 0 20 0V20' },
  o: { w: 34, d: 'M34 40a17 20 0 1 0-34 0a17 20 0 1 0 34 0' },
  s: { w: 25, d: 'M24 29C22 23 18 20 13 20C6 20 2 24 2 30C2 44 25 36 25 50C25 56 20 60 13 60C7 60 3 57 0 51' },
  g: { w: 34, d: 'M34 40a17 20 0 1 0-34 0a17 20 0 1 0 34 0M34 20V64a14 14 0 0 1-14 14H9' },
  e: { w: 34, d: 'M0 40H34a17 20 0 1 0-5 14' },
  h: { w: 30, d: 'M0 0V60M0 36a15 16 0 0 1 30 0V60' },
  y: { w: 30, d: 'M0 20V43a15 15 0 0 0 30 0V20M30 20V64a14 14 0 0 1-14 14H9' },
};
const STROKE = 11;
const GAP = 19.5; // centre-line to centre-line gap between letters
const SPACE = 37;
const KERN = { rt: -5, Pa: -2, ty: -2, il: 1, ui: 1, wo: -2, og: 0, ge: 0, et: -1, th: 0, er: 0, ds: 0 };

function wordmark(text) {
  let x = 0;
  const parts = [];
  let prev = '';
  for (const ch of text) {
    if (ch === ' ') { x += SPACE - GAP; prev = ''; continue; }
    const gl = GLYPH[ch];
    x += KERN[prev + ch] ?? 0;
    parts.push({ ch, x, gl });
    x += gl.w + GAP;
    prev = ch;
  }
  return { parts, width: x - GAP };
}

function wordmarkSvg(text, ink, accent, indent = '    ') {
  const { parts, width } = wordmark(text);
  const words = text.split(' ');
  const lines = [];
  let n = 0;
  words.forEach((w, wi) => {
    lines.push(`${indent}<g id="word-${wi + 1}-${w.toLowerCase()}">`);
    for (let k = 0; k < w.length; k += 1) {
      const p = parts[n];
      n += 1;
      lines.push(`${indent}  <path id="w${wi + 1}-${k + 1}-${p.ch}" transform="translate(${r(p.x)} 0)" d="${p.gl.d}"/>`);
      if (p.gl.dot) {
        const [dx, dy] = p.gl.dot;
        const s = 7.6;
        lines.push(`${indent}  <path id="w${wi + 1}-${k + 1}-i-dot" transform="translate(${r(p.x)} 0)" d="M${dx} ${dy - s}L${dx + s} ${dy}L${dx} ${dy + s}L${dx - s} ${dy}Z" fill="${accent}" stroke="${accent}" stroke-width="2.4"/>`);
      }
    }
    lines.push(`${indent}</g>`);
  });
  return { svg: lines.join('\n'), width };
}

// ---------------------------------------------------------------- files
const SYMBOL = { cx: 48, ty: 27, hw: 41, hh: 20.5, slab: 10, gap: 0.035, rock: 13, rockInset: 0.16, flag: 26, pennantH: 16, pennantL: 21, poleW: 4.4 };
const SYMBOL_DESC = 'Two interlocking building pieces, coral and teal, snap together into one floating island with a pennant planted on top.';

function symbolFile() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" role="img" aria-labelledby="bp-symbol-title">
  <title id="bp-symbol-title">Build Party</title>
  <desc>${SYMBOL_DESC}</desc>
  <g id="symbol">
${markSvg(markGeometry(SYMBOL), 'colour', '    ')}
  </g>
</svg>
`;
}

function monoFile() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" role="img" aria-labelledby="bp-mono-title" color="${C.ink}">
  <title id="bp-mono-title">Build Party</title>
  <desc>Single-colour Build Party symbol. It draws in currentColor: set the CSS color property to recolour it.</desc>
  <g id="symbol-mono">
${markSvg(monoGeometry({ ...SYMBOL, gap: 0.045, rock: 9.5 }), 'currentColor', '    ')}
  </g>
</svg>
`;
}

const FAVICON = { cx: 16, ty: 3.6, hw: 14.8, hh: 7.5, slab: 5.2, gap: 0.055, rock: 6, rockGap: 1.2, rockInset: 0.2, keel1Dx: -2.5, keel2Dx: 5, keel2: 0.6, flag: 0 };
function faviconFile() {
  const geo = markGeometry(FAVICON);
  const body = markSvg(geo, 'colour', '    ').replace(/stroke-width="1(\.6)?"/g, 'stroke-width="0.5"');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <title>Build Party</title>
  <desc>Simplified Build Party symbol for 16 and 32 pixel use: the two pieces and the rock, no pennant.</desc>
  <g id="favicon">
${body}
  </g>
</svg>
`;
}

function logoFile(theme) {
  const ink = theme === 'dark' ? C.cream : C.ink;
  const wm = wordmarkSvg('Build Party', ink, C.coral, '    ');
  const scale = 0.62;
  const wmX = 112;
  const wmY = 30;
  const W = Math.ceil(wmX + (wm.width + STROKE / 2) * scale + 6);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} 96" role="img" aria-labelledby="bp-logo-${theme}-title">
  <title id="bp-logo-${theme}-title">Build Party</title>
  <desc>Build Party logo for ${theme} backgrounds: the Snap Island symbol followed by the Build Party wordmark.</desc>
  <g id="symbol">
${markSvg(markGeometry(SYMBOL), 'colour', '    ')}
  </g>
  <!-- Wordmark: custom monoline lettering stored as stroked paths. No font is needed. -->
  <g id="wordmark" transform="translate(${wmX} ${wmY}) scale(${scale})" fill="none" stroke="${ink}" stroke-width="${STROKE}" stroke-linecap="round" stroke-linejoin="round">
${wm.svg}
  </g>
</svg>
`;
}

function appIconFile() {
  // Full-bleed square: the OS applies its own mask. Art stays inside the central 80% (maskable safe zone).
  const geo = markGeometry({ cx: 256, ty: 172, hw: 162, hh: 81, slab: 40, gap: 0.035, rock: 60, rockGap: 12, keel1Dx: -36, keel2Dx: 60, flag: 96, poleW: 17, pennantH: 62, pennantL: 80 });
  const body = markSvg(geo, 'colour', '    ').replace(/stroke-width="1(\.6)?"/g, 'stroke-width="5"');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <title>Build Party</title>
  <desc>Build Party app icon: the Snap Island symbol floating in a dusk sky.</desc>
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#2A1A4A"/>
      <stop offset="0.62" stop-color="#5A2A5E"/>
      <stop offset="1" stop-color="#C24E4A"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.5" cy="0.98" r="0.62">
      <stop offset="0" stop-color="#FFB25E" stop-opacity="0.85"/>
      <stop offset="1" stop-color="#FFB25E" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <g id="background">
    <rect id="sky-fill" width="512" height="512" fill="url(#sky)"/>
    <rect id="sun-glow" width="512" height="512" fill="url(#glow)"/>
  </g>
  <g id="symbol">
${body}
  </g>
</svg>
`;
}

const files = {
  'symbol.svg': symbolFile(),
  'symbol-mono.svg': monoFile(),
  'favicon.svg': faviconFile(),
  'logo-light.svg': logoFile('light'),
  'logo-dark.svg': logoFile('dark'),
  'app-icon.svg': appIconFile(),
};
for (const [name, body] of Object.entries(files)) {
  fs.writeFileSync(path.join(OUT, name), body);
  console.log('wrote', name);
}

module.exports = { C, SYMBOL, markGeometry, markSvg, wordmarkSvg, STROKE };
