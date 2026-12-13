/**
 * Small shared pieces for the gallery UI: lazy loaders (Home stays light; the API clients and the
 * protocol schemas load after first paint, like Home's own create flow), the elapsed-seconds hook for
 * honest indeterminate progress, the cover (real thumbnail or a token-only placeholder) and the
 * indeterminate progress bar.
 */
import { useEffect, useState } from "react";
import { coverInitial, coverTone, elapsedCopy } from "./model";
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
 * Cover image: the release thumbnail when the server has one, otherwise a faceted placeholder in a
 * brand tone with the title's initial. Never fake imagery. Decorative (the card carries the name).
 */
export function Cover({ seed, title, url, className, gone }: { seed: string; title: string; url?: string | null; className?: string; gone?: boolean }) {
  const [broken, setBroken] = useState(false);
  const tone = coverTone(seed);
  const cls = ["gal-cover", `gal-cover--${tone}`, gone && "is-gone", className].filter(Boolean).join(" ");
  if (url && !broken)
    return (
      <span className={cls} aria-hidden="true">
        <img className="gal-cover__img" src={url} alt="" loading="lazy" decoding="async" onError={() => setBroken(true)} />
      </span>
    );
  return (
    <span className={cls} aria-hidden="true" data-placeholder="true">
      <span className="gal-cover__initial">{coverInitial(title)}</span>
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
