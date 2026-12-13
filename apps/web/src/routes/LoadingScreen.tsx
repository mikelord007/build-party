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

/** Spec 2.5 status strings, from real engine stages. "Finding your friends…" is only used with a room. */
export function loadingStatus(stage: "device" | "terrain" | "objects" | "ready", hour: number, things: number, room: boolean): string {
  if (stage === "device") return room ? "Finding your friends…" : "Starting the local sandbox…";
  if (stage === "terrain") return "Unpacking the island…";
  if (stage === "objects") return `Placing ${things} things…`;
  const h = ((hour % 24) + 24) % 24;
  if (h >= 20 || h < 5) return "Lighting the lanterns…";
  if (h < 8) return "Waking the birds…";
  if (h < 17) return "Turning on the sun…";
  return "Lighting the sunset…";
}
