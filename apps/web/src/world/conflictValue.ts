/**
 * Plain words for a value on the conflict card: never braces, arrays or 16-digit numbers.
 *   move / transform  -> "at 42 m west, 12.5 m north, 30 m up · turned 157° · scaled to 1.5×"
 *   (with the other side's value) -> "4.5 m east of theirs" first
 *   colours           -> "Green" (colourName, review P1-20)
 *   anything unknown  -> "a different value"
 */
import { colourName } from "./colourName";

type V3 = [number, number, number];
type Quat = [number, number, number, number];
interface TransformLike {
  position?: V3;
  rotation?: Quat;
  scale?: V3;
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isV3 = (v: unknown): v is V3 => Array.isArray(v) && v.length === 3 && v.every(isNum);
const isQuat = (v: unknown): v is Quat => Array.isArray(v) && v.length === 4 && v.every(isNum);
const isHex = (v: unknown): v is string => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** 1 decimal at most, no trailing ".0". */
export function num(v: number): string {
  const r = Math.round(v * 10) / 10;
  return String(Object.is(r, -0) ? 0 : r);
}

/** Yaw (turn about the vertical axis) of a quaternion, in whole degrees 0..359. */
export function yawDeg(q: Quat): number {
  const [x, y, z, w] = q;
  const yaw = Math.atan2(2 * (w * y + x * z), 1 - 2 * (x * x + y * y));
  return ((Math.round((yaw * 180) / Math.PI) % 360) + 360) % 360;
}

function axis(v: number, pos: string, neg: string): string | null {
  const r = Math.round(v * 10) / 10;
  if (r === 0) return null;
  return `${num(Math.abs(r))} m ${r > 0 ? pos : neg}`;
}

/** "42 m west, 12.5 m north, 30 m up" (x east, z north, y up). */
export function placeWords(p: V3): string {
  const parts = [axis(p[0], "east", "west"), axis(p[2], "north", "south"), axis(p[1], "up", "down")].filter(Boolean);
  return parts.length ? parts.join(", ") : "the centre";
}

function sizeWords(s: V3): string | null {
  if (s.every((x) => Math.abs(x - 1) < 0.005)) return null;
  if (Math.abs(s[0] - s[1]) < 0.005 && Math.abs(s[1] - s[2]) < 0.005) return `scaled to ${num(s[0])}×`;
  return `scaled to ${num(s[0])} × ${num(s[1])} × ${num(s[2])}`;
}

function transformOf(v: unknown): TransformLike | null {
  if (!isObj(v)) return null;
  const t = isObj(v["transform"]) ? (v["transform"] as Record<string, unknown>) : v;
  const out: TransformLike = {};
  if (isV3(t["position"])) out.position = t["position"];
  if (isQuat(t["rotation"])) out.rotation = t["rotation"];
  if (isV3(t["scale"])) out.scale = t["scale"];
  return out.position || out.rotation || out.scale ? out : null;
}

function transformWords(t: TransformLike, other: TransformLike | null, otherName: string): string {
  const parts: string[] = [];
  if (t.position && other?.position) {
    const d: V3 = [t.position[0] - other.position[0], t.position[1] - other.position[1], t.position[2] - other.position[2]];
    const rel = placeWords(d);
    if (rel !== "the centre") parts.push(`${rel} of ${otherName}`);
  }
  if (t.position) parts.push(`at ${placeWords(t.position)}`);
  if (t.rotation) {
    const yaw = yawDeg(t.rotation);
    const otherYaw = other?.rotation ? yawDeg(other.rotation) : null;
    if (otherYaw !== null && otherYaw !== yaw) {
      const delta = ((yaw - otherYaw + 540) % 360) - 180;
      parts.push(`turned ${Math.abs(delta)}° ${delta > 0 ? "left" : "right"} of ${otherName}`);
    } else if (yaw !== 0) parts.push(`turned ${yaw}°`);
  }
  if (t.scale) {
    const s = sizeWords(t.scale);
    if (s) parts.push(s);
    else if (other?.scale && sizeWords(other.scale)) parts.push("normal size");
  }
  return parts.length ? parts.join(" · ") : "where it was";
}

/**
 * Describe `value` for a field in plain words. `other` (the other side's value) lets moves read as
 * a relative difference ("4.5 m east of Maya's").
 */
export function describeValue(field: string, value: unknown, other?: unknown, otherName = "theirs"): string {
  const last = field.split(".").pop() ?? field;
  if (value === null || value === undefined) return field === "id" || field === "children" ? "a different version" : "removed";
  if (isHex(value)) return colourName(value);
  if (typeof value === "boolean") return value ? "on" : "off";
  if (last === "position" && isV3(value)) return transformWords({ position: value }, isV3(other) ? { position: other } : null, otherName);
  if (last === "scale" && isV3(value)) return sizeWords(value) ?? "normal size";
  if (last === "rotation" && isQuat(value)) return transformWords({ rotation: value }, isQuat(other) ? { rotation: other } : null, otherName);
  const t = field === "transform" || last === "transform" ? transformOf(value) : null;
  if (t) return transformWords(t, transformOf(other), otherName);
  if (isNum(value)) return num(value);
  if (typeof value === "string") {
    const s = value.trim();
    if (s && s.length <= 60 && !/[{}[\]]/.test(s) && !/\d{8,}/.test(s)) return s;
  }
  return "a different value";
}
