/**
 * Job rows and cards (spec 4.7, 4.8), the ghost preview card (Apply / Adjust / Cancel) and the
 * conflict chooser (5.6). Static but real: typed props, callbacks, fixtures in ./fixtures.ts.
 */
import type { JobStatus, JobStep } from "@buildparty/protocol";
import { Badge, Button, Progress, Swatch, cx } from "../ui/primitives";
import { Icon } from "../ui/icons";
import { fieldWords } from "../world/colourName";

/** UI job state: the protocol statuses plus two presentation states from spec 4.8. */
export type JobUiState = JobStatus | "needs-input" | "partial" | "pick";

export interface JobPiece {
  name: string;
  ok: boolean;
  reason?: string;
  canMove?: boolean;
}

export interface JobView {
  jobId: string;
  title: string;
  /** Present participle line for feed rows ("Planting a forest by the lake"). */
  doing: string;
  state: JobUiState;
  progress: number;
  steps: readonly Pick<JobStep, "key" | "label" | "status">[];
  ownerName: string;
  ownerSlot: number;
  mine: boolean;
  provenance: "local" | "cloud" | "fixture";
  pieces?: readonly JobPiece[];
  errorLine?: string;
  stopping?: boolean;
  /** Overrides the state word (e.g. "Partly applied" for a conflict that stopped half way). */
  stateText?: string;
}

export interface JobActions {
  onCancel?: (id: string) => void;
  onRetry?: (id: string) => void;
  onAnswer?: (id: string) => void;
  onApply?: (id: string) => void;
  onAdjust?: (id: string) => void;
  onUndo?: (id: string) => void;
  onDismiss?: (id: string) => void;
  onEditPrompt?: (id: string) => void;
  onRetryMissing?: (id: string) => void;
  onKeepAsIs?: (id: string) => void;
  onRunAgain?: (id: string) => void;
}

const STATE_META: Record<JobUiState, { tone: "muted" | "working" | "warning" | "gold" | "success" | "danger"; icon: keyof typeof Icon }> = {
  queued: { tone: "muted", icon: "Help" },
  planning: { tone: "working", icon: "Spark" },
  generating: { tone: "working", icon: "Block" },
  validating: { tone: "working", icon: "Block" },
  "needs-input": { tone: "warning", icon: "Help" },
  pick: { tone: "warning", icon: "Help" },
  preview: { tone: "gold", icon: "Eye" },
  committing: { tone: "working", icon: "Block" },
  applied: { tone: "success", icon: "Check" },
  partial: { tone: "warning", icon: "Check" },
  failed: { tone: "danger", icon: "X" },
  cancelled: { tone: "muted", icon: "X" },
  conflict: { tone: "warning", icon: "Help" },
};

export function jobStateLabel(j: Pick<JobView, "state" | "progress" | "pieces" | "stopping" | "steps"> & { stateText?: string | undefined }): string {
  if (j.stopping) return "Stopping…";
  if (j.stateText) return j.stateText;
  const done = j.pieces?.filter((p) => p.ok).length ?? 0;
  const total = j.pieces?.length ?? 0;
  switch (j.state) {
    case "queued":
      return "Waiting to start";
    case "planning":
      return "Thinking";
    case "needs-input":
      return "Has a question";
    case "pick":
      return "Waiting for your pick";
    case "generating":
    case "validating": {
      const k = j.steps.filter((s) => s.status === "done").length;
      return j.steps.length > 1 ? `${k} of ${j.steps.length} pieces` : `Building · ${Math.round(j.progress * 100)}%`;
    }
    case "preview":
      return "Ready to review";
    case "committing":
      return "Adding to the world";
    case "applied":
      return "Added";
    case "partial":
      return `Added ${done} of ${total} pieces`;
    case "failed":
      return "Didn't finish";
    case "cancelled":
      return "Cancelled";
    case "conflict":
      // Someone else changed the same thing first and this request was not applied.
      return "Not applied";
  }
}

export function JobStateTag({ job }: { job: JobView }) {
  const m = STATE_META[job.state];
  const I = Icon[m.icon];
  return (
    <span className={cx("job-state", `tone-${m.tone}`)} data-motion={m.tone === "working" ? "essential" : undefined}>
      <I size={14} /> {jobStateLabel(job)}
    </span>
  );
}

function actionsFor(job: JobView, a: JobActions) {
  const id = job.jobId;
  const own = job.mine;
  const btn = (label: string, fn: ((id: string) => void) | undefined, variant: "primary" | "quiet" = "quiet") =>
    own && fn ? (
      <Button key={label} size="sm" variant={variant} onClick={() => fn(id)}>
        {label}
      </Button>
    ) : null;
  switch (job.state) {
    case "queued":
    case "planning":
    case "generating":
    case "validating":
      return job.stopping ? [] : [btn("Cancel", a.onCancel)];
    case "needs-input":
      return [btn("Answer", a.onAnswer, "primary"), btn("Cancel", a.onCancel)];
    case "preview":
      return [btn("Apply", a.onApply, "primary"), btn("Adjust", a.onAdjust), btn("Cancel", a.onCancel)];
    case "applied":
      return [btn("Undo", a.onUndo)];
    case "partial":
      return [btn("Retry missing", a.onRetryMissing, "primary"), btn("Keep as is", a.onKeepAsIs)];
    case "failed":
      return [btn("Retry", a.onRetry, "primary"), btn("Edit prompt", a.onEditPrompt), btn("Dismiss", a.onDismiss)];
    case "cancelled":
      return [btn("Run again", a.onRunAgain)];
    default:
      return [];
  }
}

/** One job, as used in the Progress tab and feed (spec 4.8). */
export function JobRow({ job, actions = {} }: { job: JobView; actions?: JobActions }) {
  const running = ["planning", "generating", "validating", "committing"].includes(job.state);
  return (
    <article className="job-row" aria-label={`${job.mine ? "Your agent" : `${job.ownerName}'s agent`}: ${job.title}, ${jobStateLabel(job)}`} data-testid="job-row">
      <Swatch slot={job.ownerSlot} />
      <div className="job-row__main">
        <div className="job-row__who">
          {job.mine ? "Your agent" : `${job.ownerName}'s agent`} <Badge kind={job.provenance}>{job.provenance === "local" ? "Local" : job.provenance === "cloud" ? "Cloud" : "Fixture"}</Badge>
        </div>
        <div className="job-row__what">{job.doing}</div>
        {running && <Progress value={job.progress} slot={job.ownerSlot} label={`${job.title} progress`} />}
        {job.errorLine && <p className="job-row__error">{job.errorLine}</p>}
      </div>
      <div className="job-row__side">
        <JobStateTag job={job} />
        <div className="job-row__actions">{actionsFor(job, actions)}</div>
      </div>
    </article>
  );
}

/** Job card with the piece list for partial results (spec 4.8 "Failed pieces"). */
export function JobCard({ job, actions = {} }: { job: JobView; actions?: JobActions }) {
  return (
    <section className="job-card glass-strong" role="group" aria-label={`${job.title}: ${jobStateLabel(job)}`} data-testid="job-card">
      <header className="job-card__head">
        <Swatch slot={job.ownerSlot} />
        <h3>
          {job.title} · <JobStateTag job={job} />
        </h3>
      </header>
      {job.steps.length > 0 && (
        <ol className="steps">
          {job.steps.map((s) => (
            <li key={s.key} className={cx("step", `step--${s.status}`)}>
              <span className="step__dot" aria-hidden="true" />
              {s.label}
              <span className="sr-only"> ({s.status})</span>
            </li>
          ))}
        </ol>
      )}
      {job.pieces && (
        <ul className="pieces">
          {job.pieces.map((p) => (
            <li key={p.name} className={cx("piece", !p.ok && "piece--bad")}>
              <span className="piece__mark">{p.ok ? <Icon.Check size={14} /> : "!"}</span>
              <span className="piece__name">{p.name}</span>
              {!p.ok && <span className="piece__reason">Didn't build</span>}
              {!p.ok && job.mine && (
                <span className="piece__actions">
                  <Button size="sm" onClick={() => actions.onRetry?.(job.jobId)}>
                    Retry
                  </Button>
                  {p.canMove && <Button size="sm">Move it</Button>}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {job.errorLine && <p className="job-row__error">{job.errorLine}</p>}
      <footer className="job-card__actions">{actionsFor(job, actions)}</footer>
    </section>
  );
}

export interface GhostPreview {
  jobId: string;
  title: string;
  description: string;
  costFact: string;
  ownerName: string;
  ownerSlot: number;
  mine: boolean;
  waitingMinutes: number;
}

/** Ghost preview card (spec 4.7): Apply / Adjust / Cancel, always in this order. */
export function GhostPreviewCard({ preview, onApply, onAdjust, onCancel }: { preview: GhostPreview; onApply: () => void; onAdjust: () => void; onCancel: () => void }) {
  return (
    <section
      className="ghost-card glass-strong"
      role="group"
      aria-label={`Preview ready: ${preview.title}`}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" && e.target === e.currentTarget && preview.mine) onApply();
      }}
      data-testid="ghost-card"
    >
      <span className="tag tag--preview">Preview</span>
      <h3 className="ghost-card__title">{preview.mine ? preview.title : `${preview.ownerName}'s preview`}</h3>
      <p className="ghost-card__desc">{preview.description}</p>
      <p className="ghost-card__cost">{preview.costFact}</p>
      {preview.waitingMinutes >= 10 && <p className="ghost-card__stale">Still want this?</p>}
      {preview.mine ? (
        <div className="ghost-card__actions">
          <Button variant="primary" size="sm" onClick={onApply}>
            Apply
          </Button>
          <Button size="sm" onClick={onAdjust}>
            Adjust
          </Button>
          <Button size="sm" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      ) : (
        <p className="muted">You can walk through it.</p>
      )}
    </section>
  );
}

export interface ConflictOption {
  id: string;
  valueWords: string;
  /** Literal colour for material conflicts; null shows a neutral thumbnail. */
  colour: string | null;
  authorName: string;
  authorSlot: number;
  when: string;
}

/** Conflict chooser (spec 5.6). Not modal for the world; Escape parks it ("Ask later"). */
export function ConflictCard({ objectName, property, options, canKeepBoth, onUse, onKeepBoth, onLater, onPreview }: {
  objectName: string;
  property: string;
  options: readonly ConflictOption[];
  canKeepBoth: boolean;
  onUse: (id: string) => void;
  onKeepBoth: () => void;
  onLater: () => void;
  onPreview?: (id: string | null) => void;
}) {
  return (
    <section
      className="conflict glass-strong"
      role="dialog"
      aria-label={`Choose a version of ${objectName}`}
      onKeyDown={(e) => {
        if (e.key === "Escape") onLater();
      }}
      data-testid="conflict-card"
    >
      <h3 className="conflict__title">
        Two changes to {objectName}'s {fieldWords(property)}
      </h3>
      <div className="conflict__options">
        {options.map((o) => (
          <button key={o.id} type="button" className="conflict__tile" onClick={() => onUse(o.id)} onPointerEnter={() => onPreview?.(o.id)} onPointerLeave={() => onPreview?.(null)} onFocus={() => onPreview?.(o.id)} onBlur={() => onPreview?.(null)}>
            <span className="conflict__swatch" style={{ background: o.colour ?? "var(--surface-sunken)" }} aria-hidden="true" />
            <span className="conflict__value">{o.valueWords}</span>
            <span className="conflict__who">
              <Swatch slot={o.authorSlot} /> {o.authorName}, {o.when}
            </span>
            <span className="btn btn--quiet btn--sm">Use this</span>
          </button>
        ))}
      </div>
      <footer className="conflict__foot">
        {canKeepBoth && (
          <Button size="sm" onClick={onKeepBoth}>
            Keep both as a copy
          </Button>
        )}
        <button type="button" className="linkish" onClick={onLater}>
          Ask later
        </button>
      </footer>
    </section>
  );
}
