/**
 * Plain colour words for player-facing copy (review P1-20): "#86C25A" → "Green". Nearest of a
 * small named palette, by hue / lightness / saturation.
 */
export function colourName(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return "Colour";
  const n = parseInt(m[1]!, 16);
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (l > 0.92) return "White";
  if (l < 0.1) return "Black";
  if (s < 0.15) return l > 0.65 ? "Light grey" : l < 0.3 ? "Dark grey" : "Grey";
  let h = 0;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  if (h < 15 || h >= 345) return l < 0.35 ? "Dark red" : l > 0.75 ? "Pink" : "Red";
  if (h < 40) return l < 0.4 ? "Brown" : "Orange";
  if (h < 65) return l < 0.35 ? "Olive" : "Yellow";
  if (h < 160) return "Green";
  if (h < 195) return "Teal";
  if (h < 255) return "Blue";
  if (h < 290) return "Purple";
  return "Pink";
}

/** "material.baseColour" → "colour", "transform.position" → "position". */
export function fieldWords(path: string): string {
  const last = path.split(".").pop() ?? path;
  const map: Record<string, string> = { baseColour: "colour", baseColor: "colour", colour: "colour", position: "position", scale: "size", rotation: "rotation", name: "name", roughness: "finish", metalness: "finish", emissive: "glow" };
  return map[last] ?? last.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
}
