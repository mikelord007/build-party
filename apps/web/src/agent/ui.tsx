/**
 * Agent / co-creation UI for shared worlds (spec 3.5, 3.6, 4.4-4.8, 10.7): the My agent transcript
 * with inline job cards, prompt-bar notices (disabled reasons, refusals, usage), the Progress tab,
 * feed rows, and the world layer (work areas, agent markers, preview card, clarification card).
 * Everything shown comes from the server; nothing is simulated.
 */
import { type CSSProperties, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { JobStateTag, type JobView } from "../components/jobs";
import { announce } from "../lib/announcer";
import { useStore } from "../lib/store";
import { Badge, Button, Swatch, cx } from "../ui/primitives";
import { Icon } from "../ui/icons";
import type { WorldCtx } from "../world/hud";
import { type AgentController, type WorkArea, agentFor } from "./controller";
import { boxCentre } from "./freeze";
import { type JobModel, RUNNING, conflictInfo, currentLabel, isThinking, failureView, progressGroup, providerBadge, shortState, stepHistory, templateInfo, uiState } from "./model";
import { provenanceOf } from "../lib/provenance";
import { type FailureView, failureNames, pastTense, repairLine, stripIdsAndCoords, uniqueRepairs } from "./failureCopy";
import type { Box, ThreadMessage } from "./types";
import "./agent.css";
import { useSeeding } from "./seeding";

export function useAgent(ctx: WorldCtx): AgentController | null {
  const net = ctx.session.net;
  return useMemo(() => (net ? agentFor(net, ctx.view, ctx.config, ctx.person.id) : null), [net, ctx.view, ctx.config, ctx.person.id]);
}

export function useAgentState(agent: AgentController) {
  return useStore(agent.store);
}

const NO_ROLE = { get: () => "owner", set: () => undefined, subscribe: () => () => undefined } as never;

/** Prompt-bar state for the My agent tab: why it is disabled, adjust mode, and recallable history. */
export function useAgentPrompt(agent: AgentController | null): { disabled: string | null; adjusting: string | null; history: readonly string[] } {
  const s = useStore(agent?.store ?? DUMMY) as Partial<ReturnType<AgentController["store"]["get"]>>;
  useStore(agent?.net.role ?? NO_ROLE);
  if (!agent) return { disabled: null, adjusting: null, history: [] };
  return { disabled: agent.disabledReason(), adjusting: s.adjusting?.label ?? null, history: s.history ?? [] };
}

function slotStyle(slot: number): CSSProperties {
  return { "--pc": `var(--player-${slot})`, "--pc-soft": `var(--player-${slot}-soft)`, "--pc-on": `var(--player-${slot}-on)` } as CSSProperties;
}

/** JobView adapter for the shared job components. */
function viewOf(agent: AgentController, m: JobModel): JobView {
  const who = agent.net.personOf(m.creatorId);
  const pb = providerBadge(m.provider);
  const conflict = conflictInfo(m);
  return {
    jobId: m.jobId,
    title: m.label,
    doing: currentLabel(m),
    // A job that was applied after (on top of) someone else's change reads as added, not as a conflict.
    state: conflict?.applied === "onTop" ? "applied" : uiState(m),
    ...(conflict?.applied === "partial" ? { stateText: "Partly applied" } : {}),
    progress: m.progress,
    steps: m.steps.map((s) => ({ key: s.key, label: s.label, status: s.status })),
    ownerName: who.name,
    ownerSlot: who.slot,
    mine: m.mine,
    provenance: pb.kind,
    ...(m.stopping ? { stopping: true } : {}),
  };
}

/** Provider badge: nothing until the server reports the provider (review P2-04); one badge, no wrapper border (P2-02). */
export function ProviderBadge({ m }: { m: Pick<JobModel, "provider"> & Partial<Pick<JobModel, "own">> }) {
  if (!m.provider && !m.own?.planner) return null;
  if (templateInfo({ provider: m.provider, own: m.own ?? null }).template) {
    const pb = providerBadge({ name: "template" });
    return (
      <span className="agent-provider" title={pb.title} data-testid="agent-provider" data-kind="template">
        <Badge kind="local">Template</Badge>
      </span>
    );
  }
  if (!m.provider) return null;
  const pb = providerBadge(m.provider);
  return (
    <span className="agent-provider" title={pb.title} data-testid="agent-provider" data-kind={pb.kind}>
      <Badge kind={pb.kind}>{pb.kind === "fixture" ? "Fixture" : pb.kind === "local" ? "Local" : "Cloud"}</Badge>
      {pb.kind !== "fixture" && <span className="agent-provider__model">{pb.text}</span>}
    </span>
  );
}

// ============================================================================================ job card

export function AgentJobCard({ agent, m, inline = false }: { agent: AgentController; m: JobModel; inline?: boolean }) {
  const st = uiState(m);
  const v = viewOf(agent, m);
  const fail = failureView(m);
  const running = RUNNING.includes(m.status);
  const label = currentLabel(m);
  const btn = (text: string, run: () => void, variant: "primary" | "quiet" = "quiet", testId?: string) => (
    <Button key={text} size="sm" variant={variant} onClick={run} data-testid={testId}>
      {text}
    </Button>
  );
  const actions: ReactNode[] = [];
  if (m.mine) {
    if (st === "needs-input") actions.push(btn("Answer", () => agent.setOpenCard(m.jobId), "primary", "job-answer"), btn("Cancel", () => void agent.cancel(m.jobId), "quiet", "job-cancel"));
    else if (st === "preview") {
      /* review P2-14: Apply / Adjust / Cancel live on the preview card only; this card says "Ready to review" */
    }
    else if (running && !m.stopping) actions.push(btn("Cancel", () => void agent.cancel(m.jobId), "quiet", "job-cancel"));
    else if (m.retriedAs) {
      /* ran again as a new request: that card carries on */
    } else if (m.status === "conflict" && conflictInfo(m)?.applied !== "onTop") actions.push(btn(conflictInfo(m)?.applied === "partial" ? "Retry the rest" : "Retry", () => void agent.retry(m.jobId), "primary", "job-retry"));
    else if (m.status === "failed" && fail?.action === "confirmCost") actions.push(btn("Review cost", () => void agent.retry(m.jobId), "primary", "job-retry"));
    else if (m.status === "failed" && fail?.action !== "none") actions.push(btn("Retry", () => void agent.retry(m.jobId), "primary", "job-retry"));
    else if (m.status === "cancelled") actions.push(btn("Run again", () => void agent.retry(m.jobId), "quiet", "job-run-again"));
    if ((m.status === "applied" && st !== "pick") || st === "partial" || (m.status === "conflict" && conflictInfo(m)?.applied !== "none")) actions.push(btn("Show me", () => agent.focus(m.jobId), "quiet", "job-show-me"));
  }
  return (
    <section className={cx("job-card agent-job", inline ? "agent-job--inline" : "glass-strong")} role="group" aria-label={`${m.mine ? "Your agent" : `${v.ownerName}'s agent`}: ${m.label}, ${label}`} data-testid="agent-job-card" data-job-id={m.jobId} data-status={m.status} data-ui-state={st} style={slotStyle(v.ownerSlot)}>
      <header className="job-card__head">
        <Swatch slot={v.ownerSlot} size={18} />
        <h3 className="agent-job__title">{m.label}</h3>
        <span className="spacer" />
        <JobStateTag job={v} />
      </header>
      <div className="agent-job__meta">
        <ProviderBadge m={m} />
        {m.own?.planner && m.own.planner.latencyMs >= 500 && providerBadge(m.provider).kind !== "fixture" && !templateInfo(m).template && <span className="muted">planned in {(m.own.planner.latencyMs / 1000).toFixed(1)} s</span>}
      </div>
      {m.own?.referenceImage && (
        <p className="muted" data-testid="agent-job-reference">
          With your reference picture ({m.own.referenceImage.width}×{m.own.referenceImage.height})
        </p>
      )}
      {templateInfo(m).reason && (
        <p className="muted agent-job__fallback" data-testid="agent-template-reason">
          {/* The server now sends a full sentence ("The AI planner had a problem, so this world was built from a template."). */}
          {/\.$/.test(templateInfo(m).reason ?? "") ? templateInfo(m).reason : `Built from a template: ${templateInfo(m).reason}`}
        </p>
      )}
      {running && st !== "needs-input" && (
        <div className="agent-job__now" aria-live="off" data-testid="agent-job-label">
          {label}
        </div>
      )}
      {running && st !== "needs-input" && <div className="agent-bar" role="progressbar" aria-label={`${m.label} progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(m.progress * 100)}><span style={{ width: `${Math.round(m.progress * 100)}%` }} /></div>}
      {m.steps.length > 0 && (
        <ol className="steps agent-steps" aria-label="Steps">
          {m.steps.map((s) => {
            const live = s.status === "active" ? (m.waiting?.stepId === s.key ? m.waiting.label : m.work?.stepId === s.key && m.work.label ? m.work.label : null) : null;
            const failed = m.failedSteps.find((f) => f.stepId === s.key);
            const scoped = s.status === "done" && m.scopedChecks.some((c) => c.stepId === s.key);
            // What the step went through, in the server's words (kept across a refresh); the live
            // label is already on the line above.
            const past = stepHistory(m, s.key).filter((l) => l !== s.label && l !== live);
            return (
              <li key={s.key} className={cx("step", `step--${s.status}`)} data-testid="agent-step" data-step={s.key}>
                <span className="step__dot" aria-hidden="true" />
                <span className="agent-step__label">
                  {s.label}
                  {live && live !== s.label && <span className="agent-step__live"> · {live}</span>}
                  {s.status === "failed" && failed && <span className="agent-step__fail">Didn't build</span>}
                  {s.status === "skipped" && <span className="agent-step__fail">Skipped</span>}
                  {scoped && (
                    <span className="agent-step__scoped" data-testid="agent-step-scoped" title="This check passed for what this request added. Something else in the world still fails it.">
                      Clear of what I added
                    </span>
                  )}
                </span>
                <span className="sr-only"> ({s.status})</span>
                {past.length > 0 && (
                  <ul className="agent-step__log" aria-label={`${s.label}: what happened`} data-testid="agent-step-log">
                    {past.slice(-4).map((l, i) => (
                      <li key={`${i}-${l}`}>{l}</li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {m.repairs.length > 0 && m.status !== "failed" && (
        <ul className="agent-repairs" aria-label="Fixes">
          {uniqueRepairs(m.repairs).map((r, i) => (
            <li key={`${r.stepId}-${i}`} data-testid="agent-repair" data-outcome={r.outcome ?? "unknown"}>
              <Icon.Spark size={12} /> {repairLine(r)}: {stripIdsAndCoords(r.reason)}
            </li>
          ))}
        </ul>
      )}
      {m.status === "applied" && m.done?.notes.length ? <JobNotes notes={m.done.notes} scoped={m.scopedChecks.map((c) => c.note).filter((n): n is string => !!n)} /> : null}
      {m.retriedAs && <p className="muted agent-small">Ran again as a new request.</p>}
      <ConflictNote agent={agent} m={m} />
      {fail && <FailureNote fail={fail} />}
      {actions.length > 0 && <footer className="job-card__actions">{actions}</footer>}
    </section>
  );
}

/**
 * A commit conflict in plain words (no "two versions" jargon): who changed the same thing first and
 * what happened to this request, matching the actions on the card (Retry only when it wasn't applied).
 */
function ConflictNote({ agent, m }: { agent: AgentController; m: JobModel }) {
  const c = conflictInfo(m);
  if (!c || m.retriedAs) return null;
  const st = agent.net.world.worldState;
  const named = c.ids.map((id) => st.entities[id]?.name).find((n): n is string => !!n);
  const thing = named ? `this ${named.toLowerCase()}` : "the same thing";
  const other = c.by && c.by === agent.me ? (c.byAgent ? "Another of your requests" : "You") : c.by ? (c.byAgent ? `${agent.net.personOf(c.by).name}'s agent` : agent.net.personOf(c.by).name) : "Someone";
  const line =
    c.applied === "onTop"
      ? `${other} changed ${thing} just before yours. Yours was applied on top.`
      : c.applied === "partial"
        ? `${other} changed ${thing} just before yours, so only part of yours was applied.${m.mine ? " Retry the rest to apply it now." : ""}`
        : `${other} changed ${thing} just before yours, so yours wasn't applied.${m.mine ? " Retry to apply it now." : ""}`;
  return (
    <p className="agent-small agent-job__conflict" data-testid="agent-conflict-note" data-applied={c.applied}>
      {line}
    </p>
  );
}

/**
 * The applied job's notes, one per line. A note about a check that only passed for this job's own
 * changes (someone else's build blocks a castle entrance) is flagged, so it reads as information
 * about the world, not as a problem with what the agent just added.
 */
function JobNotes({ notes, scoped }: { notes: string[]; scoped: string[] }) {
  const lines = [...new Set(notes.map(cleanNote).filter(Boolean))];
  const flagged = new Set(scoped.map(cleanNote));
  return (
    <ul className="agent-job__notes" aria-label="Notes" data-testid="agent-job-notes">
      {lines.map((l) => (
        <li key={l} data-testid="agent-job-note" data-kind={flagged.has(l) ? "notThisJob" : "note"} className={cx(flagged.has(l) && "agent-job__note--world")}>
          {flagged.has(l) && <Icon.Flag size={12} />} {l}
        </li>
      ))}
    </ul>
  );
}

/** No ids or coordinates; a name list emptied by that ("blocked by , ...") loses its dangling words. */
function cleanNote(s: string): string {
  return stripIdsAndCoords(s)
    .replace(/\bblocked by(?:\s*,)+\s*/g, "blocked by ")
    .replace(/\bblocked by\s*(?=,|\s+but\b)/g, "blocked by something")
    .replace(/,\s*,/g, ",")
    .trim();
}

const FAILURE_ICON: Record<string, keyof typeof Icon> = {
  offIsland: "Flag",
  noRoom: "Block",
  checkFailed: "Check",
  needsInput: "Help",
  notFound: "Find",
  missingDependency: "Find",
  needsConfirmation: "Spark",
  budget: "Block",
  aiUnavailable: "Spark",
  permission: "Users",
  serverBusy: "Undo",
  nothingToUndo: "Undo",
  invalidRequest: "Help",
  cancelled: "X",
  timeout: "X",
  internal: "X",
};

/** The failure sentence with an icon chosen by category; the objects it names as chips (no ids). */
function FailureNote({ fail }: { fail: FailureView }) {
  const I = Icon[(fail.category && FAILURE_ICON[fail.category]) || "X"];
  const names = failureNames(fail);
  return (
    <div className="agent-fail" role="status" data-testid="agent-job-failure" data-category={fail.category ?? "unknown"}>
      <I size={14} aria-hidden="true" />
      <div>
        <p className="job-row__error" data-testid="agent-job-error">
          {fail.text}
        </p>
        {names && !fail.names.some((n) => fail.text.includes(n)) && <p className="muted agent-small">Involves {names}.</p>}
      </div>
    </div>
  );
}

// ========================================================================================== transcript

const FIXTURE_SUFFIX = " [fixture planner: deterministic rules, not an AI model]";

/**
 * What the agent's message says in the transcript (review P0-01, P1-07, P1-14): failure reasons
 * live once, in the job card footer; a bare "Done." before the job card is dropped; a job that
 * made alternatives says how many to pick from. Null hides the message.
 */
export function agentLine(body: string, job: JobModel | undefined, cardFollows: boolean, lastOfJob: boolean): string | null {
  if (/^I couldn't finish that\b/.test(body)) return "I couldn't finish that.";
  if (job?.alternatives) {
    if (!lastOfJob) return /^Here's a preview\b/.test(body) || /^Done\./.test(body) ? null : stripIdsAndCoords(body);
    const n = job.alternatives.count || 3;
    return `I made ${n} options. Pick one, or discard them all.`;
  }
  if (cardFollows && /^Done\.(\s|$)/.test(body)) return null;
  return stripIdsAndCoords(body);
}

function ThreadLine({ m, slot, job, cardFollows = false, lastOfJob = false }: { m: ThreadMessage; slot: number; job?: JobModel; cardFollows?: boolean; lastOfJob?: boolean }) {
  const fixture = m.body.endsWith(FIXTURE_SUFFIX);
  const raw = fixture ? m.body.slice(0, -FIXTURE_SUFFIX.length) : m.body;
  const body = m.author === "agent" ? agentLine(raw, job, cardFollows, lastOfJob) : raw;
  if (body === null) return null;
  if (m.author === "system")
    return (
      <div className="msg msg--system" data-testid="agent-msg" data-author="system">
        {body}
      </div>
    );
  if (m.author === "user")
    return (
      <div className="msg msg--me" style={slotStyle(slot)} data-testid="agent-msg" data-author="user">
        <span className="msg__text">{body}</span>
      </div>
    );
  return (
    <div className="msg msg--agent" data-testid="agent-msg" data-author="agent">
      <span className="msg__who">
        <Icon.Spark size={14} /> Your agent {fixture && <Badge kind="fixture">Fixture</Badge>}
      </span>
      <span className="msg__text">{body}</span>
    </div>
  );
}

export function AgentTranscript({ agent, slot }: { agent: AgentController; slot: number }) {
  const s = useAgentState(agent);
  const ref = useRef<HTMLDivElement>(null);
  const lastOfJob = useMemo(() => {
    const last = new Map<string, number>();
    s.thread.forEach((m, i) => m.jobId && last.set(m.jobId, i));
    return last;
  }, [s.thread]);
  const pending = s.pending.filter((p) => p.state === "refused" || !s.thread.some((m) => m.jobId === p.jobId));
  useEffect(() => {
    agent.transcriptVisible = true;
    return () => {
      agent.transcriptVisible = false;
    };
  }, [agent]);
  useEffect(() => {
    ref.current?.scrollTo({ top: 1e6 });
  }, [s.thread.length, pending.length, Object.keys(s.jobs).length]);
  const empty = s.thread.length === 0 && pending.length === 0;
  return (
    <div ref={ref} className="transcript agent-transcript" aria-label="My agent transcript" data-testid="transcript" style={slotStyle(slot)}>
      <div className="agent-transcript__head">
        <span className="muted">Only you and your agent see this.</span>
        <label className="agent-switch">
          <input type="checkbox" checked={s.previewFirst} onChange={(e) => agent.setPreviewFirst(e.target.checked)} data-testid="preview-first" />
          Show me a preview before adding
        </label>
      </div>
      {empty && <p className="muted agent-transcript__empty">Point at something, then tell your agent what to build. Follow-ups like "make it twice as large" or "undo what I just did" work too.</p>}
      {s.thread.map((m, i) => {
        const last = !!m.jobId && lastOfJob.get(m.jobId) === i;
        const job = m.jobId && last ? s.jobs[m.jobId] : undefined;
        return (
          <div key={m.id} className="agent-turn">
            <ThreadLine m={m} slot={slot} job={m.jobId ? s.jobs[m.jobId] : undefined} cardFollows={!!job?.mine} lastOfJob={last} />
            {job && job.mine && <AgentJobCard agent={agent} m={job} inline />}
          </div>
        );
      })}
      {pending.map((p) => (
        <div key={p.id} className="agent-turn">
          <div className={cx("msg msg--me", p.state === "refused" && "msg--refused")} data-testid="agent-msg" data-author="user" data-state={p.state}>
            {p.chips.length > 0 && (
              <span className="msg__chips">
                {p.chips.map((c) => (
                  <span key={c} className="chip chip--static">
                    {c}
                  </span>
                ))}
              </span>
            )}
            <span className="msg__text">{p.text}</span>
            {p.state === "sending" && <span className="msg__state muted">Sending…</span>}
            {p.state === "refused" && <span className="msg__state">Not sent. {p.reason}</span>}
          </div>
          {p.state === "sending" && s.jobs[p.jobId] && <AgentJobCard agent={agent} m={s.jobs[p.jobId]!} inline />}
        </div>
      ))}
    </div>
  );
}

// ============================================================================================ notices

export function AgentNotices({ agent }: { agent: AgentController }) {
  const s = useAgentState(agent);
  const role = useStore(agent.net.role);
  void role;
  const disabled = agent.disabledReason();
  const u = s.usage;
  const quota = u ? Number(u.quotas["generationsPerUserPerDay"] ?? 0) : 0;
  // Review P1-08: no meter in fixture mode (nothing is billed); otherwise only from 80% of the
  // daily quota, as requests left. Dollars stay in Behind the world.
  const prov = provenanceOf(agent.config);
  const fixture = !!prov?.fixtureAi;
  const used = u ? u.today.jobsBilled : 0;
  const showUsage = !!u && !fixture && quota > 0 && used >= quota * 0.8;
  const left = Math.max(0, quota - used);
  return (
    <>
      {s.adjusting && (
        <div className="agent-notice agent-notice--adjust" data-testid="agent-adjusting">
          <Icon.Pencil size={14} /> Adjusting the {s.adjusting.label.toLowerCase()} preview. Say what should change.
          <button type="button" className="linkish" onClick={() => agent.cancelAdjust()}>
            Keep the preview as it is
          </button>
        </div>
      )}
      {disabled && (
        <p className="agent-notice agent-notice--disabled" role="note" data-testid="agent-disabled" data-reason={agent.aiConfigured() ? undefined : "aiNotSetUp"}>
          {!agent.aiConfigured() && <Icon.Spark size={14} />} {disabled}
        </p>
      )}
      {s.notice && (
        <div className={cx("agent-notice", s.notice.kind === "info" ? "agent-notice--info" : "agent-notice--refused")} role={s.notice.kind === "info" ? "status" : "alert"} data-testid="agent-refusal">
          <span>{s.notice.text}</span>
          {s.notice.retry && (
            <Button size="sm" onClick={s.notice.retry}>
              Try again
            </Button>
          )}
          <button type="button" className="chip__x" aria-label="Dismiss" onClick={() => agent.dismissNotice()}>
            <Icon.X size={12} />
          </button>
        </div>
      )}
      {showUsage && (
        <div className="agent-usage" data-testid="agent-usage">
          <span className="agent-usage__bar" aria-hidden="true">
            <span style={{ width: `${Math.min(100, (used / quota) * 100)}%` }} />
          </span>
          <span>
            {left} {left === 1 ? "request" : "requests"} left today
          </span>
        </div>
      )}
    </>
  );
}

// ========================================================================================= progress

const GROUPS = ["Running", "Waiting for review", "Done", "Didn't finish"] as const;

export function AgentProgress({ agent, onBehind }: { agent: AgentController; onBehind: () => void }) {
  const s = useAgentState(agent);
  const jobs = Object.values(s.jobs).sort((a, b) => b.createdAt - a.createdAt);
  const seeding = useSeeding(agent.net.worldId, jobs.length > 0);
  return (
    <div className="conv-progress glass-strong agent-progress" role="tabpanel" aria-label="Progress" data-testid="progress-panel">
      {jobs.length === 0 && seeding && (
        <div className="agent-seeding" role="status" data-testid="agent-seeding" data-phase={seeding.phase}>
          <strong>{seeding.title}</strong>
          <span className="muted">{seeding.line}</span>
          <span className="agent-bar agent-bar--thin agent-bar--indeterminate" role="progressbar" aria-label={seeding.title}>
            <span data-motion="essential" />
          </span>
        </div>
      )}
      {jobs.length === 0 && !seeding && <p>No agent jobs in this world yet.</p>}
      {GROUPS.map((g) => {
        const list = jobs.filter((j) => progressGroup(j) === g);
        if (!list.length) return null;
        return (
          <section key={g} className="agent-progress__group">
            <h3 className="agent-progress__head">{g}</h3>
            <ul className="plain agent-progress__list">
              {list.slice(0, 12).map((j) => {
                const who = agent.net.personOf(j.creatorId);
                return (
                  <li key={j.jobId} className="agent-progress__row" data-testid="progress-row" data-job-id={j.jobId} data-creator={j.creatorId}>
                    <Swatch slot={who.slot} size={18} />
                    <span className="agent-progress__who">{j.mine ? "Your agent" : `${who.name}'s agent`}</span>
                    <span className="agent-progress__what">{j.mine ? currentLabel(j) === j.label || !RUNNING.includes(j.status) ? j.label : `${j.label} · ${currentLabel(j)}` : j.label}</span>
                    <span className="agent-progress__status">
                      <JobStateTag job={viewOf(agent, j)} />
                      {RUNNING.includes(j.status) && <span className="muted mono">{shortState(j)}</span>}
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
      <button type="button" className="linkish" onClick={onBehind}>
        See how it's made in Behind the world
      </button>
    </div>
  );
}

// ============================================================================================== feed

export interface AgentFeedRow {
  id: string;
  slot: number;
  actor: string;
  what: string;
  state: string;
  progress: number | null;
  action: { label: string; run: () => void } | null;
  pinned: boolean;
  /** Working with no measurable progress yet (thinking, planning): an indeterminate bar. */
  indeterminate?: boolean;
}

/** Feed rows for agent jobs (spec 3.5): mine with actions, others from shared summaries. */
export function useAgentFeed(agent: AgentController | null, openTab: (tab: "agent" | "progress") => void): AgentFeedRow[] {
  const s = useStore(agent?.store ?? DUMMY);
  const seeding = useSeeding(agent?.net.worldId ?? null, Object.keys((s as { jobs: Record<string, unknown> }).jobs ?? {}).length > 0);
  if (!agent) return [];
  const now = Date.now();
  const rows: AgentFeedRow[] = [];
  const jobs = Object.values(s.jobs);
  if (seeding && jobs.length === 0) {
    const me = agent.net.personOf(agent.me);
    rows.push({ id: "seeding", slot: me.slot, actor: seeding.title, what: seeding.line, state: "", progress: null, action: null, pinned: true, indeterminate: true });
  }
  for (const j of jobs.sort((a, b) => b.updatedAt - a.updatedAt)) {
    const who = agent.net.personOf(j.creatorId);
    // Review P1-07: one row per job, "Maya's agent · Placed a dragon · Show me".
    const actor = `${who.name}'s agent`;
    const st = uiState(j);
    if (RUNNING.includes(j.status) && st !== "needs-input") {
      const thinking = isThinking(j);
      rows.push({ id: j.jobId, slot: who.slot, actor, what: j.mine ? currentLabel(j) : j.label, state: thinking ? "" : shortState(j), progress: thinking ? null : j.progress, action: null, pinned: true, indeterminate: thinking });
    }
    else if (st === "needs-input") rows.push({ id: j.jobId, slot: who.slot, actor, what: j.mine ? "Waiting for your answer" : `Has a question for ${who.name}`, state: "", progress: null, action: j.mine ? { label: "Answer", run: () => agent.setOpenCard(j.jobId) } : null, pinned: j.mine });
    else if (st === "pick") rows.push({ id: j.jobId, slot: who.slot, actor, what: j.mine ? `Waiting for your pick: ${j.alternatives?.count || 3} options` : `${who.name} is picking an option`, state: "", progress: null, action: null, pinned: j.mine });
    else if (st === "preview") rows.push({ id: j.jobId, slot: who.slot, actor, what: j.mine ? `Preview ready: ${j.label.toLowerCase()}` : `Preview of ${j.label.toLowerCase()}, waiting for ${who.name}`, state: "", progress: null, action: j.mine ? { label: "Review", run: () => agent.setOpenCard(j.jobId) } : null, pinned: j.mine });
    else if (j.status === "failed" && j.mine && !j.retriedAs && now - j.updatedAt < 120_000) rows.push({ id: j.jobId, slot: who.slot, actor, what: `Couldn't finish: ${j.label.toLowerCase()}`, state: "", progress: null, action: { label: "Retry", run: () => void agent.retry(j.jobId) }, pinned: true });
    else if (j.status === "applied" && now - j.updatedAt < 6000) rows.push({ id: j.jobId, slot: who.slot, actor, what: pastTense(j.label), state: "just now", progress: null, action: j.mine ? { label: "Show me", run: () => agent.focus(j.jobId) } : null, pinned: false });
  }
  void openTab;
  return rows;
}

const DUMMY_STATE = { jobs: {} };
const DUMMY = { get: () => DUMMY_STATE as never, set: () => undefined, subscribe: () => () => undefined } as never;

export function AgentFeedRows({ rows }: { rows: readonly AgentFeedRow[] }) {
  return (
    <>
      {rows.map((r) => (
        <div key={r.id} className="feed-row glass-strong agent-feed-row" data-testid="agent-feed-row" data-job-id={r.id} style={slotStyle(r.slot)}>
          <Swatch slot={r.slot} />
          <div className="feed-row__text">
            <strong>{r.actor}</strong>
            <span>{r.what}</span>
            {r.progress !== null && (
              <span className="agent-bar agent-bar--thin" aria-hidden="true">
                <span style={{ width: `${Math.round(r.progress * 100)}%` }} />
              </span>
            )}
            {r.progress === null && r.indeterminate && (
              <span className="agent-bar agent-bar--thin agent-bar--indeterminate" role="progressbar" aria-label={r.actor}>
                <span data-motion="essential" />
              </span>
            )}
          </div>
          {r.action ? (
            <Button size="sm" onClick={r.action.run}>
              {r.action.label}
            </Button>
          ) : (
            <span className="feed-row__state">{r.state}</span>
          )}
        </div>
      ))}
    </>
  );
}

// ======================================================================================= world layer

function project(ctx: WorldCtx, p: readonly number[]): { x: number; y: number } | null {
  const q = ctx.view.project([p[0]!, p[1]!, p[2]!]);
  if (!q || !Number.isFinite(q.x) || !Number.isFinite(q.y)) return null;
  return q;
}

function groundCorners(b: Box): number[][] {
  const y = b.min[1]! + 0.2;
  return [
    [b.min[0]!, y, b.min[2]!],
    [b.max[0]!, y, b.min[2]!],
    [b.max[0]!, y, b.max[2]!],
    [b.min[0]!, y, b.max[2]!],
  ];
}

/**
 * Work areas (translucent wash + dotted marching outline + agent marker and "{name}'s agent: {job}"
 * label) drawn in screen space, re-projected every rendered frame without React re-renders.
 */
function WorkAreas({ ctx, agent }: { ctx: WorldCtx; agent: AgentController }) {
  const svg = useRef<SVGSVGElement>(null);
  const labels = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let areas: WorkArea[] = [];
    let last = 0;
    const draw = () => {
      const s = svg.current, l = labels.current;
      if (!s || !l) return;
      const now = performance.now();
      if (now - last > 400) {
        areas = agent.workAreas();
        last = now;
      }
      let html = "";
      let labelHtml = "";
      for (const a of areas) {
        const pts = groundCorners(a.box).map((c) => project(ctx, c));
        if (pts.some((p) => !p)) continue;
        const poly = pts.map((p) => `${p!.x.toFixed(1)},${p!.y.toFixed(1)}`).join(" ");
        const top = project(ctx, [(a.box.min[0]! + a.box.max[0]!) / 2, a.box.max[1]!, (a.box.min[2]! + a.box.max[2]!) / 2]);
        const col = esc(a.colour);
        html += `<polygon class="work-area${a.running ? " is-running" : ""}${a.mine ? " is-mine" : ""}" points="${poly}" style="fill:${col};stroke:${col}" data-work-area="${esc(a.id)}"/>`;
        if (top) {
          html += `<g class="agent-marker" transform="translate(${top.x.toFixed(1)},${(top.y - 6).toFixed(1)})"><path d="M0,-9 L7,0 L0,9 L-7,0 Z" style="fill:${col}"/></g>`;
          labelHtml += `<div class="work-label" style="left:${top.x.toFixed(0)}px;top:${(top.y - 22).toFixed(0)}px;background:${col};color:var(--player-${a.slot}-on)" data-testid="work-label" data-user="${esc(a.userId)}">${esc(a.name)}: ${esc(a.label)}</div>`;
        }
      }
      if (s.innerHTML !== html) s.innerHTML = html;
      if (l.innerHTML !== labelHtml) l.innerHTML = labelHtml;
    };
    const off = ctx.view.events.on("frame", draw);
    // Frames can pause while nothing moves: refresh labels on a timer too.
    const t = setInterval(() => {
      last = 0;
      draw();
    }, 500);
    draw();
    return () => {
      off();
      clearInterval(t);
    };
  }, [ctx, agent]);
  return (
    <>
      <svg ref={svg} className="work-areas" aria-hidden="true" data-testid="work-areas" />
      <div ref={labels} className="work-labels" aria-hidden="true" />
    </>
  );
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Follow a world point on screen (for cards anchored to the scene), clamped to the viewport. */
function useAnchor(ctx: WorldCtx, point: readonly number[] | null): { x: number; y: number } | null {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const key = point ? point.map((n) => n.toFixed(2)).join(",") : "";
  useEffect(() => {
    if (!point) {
      setPos(null);
      return;
    }
    let lx = -1e9, ly = -1e9;
    const upd = () => {
      const q = project(ctx, point);
      if (!q) return;
      if (Math.abs(q.x - lx) > 3 || Math.abs(q.y - ly) > 3) {
        lx = q.x;
        ly = q.y;
        setPos({ x: q.x, y: q.y });
      }
    };
    upd();
    return ctx.view.events.on("frame", upd);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx, key]);
  return pos;
}

function clampCard(p: { x: number; y: number } | null, w: number, h: number): CSSProperties {
  if (!p) return { right: 96, top: 120 };
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const x = Math.min(Math.max(16, p.x + 24), vw - w - 16);
  const y = Math.min(Math.max(72, p.y - h / 2), vh - h - 180);
  return { left: x, top: y };
}

function PreviewCard({ ctx, agent, m }: { ctx: WorldCtx; agent: AgentController; m: JobModel }) {
  const area = agent.jobArea(m);
  const anchor = useAnchor(ctx, area ? [area.max[0]!, (area.min[1]! + area.max[1]!) / 2, boxCentre(area)[2]] : null);
  const affected = m.preview?.affected ?? [];
  const ref = useRef<HTMLElement>(null);
  const waitingMin = Math.floor((Date.now() - (m.own?.timings.statusAt ?? m.updatedAt)) / 60000);
  return (
    <section
      ref={ref}
      className="ghost-card glass-strong agent-anchored"
      style={clampCard(anchor, 300, 240)}
      role="group"
      aria-label={`Preview ready: ${m.label}`}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" && e.target === e.currentTarget) void agent.decide(m.jobId, "apply");
      }}
      data-testid="ghost-card"
      data-job-id={m.jobId}
    >
      <span className="agent-card-head">
        <span className="tag tag--preview">Preview</span>
        <h3 className="ghost-card__title">{m.label}</h3>
      </span>
      {m.reply && <p className="ghost-card__desc">{m.reply}</p>}
      <p className="ghost-card__cost">
        {affected.length} {affected.length === 1 ? "piece" : "pieces"}
        {m.preview?.reasons.length ? ` · Needs your OK: ${m.preview.reasons.join(", ")}` : ""}
      </p>
      {affected.length > 0 && (
        <ul className="agent-affected" aria-label="Affected objects" data-testid="affected-list">
          {affected.slice(0, 6).map((a) => (
            <li key={a.id}>{a.name}</li>
          ))}
          {affected.length > 6 && <li className="muted">and {affected.length - 6} more</li>}
        </ul>
      )}
      <p className="muted agent-small">Not solid yet: anyone can walk through it.</p>
      {waitingMin >= 10 && <p className="ghost-card__stale">Still want this?</p>}
      <div className="ghost-card__actions">
        <Button variant="primary" size="sm" onClick={() => void agent.decide(m.jobId, "apply")} data-testid="preview-apply">
          Apply
        </Button>
        <Button size="sm" onClick={() => agent.beginAdjust(m.jobId)} data-testid="preview-adjust">
          Adjust
        </Button>
        <Button size="sm" onClick={() => void agent.decide(m.jobId, "cancel")} data-testid="preview-cancel">
          Cancel
        </Button>
      </div>
    </section>
  );
}

function CandidateTags({ ctx, agent, jobId }: { ctx: WorldCtx; agent: AgentController; jobId: string }) {
  const cands = agent.candidates(jobId);
  const ref = useRef<HTMLDivElement>(null);
  const candRef = useRef(cands);
  candRef.current = cands;
  useEffect(() => {
    const draw = () => {
      const el = ref.current;
      if (!el) return;
      const card = document.querySelector(".agent-clarify")?.getBoundingClientRect();
      const groups = [...document.querySelectorAll(".hud .hud-group, .hud .hud-conv, .hud .hud-tools > *")].map((g) => g.getBoundingClientRect()).filter((r) => r.width > 0);
      el.querySelectorAll<HTMLElement>("[data-cand]").forEach((b) => {
        const id = b.dataset["cand"]!;
        const e = ctx.session.world.worldState.entities[id];
        // Server candidates carry a position: use it when the entity isn't (or no longer) here.
        const at = candRef.current.find((c) => c.id === id)?.position ?? null;
        if (!e && !at) return;
        const b2 = e ? agent.entityBox(id) : null;
        const p = b2 ? [(b2.min[0]! + b2.max[0]!) / 2, b2.max[1]! + 0.5, (b2.min[2]! + b2.max[2]!) / 2] : e ? e.transform.position : [at![0], at![1] + 0.5, at![2]];
        const q = project(ctx, p);
        if (!q) {
          b.style.display = "none";
          return;
        }
        b.style.display = "";
        // .cand-tag is drawn translated by (-50%, -100%), so (left, top) is its bottom-centre and the
        // button covers [x - 14, x + 14] x [y - 28, y]. Keep it on screen even when the top of the
        // thing is above the view (the camera framed it close up).
        const W = window.innerWidth, H = window.innerHeight;
        const x = Math.round(Math.min(W - 22, Math.max(22, q.x)));
        let y = Math.round(Math.min(H - 8, Math.max(36, q.y - 6)));
        const hits = (r: { left: number; right: number; top: number; bottom: number }) => !(x + 14 < r.left - 8 || x - 14 > r.right + 8 || y < r.top - 8 || y - 28 > r.bottom + 8);
        // Behind the question card the tag would sit on its buttons: pin it just above the card (or
        // below it when there is no room), still over the thing horizontally, so it stays clickable.
        const pinned = !!card && hits(card);
        if (pinned) y = card!.top - 8 >= 36 ? Math.round(card!.top - 8) : Math.round(card!.bottom + 8 + 28);
        // Stay 8 px clear of HUD groups (review P1-10): slide below a top group or above a bottom one.
        for (const r of pinned ? [] : groups) {
          if (!hits(r)) continue;
          y = r.top < H / 2 ? Math.round(r.bottom + 8 + 28) : Math.round(r.top - 8);
        }
        // Move only on a real change (sub-pixel camera jitter would make the buttons hard to hit).
        if (Math.abs(x - (parseFloat(b.style.left) || -999)) >= 2 || Math.abs(y - (parseFloat(b.style.top) || -999)) >= 2) {
          b.style.left = `${x}px`;
          b.style.top = `${y}px`;
        }
      });
    };
    draw();
    return ctx.view.events.on("frame", draw);
  }, [ctx, agent, jobId, cands.map((c) => c.id).join(",")]);
  return (
    <div ref={ref} className="cand-tags">
      {cands.map((c, i) => (
        <button key={c.id} type="button" className="cand-tag" data-cand={c.id} data-source={c.guess ? "guess" : "server"} data-testid="candidate-tag" aria-label={`Answer: ${c.name}`} onClick={() => void agent.answer(jobId, `The ${c.name}`, c.id)}>
          {i + 1}
        </button>
      ))}
    </div>
  );
}

function ClarifyCard({ agent, m }: { agent: AgentController; m: JobModel }) {
  const s = useAgentState(agent);
  const cands = agent.candidates(m.jobId);
  const [i, setI] = useState(0);
  const [text, setText] = useState("");
  const yes = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // Focus moves to "Yes, that one" only when the prompt field had focus (spec 11.3).
    if (document.activeElement?.getAttribute("data-testid") === "prompt-field") yes.current?.focus();
  }, [m.jobId]);
  const guess = cands[i % Math.max(1, cands.length)];
  const pointing = s.pointingFor === m.jobId;
  return (
    <section
      className="agent-clarify glass-strong"
      role="alertdialog"
      aria-label={m.question ?? "Your agent has a question"}
      data-testid="clarify-card"
      data-job-id={m.jobId}
      onKeyDown={(e) => {
        const n = Number(e.key);
        if (n >= 1 && n <= cands.length && (e.target as HTMLElement).tagName !== "INPUT") void agent.answer(m.jobId, `The ${cands[n - 1]!.name}`, cands[n - 1]!.id);
      }}
    >
      <p className="agent-clarify__q">
        <Icon.Help size={16} /> {guess ? (
          <span>
            Do you mean the <strong>{guess.name}</strong>?
          </span>
        ) : (
          <span>{m.question}</span>
        )}
      </p>
      {guess && m.question && <p className="muted agent-small">{m.question}</p>}
      {guess?.guess && <p className="muted agent-small" data-testid="clarify-guess">A guess from what's nearby. If it's wrong, point at the right one.</p>}
      <div className="ghost-card__actions agent-clarify__actions">
        {guess && (
          <Button ref={yes} variant="primary" size="sm" onClick={() => void agent.answer(m.jobId, `The ${guess.name}`, guess.id)} data-testid="clarify-yes">
            Yes, that one
          </Button>
        )}
        {cands.length === 2 && (
          <Button size="sm" onClick={() => setI((x) => x + 1)} data-testid="clarify-other">
            The other one
          </Button>
        )}
        <Button size="sm" aria-pressed={pointing} onClick={() => agent.startPointing(m.jobId)} data-testid="clarify-point">
          {pointing ? "Click it in the world…" : "Let me point"}
        </Button>
      </div>
      <form
        className="agent-clarify__form"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) void agent.answer(m.jobId, text.trim());
          setText("");
        }}
      >
        <input className="text-field" aria-label="Type your answer" placeholder="Or type your answer" value={text} onChange={(e) => setText(e.target.value)} data-testid="clarify-input" />
        <Button size="sm" type="submit" disabled={!text.trim()}>
          Answer
        </Button>
      </form>
    </section>
  );
}

/** Everything the agent puts over the world: work areas, preview cards, the clarification card. */
export function AgentWorldLayer({ ctx, agent }: { ctx: WorldCtx; agent: AgentController }) {
  const s = useAgentState(agent);
  const mine = Object.values(s.jobs).filter((j) => j.mine);
  const previews = mine.filter((j) => j.status === "preview" && j.preview);
  const question = mine.filter((j) => uiState(j) === "needs-input").sort((a, b) => b.updatedAt - a.updatedAt)[0];
  // The preview card shows for the open card or the newest preview (others show in the feed).
  const shownPreview = previews.find((p) => p.jobId === s.openCard) ?? previews.sort((a, b) => b.updatedAt - a.updatedAt)[0];
  return (
    <div className="agent-layer">
      <WorkAreas ctx={ctx} agent={agent} />
      {question && <CandidateTags ctx={ctx} agent={agent} jobId={question.jobId} />}
      {shownPreview && <PreviewCard ctx={ctx} agent={agent} m={shownPreview} />}
    </div>
  );
}

/** The clarification card, docked in the conversation directly above the prompt (review P1-10). */
export function AgentClarify({ agent }: { agent: AgentController }) {
  const s = useAgentState(agent);
  const question = Object.values(s.jobs)
    .filter((j) => j.mine && uiState(j) === "needs-input")
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  return question ? <ClarifyCard agent={agent} m={question} /> : null;
}

/** Announce a polite one-liner when a job finishes (feed rows carry the rest). */
export function useJobAnnouncements(agent: AgentController | null): void {
  const seen = useRef(new Map<string, string>());
  useEffect(() => {
    if (!agent) return;
    return agent.store.subscribe(() => {
      for (const j of Object.values(agent.store.get().jobs)) {
        if (j.mine) continue;
        const prev = seen.current.get(j.jobId);
        if (prev === j.status) continue;
        seen.current.set(j.jobId, j.status);
        if (prev === undefined && RUNNING.includes(j.status)) announce(`${agent.net.personOf(j.creatorId).name}'s agent: ${j.label}.`);
      }
    });
  }, [agent]);
}
