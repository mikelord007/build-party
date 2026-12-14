/**
 * Honest progress while Home creates a world: the server's own creation steps (`POST /api/worlds`
 * streamed as SSE `step` events), each with its label, status and how long it took on the server.
 * Before the first step arrives (and between steps) there is only an indeterminate bar with the
 * elapsed time: the server reports a step when it is done, so nothing is ticked ahead of it. When
 * the server answers with plain JSON instead, its `steps` are shown once the answer is in.
 */
import type { WorldCreateStep } from "@buildparty/protocol";
import { Icon } from "../ui/icons";
import { Working, useElapsed } from "./shared";

export function stepTime(ms: number | null): string {
  if (ms === null) return "";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`;
}

export function CreateProgress({ active = true, steps = [], finished = false, failed = false }: { active?: boolean; steps?: readonly WorldCreateStep[]; finished?: boolean; failed?: boolean }) {
  const seconds = useElapsed(active && !finished && !failed);
  if (!active && steps.length === 0) return null;
  return (
    <div className="create-progress" data-testid="create-progress" data-state={failed ? "failed" : finished ? "done" : "working"}>
      {steps.length > 0 && (
        <ol className="create-steps" aria-label="Creating your world">
          {steps.map((s) => (
            <li key={s.key} className={`create-step create-step--${s.status}`} data-testid="create-step" data-key={s.key} data-status={s.status}>
              <span className="create-step__mark" aria-hidden="true">
                {s.status === "done" ? <Icon.Check size={14} /> : s.status === "failed" ? <Icon.X size={14} /> : <span className="create-step__dot" />}
              </span>
              <span className="create-step__text">
                <span className="create-step__label">{s.label}</span>
                {s.detail && <span className="create-step__detail">{s.detail}</span>}
              </span>
              <span className="create-step__ms">{s.status === "pending" ? "next" : stepTime(s.ms)}</span>
              <span className="sr-only"> ({s.status === "pending" ? "starts after the world opens" : s.status})</span>
            </li>
          ))}
        </ol>
      )}
      {active && !finished && !failed && (
        <Working label="Creating your world" line={steps.length ? "Working on the next step…" : "Asking the server to make your world…"} seconds={seconds} />
      )}
    </div>
  );
}

export default CreateProgress;
