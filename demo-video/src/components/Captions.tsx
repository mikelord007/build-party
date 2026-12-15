import React from "react";
import { useCurrentFrame } from "remotion";
import { CAPTIONS } from "../config/timeline";
import { ramp } from "../motion";
import { C, LEDGE, TYPE } from "../theme";
import type { ResolvedVo } from "../timeline/resolve";

type Chunk = { text: string; from: number; to: number; italic: string[] };

const MAX_CHARS = 88; // two lines of ~44

const splitText = (text: string): string[] => {
  const sentences = text.match(/[^.?!]+[.?!]+["”]?|[^.?!]+$/g)?.map((s) => s.trim()) ?? [text];
  const out: string[] = [];
  let cur = "";
  for (const s of sentences) {
    if ((cur + " " + s).trim().length <= MAX_CHARS) cur = (cur + " " + s).trim();
    else {
      if (cur) out.push(cur);
      if (s.length <= MAX_CHARS) cur = s;
      else {
        // Split a long sentence at the comma or word nearest its middle.
        const mid = s.length / 2;
        let best = -1;
        for (let i = 0; i < s.length; i++) if (s[i] === "," && (best < 0 || Math.abs(i - mid) < Math.abs(best - mid))) best = i;
        if (best < 0 || Math.abs(best - mid) > s.length * 0.3) best = s.lastIndexOf(" ", mid);
        out.push(s.slice(0, best + 1).trim());
        cur = s.slice(best + 1).trim();
      }
    }
  }
  if (cur) out.push(cur);
  return out;
};

export const toChunks = (vo: ResolvedVo[]): Chunk[] =>
  vo.flatMap((v) => {
    const parts = splitText(v.text);
    const total = parts.reduce((a, p) => a + p.length, 0);
    let acc = 0;
    return parts.map((p) => {
      const from = v.from + Math.round((acc / total) * v.durationInFrames);
      acc += p.length;
      const to = v.from + Math.round((acc / total) * v.durationInFrames);
      return { text: p, from, to, italic: v.italic ?? [] };
    });
  });

/** Voiceover subtitles (3.9). Scene-local frames. */
export const Captions: React.FC<{ vo: ResolvedVo[] }> = ({ vo }) => {
  const frame = useCurrentFrame();
  if (CAPTIONS.mode === "never") return null;
  const lines = CAPTIONS.mode === "whenNoVoiceover" ? vo.filter((v) => !v.present) : vo;
  const chunks = toChunks(lines);
  const idx = chunks.findIndex((c) => frame >= c.from && frame < c.to + 8);
  if (idx < 0) return null;
  const c = chunks[idx];
  const prev = chunks[idx - 1];
  const next = chunks[idx + 1];
  const continuousIn = prev && c.from - prev.to <= 20;
  const continuousOut = next && next.from - c.to <= 20;
  const plateIn = continuousIn ? 1 : ramp(frame, c.from, c.from + 6);
  const plateOut = continuousOut ? 0 : ramp(frame, c.to, c.to + 8);
  if (continuousOut && frame >= next.from) return null;
  const textIn = ramp(frame, c.from, c.from + 4);
  const italic = new Set(c.italic);
  return (
    <div style={{ position: "absolute", left: 0, right: 0, bottom: 1080 - 1008, display: "flex", justifyContent: "center", pointerEvents: "none", zIndex: 50 }}>
      <div
        style={{
          maxWidth: 1200,
          padding: "14px 28px",
          borderRadius: 16,
          background: C.dusk900,
          border: `3px solid ${C.plateOutline}`,
          boxShadow: LEDGE,
          textAlign: "center",
          opacity: plateIn * (1 - plateOut),
          translate: `0px ${(1 - plateIn) * 10 + plateOut * 12}px`,
        }}
      >
        <div style={{ ...TYPE.caption, color: C.cream, maxWidth: 44 * 21, opacity: textIn, translate: `0px ${(1 - textIn) * 6}px`, textWrap: "balance" }}>
          {c.text.split(" ").map((w, i) => (
            <span key={i} style={{ fontStyle: italic.has(w) ? "italic" : "normal" }}>
              {w}{" "}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
};
