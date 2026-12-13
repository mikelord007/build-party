/**
 * Screen-space VFX for gameplay cues (spec 10.8): coin burst with a "+100" float when a chest opens,
 * score sparkles, checkpoint flash, win confetti. DOM particles projected from the world point, so
 * they cost nothing in the renderer; reduced motion keeps the text and drops the particles.
 */
import { type CSSProperties, useEffect, useState } from "react";
import type { WorldView } from "../engine/worldView";
import type { GameplayClient } from "./client";

interface Burst {
  id: number;
  kind: "coins" | "confetti" | "sparkle" | "checkpoint";
  x: number;
  y: number;
  text: string | null;
  at: number;
}

let seq = 0;
const LIFE_MS: Record<Burst["kind"], number> = { coins: 1400, confetti: 2600, sparkle: 1100, checkpoint: 900 };
const CONFETTI = ["var(--player-1)", "var(--player-2)", "var(--player-3)", "var(--player-4)", "var(--player-5)", "var(--player-6)", "var(--bp-gold-500)"];

export function Vfx({ client, view, reduced }: { client: GameplayClient; view: WorldView; reduced: boolean }) {
  const [bursts, setBursts] = useState<Burst[]>([]);
  useEffect(
    () =>
      client.onCue((c) => {
        if (c.type !== "burst") return;
        const canvas = document.querySelector("[data-testid=world-canvas]")?.getBoundingClientRect();
        const w = canvas?.width ?? window.innerWidth;
        const h = canvas?.height ?? window.innerHeight;
        let x = w / 2;
        let y = h * 0.42;
        if (c.position) {
          const p = view.project(c.position);
          if (p) {
            x = p.x;
            y = p.y;
          }
        } else if (c.kind === "sparkle") {
          x = w / 2;
          y = h * 0.3;
        }
        const b: Burst = { id: ++seq, kind: c.kind, x, y, text: c.text ?? null, at: performance.now() };
        setBursts((list) => [...list.slice(-12), b]);
        setTimeout(() => setBursts((list) => list.filter((q) => q.id !== b.id)), LIFE_MS[c.kind]);
      }),
    [client, view],
  );
  if (!bursts.length) return null;
  return (
    <div className={`play-vfx${reduced ? " is-calm" : ""}`} aria-hidden="true" data-testid="vfx">
      {bursts.map((b) => (
        <div key={b.id} className={`vfx vfx--${b.kind}`} style={{ left: b.x, top: b.y }} data-kind={b.kind}>
          {!reduced && b.kind === "coins" && Array.from({ length: 14 }, (_, i) => <span key={i} className="vfx__coin" style={particle(i, 14, 70, 120)} />)}
          {!reduced && b.kind === "sparkle" && Array.from({ length: 8 }, (_, i) => <span key={i} className="vfx__spark" style={particle(i, 8, 30, 50)} />)}
          {!reduced && b.kind === "checkpoint" && <span className="vfx__ring" />}
          {b.text && <span className="vfx__text">{b.text}</span>}
        </div>
      ))}
      {!reduced &&
        bursts
          .filter((b) => b.kind === "confetti")
          .map((b) => (
            <div key={`c${b.id}`} className="vfx-confetti">
              {Array.from({ length: 48 }, (_, i) => (
                <span key={i} className="vfx__confetti" style={{ left: `${(i * 37) % 100}%`, background: CONFETTI[i % CONFETTI.length], animationDelay: `${(i % 12) * 60}ms`, "--drift": `${((i * 53) % 120) - 60}px`, "--spin": `${(i * 97) % 720}deg` } as CSSProperties} />
              ))}
            </div>
          ))}
    </div>
  );
}

/** Deterministic spread for particle i of n (direction + distance + delay) as CSS vars. */
function particle(i: number, n: number, minR: number, maxR: number): CSSProperties {
  const a = (i / n) * Math.PI * 2 + (i % 3) * 0.3;
  const r = minR + ((i * 37) % (maxR - minR));
  return { "--dx": `${Math.cos(a) * r}px`, "--dy": `${Math.sin(a) * r * 0.8 - 40}px`, animationDelay: `${(i % 4) * 25}ms` } as CSSProperties;
}
