/** Loading screen (spec 2.5): symbol, world name, real progress with a live status string. */
import { useEffect, useState } from "react";
import { Button, Progress, cx } from "../ui/primitives";
import { navigate } from "../lib/router";

export function LoadingScreen({ worldName, status, fraction, slot, failed, onRetry, leaving }: {
  worldName: string;
  status: string;
  fraction: number;
  slot: number;
  failed?: string | null;
  onRetry?: () => void;
  leaving?: boolean;
}) {
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    setStalled(false);
    const t = setTimeout(() => setStalled(true), 12000);
    return () => clearTimeout(t);
  }, [fraction, status]);
  return (
    <div className={cx("loading", leaving && "is-leaving")} data-testid="loading-screen">
      <img className="loading__symbol" src="/brand/symbol.svg" alt="" aria-hidden="true" width={96} height={96} />
      <h1 className="loading__world">{worldName}</h1>
      {failed ? (
        <div className="loading__fail" role="alert">
          <p>{failed}</p>
          <div className="row">
            <Button variant="primary" onClick={onRetry}>
              Try again
            </Button>
            <Button onClick={() => navigate("/")}>Go to Home</Button>
          </div>
        </div>
      ) : (
        <>
          <Progress value={fraction} slot={slot} label="Loading the world" />
          <p className="loading__status" aria-live="polite">
            {status}
          </p>
          {stalled && (
            <p className="loading__slow">
              This is taking longer than usual.{" "}
              <Button size="sm" onClick={onRetry}>
                Try again
              </Button>
            </p>
          )}
        </>
      )}
    </div>
  );
}

/** How long each rotating loading line stays up. */
const LINE_MS = 2200;

/** Rotate through `lines` (one at a time), restarting when the set changes. */
export function useRotatingLine(lines: readonly string[]): string {
  const key = lines.join("|");
  const [i, setI] = useState(0);
  useEffect(() => {
    setI(0);
    if (lines.length < 2) return;
    const t = setInterval(() => setI((n) => n + 1), LINE_MS);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return lines.length ? lines[i % lines.length]! : "";
}

/**
 * Spec 2.5 status lines, tied to what is really happening (a small rotating set per stage). Nothing
 * mentions friends unless other people are actually in the world, and agents only when this world's
 * agents really are starting up (`agentsWaking`).
 */
export function loadingLines(stage: "joining" | "device" | "terrain" | "objects" | "ready", hour: number, things: number, opts: { room: boolean; othersHere?: boolean; agentsWaking?: boolean }): string[] {
  const agents = opts.agentsWaking ? ["Waking up your agents…"] : [];
  if (stage === "joining") return ["Opening your world…", ...(opts.othersHere ? ["Opening the door for your friends…"] : [])];
  if (stage === "device") return opts.room ? ["Getting the view ready…", ...(opts.othersHere ? ["Opening the door for your friends…"] : [])] : ["Starting the local sandbox…"];
  if (stage === "terrain") return ["Unpacking the island…", "Shaping the hills…", ...agents];
  if (stage === "objects") return [`Placing ${things} things…`, ...agents];
  const h = ((hour % 24) + 24) % 24;
  if (h >= 20 || h < 5) return ["Lighting the lanterns…"];
  if (h < 8) return ["Waking the birds…"];
  if (h < 17) return ["Turning on the sun…"];
  return ["Setting the sun…"];
}

/** Single-line form (first line of {@link loadingLines}). */
export function loadingStatus(stage: "device" | "terrain" | "objects" | "ready", hour: number, things: number, room: boolean): string {
  return loadingLines(stage, hour, things, { room })[0] ?? "";
}
