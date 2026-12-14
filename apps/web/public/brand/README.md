# Build Party brand assets

The product name is always written **Build Party**: two words, both capitalised. Never "BuildParty", "Build party" or "BP" in user-facing text.

## Concept: Snap Island

Two building pieces, one coral and one teal, lock together along a stepped seam and become a single floating island. A gold pennant is planted on top.

- **Two pieces, one world.** The pieces are congruent: each is the other rotated by half a turn. Nobody owns the bigger half. The stepped seam is the "snap", the moment a friend's piece clicks into yours.
- **A world, not a widget.** The rock underneath and the hard-faceted, flat-shaded faces say low-poly 3D island, the thing you actually make in the product.
- **"Right here."** The pennant is the marker you drop when you point at a spot and tell your agent what to build. It doubles as the party flag.
- **Four colours, four friends.** Coral, teal, gold and violet are also the anchors of the UI palette.

The wordmark is custom monoline lettering with round ends, drawn to match the chunky, friendly geometry of the mark. The dot of the "i" is a small coral block.

## Files

| File | Use |
|---|---|
| `symbol.svg` | The compact mark, full colour, transparent. Works on light and dark. 96 x 96 viewBox. |
| `symbol-mono.svg` | Single-colour mark. Draws in `currentColor` (defaults to ink `#2B1A3F`). Faces are separated by gaps instead of shades. |
| `logo-light.svg` | Symbol + wordmark for light backgrounds (ink wordmark). 384 x 96 viewBox. |
| `logo-dark.svg` | Symbol + wordmark for dark backgrounds and over the 3D world (cream wordmark). |
| `favicon.svg` | Simplified mark for 16 and 32 px: no pennant, thicker pieces, wider seam. 32 x 32 viewBox. |
| `favicon-16.png`, `favicon-32.png` | Raster favicons, transparent, exported from `favicon.svg`. The 16 px one is snapped to the pixel grid (one palette colour per pixel, hard edges) by `_tools/export-favicon-16.cjs`. |
| `app-icon.svg` | Square, full-bleed app icon with dusk-sky background. Art sits inside the central 80% so it survives circular and squircle masks. |
| `app-icon-512.png`, `app-icon-192.png` | PWA manifest icons (safe as `purpose: "any maskable"`). |
| `apple-touch-icon.png` | 180 x 180, opaque. |
| `og-image.png` | 1200 x 630 share and invite preview: logo plus the line "Build worlds together". |
| `_tools/` | Reproducible build and export scripts (below). |
| `_review/contact-sheet.png`, `_review/mobile-360.png` | Review renders: light and dark, 16 and 32 px zooms, masks, phone width. |

Suggested head tags:

```html
<link rel="icon" href="/brand/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/brand/favicon-32.png" sizes="32x32" type="image/png">
<link rel="icon" href="/brand/favicon-16.png" sizes="16x16" type="image/png">
<link rel="apple-touch-icon" href="/brand/apple-touch-icon.png">
<meta property="og:image" content="https://<host>/brand/og-image.png">
<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Build Party. Build worlds together">
<meta name="theme-color" content="#1E1430">
```

## How the SVGs are made

The mark sits on a 2:1 isometric grid, so its coordinates are computed by `_tools/build-svgs.cjs` and written out as plain SVG. The output is ordinary, hand-editable markup: named groups (`#symbol`, `#piece-a`, `#piece-b`, `#rock`, `#pennant`, `#wordmark`, `#word-1-build`, `#word-2-party`), polygons only, no embedded rasters, no filters, no fonts.

**Wordmark: paths, not a font.** Each letter is a centre-line path drawn with an 11-unit round stroke (`#wordmark` carries the stroke attributes). Nothing has to load for it to render and it looks the same on every system. To hand the logo to a tool that cannot stroke paths, outline the strokes there; keep these files as the source.

```sh
node apps/web/public/brand/_tools/build-svgs.cjs     # regenerates the six SVGs
node apps/web/public/brand/_tools/export-pngs.cjs    # regenerates every PNG (also re-runs build-svgs)
node apps/web/public/brand/_tools/review.cjs         # regenerates _review/*.png
```

The PNG and review scripts need Playwright with Chromium. It is deliberately not a dependency of this workspace: `_tools/_pw.cjs` first tries `require('playwright')`, then the folder named by the `PLAYWRIGHT_DIR` environment variable (any folder that contains `node_modules/playwright`). `_tools/og-image.source.svg` is the generated source of the share image, kept for inspection.

## Colour

| Name | Hex | Where in the mark | Token |
|---|---|---|---|
| Coral | `#FF6B4A` | Piece A top (sides `#E04E2E`, `#B93A20`), "i" dot | `--bp-coral-500` |
| Teal | `#16B8A6` | Piece B top (side `#0A7269`) | `--bp-teal-500` |
| Gold | `#FFC24B` | Pennant | `--bp-gold-500` |
| Violet | `#8263D9` | Rock (facets `#6A4CC2`, `#4D3497`) | `--bp-violet-500` |
| Ink | `#2B1A3F` | Wordmark on light, mono mark | `--bp-ink` |
| Cream | `#FFF6E9` | Wordmark on dark, preferred light background | `--bp-cream` |
| Dusk | `#1E1430` | Preferred dark background | `--bp-dusk-900` |

Wordmark contrast: ink on cream 14.8:1, cream on dusk 16.4:1. The colour mark needs no backing shape on cream, white, dusk, black or the in-game sunset sky. On busy or mid-tone photos use `symbol-mono.svg` in cream or ink, or put the logo on a dusk plate.

## Clear space and minimum size

Let **x** be the height of the pennant flag (one sixth of the symbol's height; 16 units in the 96-unit viewBox).

- **Clear space:** keep at least **1x** free on every side of the symbol or the full logo. The viewBox of `symbol.svg` already includes about half of that; add the rest in layout. Nothing else (text, edges, other icons) enters the zone.
- **Minimum sizes:**

| Asset | Minimum | Below that |
|---|---|---|
| Full logo (`logo-*.svg`) | 24 px tall (96 px wide) | use the symbol alone |
| `symbol.svg` (with pennant) | 24 px | use `favicon.svg` |
| `favicon.svg` | 16 px | none: this is the floor |
| `symbol-mono.svg` | 24 px | do not use smaller |

- Standard sizes in the product: home header 44 px tall logo (32 px on phones); invite card 56 px tall logo; in-game menu button 32 px symbol; loading screen 96 px symbol.

## Do not

- Recolour individual pieces, swap the two piece colours, or add gradients, outlines or drop shadows to the mark.
- Rotate, skew, stretch or mirror it. The pennant always flies to the right.
- Set the name in another typeface next to the symbol as a substitute for the wordmark.
- Put the cream wordmark on light surfaces or the ink wordmark on dark ones.
- Animate the pieces apart in a way that leaves them separated at rest. The resting state is always snapped together. (A one-off "snap in" on the loading screen is specified in `docs/design/experience.md`.)

## Accessible names

The SVG files carry `<title>Build Party</title>` so they are named when opened directly, but in the app the surrounding markup decides the name. Use exactly one name per logo.

| Situation | Markup |
|---|---|
| Logo that links home | `<a href="/" aria-label="Build Party home"><img src="/brand/logo-dark.svg" alt=""></a>` or, without an aria-label, `alt="Build Party"` on the image. Not both. |
| Standalone, not a link (invite card, loading screen) | `<img src="/brand/logo-light.svg" alt="Build Party">` |
| Inline SVG | `<svg role="img" aria-label="Build Party">…</svg>`; remove or keep the inner `<title>`, never duplicate it with different text |
| Symbol inside a labelled button (in-game menu) | button gets `aria-label="Build Party menu"`; the image is decorative: `alt=""` or `aria-hidden="true"` |
| Decorative repeats (watermark on a share card, pattern, the symbol next to a visible "Build Party" heading) | `alt=""` for `<img>`, `aria-hidden="true"` and `focusable="false"` for inline SVG |
| Favicon, app icons, share image | no in-page name; set `og:image:alt` to "Build Party. Build worlds together" |

Never use "logo", "image of" or the file name in the accessible name. The name is the product: "Build Party".
