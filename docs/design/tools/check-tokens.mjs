// Checks apps/web/src/styles/tokens.css against WCAG 2.1 AA contrast and
// checks that the eight player colours stay apart for common colour-vision
// deficiencies. No dependencies.
// Run: node docs/design/tools/check-tokens.mjs        (exit code 1 on failure)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contrast, over, simulate, deltaE } from './colour-lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const css = fs.readFileSync(path.resolve(here, '../../../apps/web/src/styles/tokens.css'), 'utf8');

// tokens from the first :root block and from the paper scope
const rootBlock = css.slice(css.indexOf(':root {'), css.indexOf('[data-time-of-day="dawn"]'));
const paperBlock = css.slice(css.indexOf('.surface-paper,'), css.indexOf('/* -------------------------------------------------------- global behaviour'));
const parse = (block) => Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
const root = parse(rootBlock);
const paper = { ...root, ...parse(paperBlock) };
const resolve = (map, name) => {
  let v = map[name];
  if (v === undefined) throw new Error('missing token ' + name);
  const ref = /^var\((--[\w-]+)(?:,\s*var\((--[\w-]+)\))?\)$/.exec(v);
  if (ref) return resolve(map, map[ref[1]] !== undefined ? ref[1] : ref[2]);
  return v;
};
const hex = (map, name) => {
  const v = resolve(map, name);
  if (!/^#[0-9a-f]{6}$/i.test(v)) throw new Error(`${name} is not a hex colour: ${v}`);
  return v;
};
const alphaOf = (v) => { const m = /rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)/.exec(v); return { hex: '#' + [m[1], m[2], m[3]].map((n) => (+n).toString(16).padStart(2, '0')).join(''), a: +m[4] }; };

let failed = 0;
const rows = [];
function check(label, fg, bg, min) {
  const c = contrast(fg, bg);
  const ok = c >= min;
  if (!ok) failed += 1;
  rows.push(`${ok ? 'pass' : 'FAIL'}  ${c.toFixed(2).padStart(5)} (min ${min})  ${label}  ${fg} on ${bg}`);
}

// ---- dusk surfaces
const D = (n) => hex(root, n);
for (const bg of ['--surface-page', '--surface-solid', '--surface-raised', '--surface-sunken']) {
  check(`text-primary on ${bg}`, D('--text-primary'), D(bg), 4.5);
  check(`text-secondary on ${bg}`, D('--text-secondary'), D(bg), 4.5);
  check(`text-muted on ${bg}`, D('--text-muted'), D(bg), 4.5);
  check(`text-link on ${bg}`, D('--text-link'), D(bg), 4.5);
  for (const s of ['success', 'warning', 'danger', 'info', 'working']) check(`status-${s} on ${bg}`, D(`--status-${s}`), D(bg), 4.5);
}
check('text-primary on surface-hover', D('--text-primary'), D('--surface-hover'), 4.5);
check('text-secondary on surface-hover', D('--text-secondary'), D('--surface-hover'), 4.5);
check('text-primary on surface-pressed', D('--text-primary'), D('--surface-pressed'), 4.5);

// ---- glass over the brightest and the most saturated scene colours
const scenes = { white: '#FFFFFF', 'sun disc': D('--world-sun-disc'), horizon: D('--world-sky-horizon'), snow: D('--world-snow'), 'day sky': '#D8F0F8' };
for (const g of ['--surface-glass', '--surface-glass-strong']) {
  const { hex: gh, a } = alphaOf(root[g]);
  for (const [sn, sc] of Object.entries(scenes)) {
    const bg = over(gh, a, sc);
    check(`text-primary on ${g} over ${sn}`, D('--text-primary'), bg, 4.5);
    check(`text-secondary on ${g} over ${sn}`, D('--text-secondary'), bg, 4.5);
    check(`text-link on ${g} over ${sn}`, D('--text-link'), bg, 4.5);
    // status colours are text-safe on glass-strong; on regular glass they are icons and dots only (3:1), next to primary text
    for (const s of ['success', 'warning', 'danger', 'info', 'working']) check(`status-${s} ${g === '--surface-glass' ? 'icon' : 'text'} on ${g} over ${sn}`, D(`--status-${s}`), bg, g === '--surface-glass' ? 3 : 4.5);
  }
}
{ // icon-only glass: 3:1 for graphical objects
  const { hex: gh, a } = alphaOf(root['--surface-glass-light']);
  check('icon (text-primary) on surface-glass-light over white', D('--text-primary'), over(gh, a, '#FFFFFF'), 3);
}

// ---- actions
check('action-primary-text on action-primary', D('--action-primary-text'), D('--action-primary'), 4.5);
check('action-primary-text on action-primary-hover', D('--action-primary-text'), D('--action-primary-hover'), 4.5);
check('action-primary-text on action-primary-pressed', D('--action-primary-text'), D('--action-primary-pressed'), 4.5);
check('action-secondary-text on action-secondary', D('--action-secondary-text'), D('--action-secondary'), 4.5);
check('action-secondary-text on action-secondary-pressed', D('--action-secondary-text'), D('--action-secondary-pressed'), 4.5);
check('action-danger-text on action-danger', D('--action-danger-text'), D('--action-danger'), 4.5);
check('text-inverse on mode-build', D('--text-inverse'), D('--mode-build'), 4.5);
check('text-inverse on mode-play', D('--text-inverse'), D('--mode-play'), 4.5);
check('action-primary as a shape on surface-solid', D('--action-primary'), D('--surface-solid'), 3);
check('focus ring on dusk-900', D('--focus-ring-color'), D('--bp-dusk-900'), 3);
check('focus ring colour against its contrast band', D('--focus-ring-color'), D('--focus-ring-contrast'), 3);
check('border-strong (composited) on surface-solid', over('#FFF6E9', 0.36, D('--surface-solid')), D('--surface-solid'), 3);

// ---- paper
const P = (n) => hex(paper, n);
for (const bg of ['--surface-solid', '--surface-raised', '--surface-sunken', '--surface-hover']) {
  check(`paper text-primary on ${bg}`, P('--text-primary'), P(bg), 4.5);
  check(`paper text-secondary on ${bg}`, P('--text-secondary'), P(bg), 4.5);
  if (bg !== '--surface-hover') check(`paper text-muted on ${bg}`, P('--text-muted'), P(bg), 4.5);
  check(`paper text-link on ${bg}`, P('--text-link'), P(bg), 4.5);
  if (bg !== '--surface-hover') for (const s of ['success', 'warning', 'danger', 'info', 'working']) check(`paper status-${s} on ${bg}`, P(`--status-${s}`), P(bg), 4.5);
}
check('paper focus ring on paper', P('--focus-ring-color'), P('--surface-solid'), 3);
check('paper border-strong (composited) on paper', over('#2B1A3F', 0.56, P('--surface-solid')), P('--surface-solid'), 3);
check('action-primary-text on action-primary (paper)', P('--action-primary-text'), P('--action-primary'), 4.5);

// ---- player colours
const players = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ n, name: root[`--player-${n}-name`].replace(/"/g, ''), solid: D(`--player-${n}`), on: D(`--player-${n}-on`), bright: D(`--player-${n}-bright`), deep: D(`--player-${n}-deep`) }));
for (const p of players) {
  check(`player-${p.n}-on on player-${p.n} (${p.name})`, p.on, p.solid, 4.5);
  check(`player-${p.n}-bright on surface-solid`, p.bright, D('--surface-solid'), 4.5);
  check(`player-${p.n}-bright on surface-raised`, p.bright, D('--surface-raised'), 4.5);
  check(`player-${p.n}-deep on paper`, p.deep, P('--surface-solid'), 4.5);
  check(`player-${p.n}-deep on paper-sunken`, p.deep, P('--surface-sunken'), 4.5);
}
console.log(rows.join('\n'));

console.log('\nPlayer colour separation, solid colours (OKLab distance x100; 11 or more wanted, about 2 is just noticeable)');
const MIN_SEP = 11;
for (const kind of ['normal', 'protan', 'deutan', 'tritan']) {
  const list = [];
  for (let i = 0; i < 8; i += 1) for (let j = i + 1; j < 8; j += 1) list.push([deltaE(simulate(players[i].solid, kind), simulate(players[j].solid, kind)), `${players[i].name}/${players[j].name}`]);
  list.sort((a, b) => a[0] - b[0]);
  const ok = list[0][0] >= MIN_SEP;
  if (!ok) failed += 1;
  console.log(`${ok ? 'pass' : 'FAIL'}  ${kind.padEnd(7)} closest pairs: ${list.slice(0, 3).map((r) => `${r[1]} ${r[0].toFixed(1)}`).join(', ')}`);
}
// The -bright and -deep text variants are squeezed into a narrow lightness band to
// reach 4.5:1, so they are NOT reliably distinguishable from each other. They must
// always sit next to the solid swatch, the shape glyph or the player's name.
console.log(failed ? `\n${failed} check(s) failed` : `\nAll ${rows.length} contrast checks and 4 separation checks passed`);
process.exit(failed ? 1 : 0);
