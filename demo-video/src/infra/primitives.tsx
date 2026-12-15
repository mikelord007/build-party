// Flat-shaded SVG primitives in the 2:1 cut-paper look (spec 1.2 / 1.4).
// Every polygon is stroked with its own fill (1.5px, round joins) to close hairline gaps.

import React from "react";
import { ellipseD, iso, pts, stadiumBottomArcD, stadiumShadeD, stadiumSideD, stadiumTopD, type Pt, type Tones } from "./geom";

export const Poly: React.FC<{ p: Pt[]; fill: string; sw?: number; opacity?: number }> = ({ p, fill, sw = 1.5, opacity }) => (
  <polygon points={pts(p)} fill={fill} stroke={fill} strokeWidth={sw} strokeLinejoin="round" opacity={opacity} />
);

export type PrismSpec = { x: number; y: number; z: number; w: number; d: number; h: number; tones: Tones };

/** Box in world units. o = screen origin, k = unit/32. Draws left, right and top faces. */
export const Prism: React.FC<PrismSpec & { o: Pt; k: number }> = ({ x, y, z, w, d, h, tones, o, k }) => {
  const P = (a: number, b: number, c: number) => iso(a, b, c, o, k);
  const top = [P(x, y, z + h), P(x + w, y, z + h), P(x + w, y + d, z + h), P(x, y + d, z + h)];
  const left = [P(x, y + d, z), P(x + w, y + d, z), P(x + w, y + d, z + h), P(x, y + d, z + h)];
  const right = [P(x + w, y + d, z), P(x + w, y, z), P(x + w, y, z + h), P(x + w, y + d, z + h)];
  return (
    <g>
      <Poly p={left} fill={tones.left} />
      <Poly p={right} fill={tones.right} />
      <Poly p={top} fill={tones.top} />
    </g>
  );
};

/** Square pyramid: only the two front faces are ever visible at this projection. */
export const Pyramid: React.FC<PrismSpec & { o: Pt; k: number; lit?: boolean }> = ({ x, y, z, w, d, h, tones, o, k, lit = true }) => {
  const P = (a: number, b: number, c: number) => iso(a, b, c, o, k);
  const apex = P(x + w / 2, y + d / 2, z + h);
  return (
    <g>
      <Poly p={[P(x, y + d, z), P(x + w, y + d, z), apex]} fill={lit ? tones.top : tones.left} />
      <Poly p={[P(x + w, y + d, z), P(x + w, y, z), apex]} fill={tones.right} />
    </g>
  );
};

/** Vertical cylinder (or stadium when s > 0). (cx, yt) = top-face centre in px, h = height px. */
export const Slab: React.FC<{ cx: number; yt: number; h: number; rx: number; ry?: number; s?: number; tones: Tones; seam?: boolean; noTop?: boolean }> = ({
  cx,
  yt,
  h,
  rx,
  ry = rx / 2,
  s = 0,
  tones,
  seam = true,
  noTop,
}) => {
  const yb = yt + h;
  return (
    <g>
      {h > 0.2 ? (
        <>
          <path d={stadiumSideD(cx, yt, yb, rx, ry, s)} fill={tones.left} stroke={tones.left} strokeWidth={1.5} strokeLinejoin="round" />
          <path d={stadiumShadeD(cx, yt, yb, rx, ry, s)} fill={tones.right} />
          {seam ? <path d={stadiumBottomArcD(cx, yb, rx, ry, s)} fill="none" stroke="#140C22" strokeWidth={3} strokeLinecap="round" /> : null}
        </>
      ) : null}
      {noTop ? null : <path d={stadiumTopD(cx, yt, rx, ry, s)} fill={tones.top} stroke={tones.top} strokeWidth={1.5} />}
    </g>
  );
};

export const Ellipse: React.FC<{ cx: number; cy: number; rx: number; ry: number; fill?: string; stroke?: string; sw?: number; dash?: string; opacity?: number }> = ({
  cx,
  cy,
  rx,
  ry,
  fill = "none",
  stroke,
  sw,
  dash,
  opacity,
}) => <path d={ellipseD(cx, cy, Math.max(0, rx), Math.max(0, ry))} fill={fill} stroke={stroke} strokeWidth={sw} strokeDasharray={dash} opacity={opacity} strokeLinecap="round" />;

/** Rounded diamond (packet / checkpoint tab). */
export const Diamond: React.FC<{ x: number; y: number; size: number; fill: string; stroke?: string; sw?: number; rot?: number }> = ({ x, y, size, fill, stroke, sw = 0, rot = 0 }) => {
  const r = size / 2;
  return (
    <polygon
      points={pts([
        [x, y - r],
        [x + r, y],
        [x, y + r],
        [x - r, y],
      ])}
      fill={fill}
      stroke={stroke ?? fill}
      strokeWidth={stroke ? sw : 2.5}
      strokeLinejoin="round"
      transform={rot ? `rotate(${rot} ${x} ${y})` : undefined}
    />
  );
};

/** Player shape glyph. */
export const Glyph: React.FC<{ shape: "circle" | "triangle" | "none"; x: number; y: number; size: number; fill: string }> = ({ shape, x, y, size, fill }) => {
  if (shape === "none") return <rect x={x - size / 2.4} y={y - size / 2.4} width={size / 1.2} height={size / 1.2} rx={size / 5} fill={fill} />;
  if (shape === "circle") return <circle cx={x} cy={y} r={size / 2} fill={fill} />;
  const r = size / 2;
  return <polygon points={pts([[x, y - r], [x + r * 1.05, y + r * 0.85], [x - r * 1.05, y + r * 0.85]])} fill={fill} stroke={fill} strokeWidth={2} strokeLinejoin="round" />;
};

/** Gold tick tag ("validated"): 22px #3DD68C disc with an ink tick. */
export const TickTag: React.FC<{ x: number; y: number; s?: number }> = ({ x, y, s = 1 }) => (
  <g transform={`translate(${x} ${y}) scale(${s})`}>
    <circle r={13} fill="#140C22" cy={3} />
    <circle r={11} fill="#3DD68C" stroke="#2B1A3F" strokeWidth={2.5} />
    <path d="M -5 0 L -1.5 4 L 5.5 -4" fill="none" stroke="#2B1A3F" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" />
  </g>
);
