/**
 * Small shared pieces for the gallery UI: lazy loaders (Home stays light; the API clients and the
 * protocol schemas load after first paint, like Home's own create flow), the elapsed-seconds hook for
 * honest indeterminate progress, the cover (real picture over designed art of the world) and the
 * indeterminate progress bar.
 */
import { useEffect, useState } from "react";
import type { CoverLook } from "@buildparty/protocol";
import { CoverArt } from "./CoverArt";
import { coverTone, elapsedCopy } from "./model";
import "./gallery.css";

export const loadBranching = () => import("../branching/api");
export const loadApiClient = () => import("../lib/apiClient");
export const loadIdentity = () => import("../net/identity");

/** Seconds since `active` became true (0 while inactive), ticking once a second. */
export function useElapsed(active: boolean): number {
  const [sec, setSec] = useState(0);
  useEffect(() => {
    if (!active) {
      setSec(0);
      return;
    }
    const t0 = Date.now();
    setSec(0);
    const t = setInterval(() => setSec(Math.floor((Date.now() - t0) / 1000)), 1000);
    return () => clearInterval(t);
  }, [active]);
  return sec;
}

/**
 * Cover: the release's picture when the server has one, drawn over designed art of the world
 * (CoverArt: its sky, time of day, terrain and landmark from `look`, seeded by `seed`). The art is
 * also the loading state (the picture fades in over it, lazily loaded) and the fallback when there
 * is no picture or it fails to load. Never a fake screenshot. Decorative (the card carries the name).
 */
export function Cover({ seed, url, look, className, gone }: { seed: string; /** The game's name (the art never prints it; kept for callers). */ title: string; url?: string | null; look?: CoverLook | null; className?: string; gone?: boolean }) {
  const [state, setState] = useState<"loading" | "loaded" | "broken">("loading");
  useEffect(() => setState("loading"), [url]);
  const tone = coverTone(seed);
  const showImg = !!url && state !== "broken";
  const cls = ["gal-cover", `gal-cover--${tone}`, gone && "is-gone", className].filter(Boolean).join(" ");
  return (
    <span className={cls} aria-hidden="true" data-placeholder={showImg ? undefined : "true"} data-cover-state={showImg ? state : "art"}>
      <CoverArt look={look} seed={seed} className="gal-cover__art" />
      {showImg && <img className="gal-cover__img" src={url} alt="" loading="lazy" decoding="async" onLoad={() => setState("loaded")} onError={() => setState("broken")} />}
    </span>
  );
}

/** Indeterminate progress (no aria-valuenow: we don't know how far along the server is). */
export function Working({ label, line, seconds, testId }: { label: string; line: string; seconds: number; testId?: string }) {
  return (
    <div className="gal-working" data-testid={testId}>
      <div className="gal-working__bar" role="progressbar" aria-label={label}>
        <span className="gal-working__fill" data-motion="essential" />
      </div>
      <p className="gal-working__line">
        <span>{line}</span>
        <span className="gal-working__time">
          {elapsedCopy(seconds)}
        </span>
      </p>
    </div>
  );
}

/** Padlock for redacted lineage nodes (the icon set has none; same stroke style). */
export function LockGlyph({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  );
}
