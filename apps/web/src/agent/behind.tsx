/**
 * Behind the world, live (spec 10.7) for shared worlds: everything comes from the server
 * (`/behind`, the jobs API, world branches and revisions, entity authorship) and refreshes every few
 * seconds while open. Nothing is estimated: a section with no data says so.
 */
import { useEffect, useState } from "react";
import { type Entity, isPendingEntity } from "@buildparty/protocol";
import { JobStateTag } from "../components/jobs";
import { useStore } from "../lib/store";
import { Badge, IconButton, Swatch } from "../ui/primitives";
import { Icon } from "../ui/icons";
import type { WorldCtx } from "../world/hud";
import type { AgentController } from "./controller";
import { providerBadge, uiState } from "./model";
import { provenanceOf } from "../lib/provenance";
import type { OwnJob, PublicJob } from "./types";
import { isOwnJob } from "./types";

interface StorageOp {
  op: string;
  target: string;
  ms: number;
  ok: boolean;
  provider?: string;
  attempts?: number;
  error?: string;
  at?: string | number;
}
interface CommitTiming {
  at?: string | number;
  operationId?: string;
  revision?: number;
  validateMs: number;
  blobsMs: number;
  manifestMs: number;
  dbMs: number;
  totalMs: number;
}
/** Additive `/behind` fields (apps/server worlds/history-routes.ts `behindExtras`); absent on older servers. */
interface BehindSandbox {
  provider: string;
  providerLabel: string;
  /** Provider id: only for the caller's own sandbox (owners see all). */
  sandboxId: string | null;
  state: string;
  lastUsedAt: string;
}
interface BehindAgentJob {
  jobId: string;
  creatorId: string;
  mine: boolean;
  active: boolean;
  status: string;
  label: string;
  kind: string;
  appliedRevision: number | null;
  error: { code: string } | null;
  steps: { key: string; label: string; status: string }[];
  sandbox: BehindSandbox | null;
  workerJobs: { stepId: string; workerJobId: string; ms: number; outcome: string }[];
  artifacts: { stepId: string; hash: string; kind: string }[];
}
export interface BehindExtras {
  storage?: { provider: string | null; mode: "archil" | "local" | "none"; modeLabel: string };
  branchAncestry?: { branchId: string; name: string; sourceBranchId: string | null; sourceRevision: number | null; sourceCheckpointId: string | null; headRevision: number; createdAt: string }[];
  worldAncestry?: { kind: "fork" | "remix"; redacted: boolean; worldId: string | null; title: string; sourceRevision: number; sourceRevisionId: string | null; sourceCheckpointId: string | null; sourceReleaseId: string | null; storageMode: string | null; at: string }[];
  saves?: { saveId: string; label: string | null; kind: string; revision: number; provider: string | null; providerCheckpoint: string | null; timings: Record<string, number> | null; createdAt: string }[];
  agentJobs?: BehindAgentJob[];
  sandboxes?: (BehindSandbox & { userId: string; mine: boolean })[];
}
interface BehindPayload extends BehindExtras {
  branchId: string;
  provenance: { storage: string | null; label: string; region: string | null; diskId: string | null };
  revision: { revision: number; revisionId?: string; manifestHash?: string; label?: string; author?: { displayName: string } | null; createdAt?: string };
  activeBuilders: { userId: string; displayName: string; role: string }[];
  rooms: { roomId: string; players: number; tick: number }[];
  commitTimings: { recent: CommitTiming[]; mean: Record<string, number | null> };
  storageOperations: StorageOp[];
  lease: { holder: string | null; fencingToken: number; expiresAt: string | null };
}
type Branches = Awaited<ReturnType<AgentController["api"]["info"]>>["branches"];
type Revisions = Awaited<ReturnType<AgentController["api"]["revisions"]>>;

interface Live {
  behind: BehindPayload | null;
  jobs: (PublicJob | OwnJob)[];
  branches: Branches;
  revisions: Revisions;
  at: number;
  error: string | null;
}

const REFRESH_MS = 3000;

function useLive(agent: AgentController): Live {
  const [live, setLive] = useState<Live>({ behind: null, jobs: [], branches: [], revisions: [], at: 0, error: null });
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const [behind, jobs, info] = await Promise.all([agent.api.behind() as Promise<unknown> as Promise<BehindPayload>, agent.api.list({ limit: 50 }), agent.api.info().catch(() => null)]);
        const revisions = await agent.api.revisions(behind.branchId, 8).catch(() => [] as Revisions);
        if (!stop) setLive({ behind, jobs, branches: info?.branches ?? [], revisions, at: Date.now(), error: null });
      } catch (e) {
        if (!stop) setLive((l) => ({ ...l, error: e instanceof Error ? e.message : "unavailable" }));
      }
      if (!stop) timer = setTimeout(load, REFRESH_MS);
    };
    void load();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [agent]);
  return live;
}

const ms = (n: number | null | undefined) => (n === null || n === undefined ? "n/a" : n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`);
const short = (h: string) => (h.length > 18 ? `${h.slice(0, 13)}…${h.slice(-4)}` : h);
/** "3:43 am" (review P2-07). */
export const clock = (t: string | number | undefined) => {
  if (t === undefined || t === "") return "";
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return "";
  const h = d.getHours();
  return `${h % 12 || 12}:${String(d.getMinutes()).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
};
/** Storage labels without engineering asides ("Local disk on this server (not Archil)" → "Local disk on this server"). */
const plainLabel = (l: string) => l.replace(/\s*\(not Archil\)/i, "").trim();
/** Content hash, shortened for display ("sha256:ab12…9f0e" keeps its prefix). */
export const shortHash = (h: string) => {
  const i = h.indexOf(":");
  const body = i >= 0 ? h.slice(i + 1) : h;
  return `${i >= 0 ? h.slice(0, i + 1) : ""}${body.length > 14 ? `${body.slice(0, 8)}…${body.slice(-4)}` : body}`;
};
/** "Main · cut from Draft at revision 4" (the branch it came from, by name when we know it). */
export function branchLine(b: NonNullable<BehindExtras["branchAncestry"]>[number], all: NonNullable<BehindExtras["branchAncestry"]>): string {
  if (!b.sourceBranchId) return `${b.name} · head ${b.headRevision} · the original branch`;
  const from = all.find((x) => x.branchId === b.sourceBranchId)?.name ?? b.sourceBranchId;
  return `${b.name} · head ${b.headRevision} · cut from ${from}${b.sourceRevision !== null ? ` at revision ${b.sourceRevision}` : ""}`;
}

/** Agent-made pieces grouped by the job that made them: "Dragon · 14 pieces" (review P2-07). */
export function groupByJob(list: readonly Entity[]): { key: string; jobId: string | null; root: Entity; count: number }[] {
  const groups = new Map<string, Entity[]>();
  for (const e of list) {
    const k = e.author?.jobId ?? `entity:${e.id}`;
    groups.set(k, [...(groups.get(k) ?? []), e]);
  }
  return [...groups.entries()].map(([key, es]) => {
    const ids = new Set(es.map((e) => e.id));
    const root = es.find((e) => !e.parent || !ids.has(e.parent)) ?? es[0]!;
    return { key, jobId: es[0]!.author?.jobId ?? null, root, count: es.length };
  });
}

function Section({ title, children, open: initial = true, testId }: { title: string; children: React.ReactNode; open?: boolean; testId?: string }) {
  const [open, setOpen] = useState(initial);
  return (
    <section className="btw__section" data-testid={testId}>
      <h3>
        <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <Icon.Chevron size={16} /> {title}
        </button>
      </h3>
      {open && <div className="btw__body">{children}</div>}
    </section>
  );
}

/** One agent job's sandbox, worker runs and the content hashes it produced (all from `/behind`). */
function AgentJobDetail({ job }: { job: BehindAgentJob }) {
  const sb = job.sandbox;
  if (!sb && job.workerJobs.length === 0 && job.artifacts.length === 0) return null;
  return (
    <dl className="kv btw__jobdetail" data-testid="behind-job-detail">
      {sb && (
        <>
          <dt>Sandbox</dt>
          <dd data-testid="behind-job-sandbox" data-state={sb.state}>
            {sb.providerLabel} <span className="mono muted">· {sb.state}{sb.sandboxId ? ` · ${short(sb.sandboxId)}` : ""}</span>
          </dd>
        </>
      )}
      {job.workerJobs.length > 0 && (
        <>
          <dt>Worker runs</dt>
          <dd className="mono">{job.workerJobs.slice(0, 4).map((w) => `${w.stepId} ${w.outcome} in ${ms(w.ms)}`).join(" · ")}{job.workerJobs.length > 4 ? ` · and ${job.workerJobs.length - 4} more` : ""}</dd>
        </>
      )}
      {job.artifacts.length > 0 && (
        <>
          <dt>Made</dt>
          <dd>
            <ul className="plain mono btw__hashes">
              {job.artifacts.slice(0, 8).map((a) => (
                <li key={`${a.stepId}-${a.hash}`} data-testid="behind-job-artifact" title={a.hash}>
                  {a.kind} {shortHash(a.hash)}
                </li>
              ))}
              {job.artifacts.length > 8 && <li className="muted">and {job.artifacts.length - 8} more</li>}
            </ul>
          </dd>
        </>
      )}
    </dl>
  );
}

export function LiveBehind({ ctx, agent, onClose }: { ctx: WorldCtx; agent: AgentController; onClose: () => void }) {
  const live = useLive(agent);
  const s = useStore(agent.store);
  const people = useStore(agent.net.people);
  const [inspect, setInspect] = useState<string | null>(null);
  const b = live.behind;
  const cfg = ctx.config?.provenance;
  const prov = provenanceOf(ctx.config);
  // Local dev storage reads as local dev mode (the server's own label), never as Archil.
  const storageLocal = b?.storage ? b.storage.mode !== "archil" : (prov?.localStorage ?? true);
  const storageLabel = b?.storage?.modeLabel ?? prov?.storageLabel ?? (b ? plainLabel(b.provenance.label) : "unknown");
  const agentJob = new Map((b?.agentJobs ?? []).map((j) => [j.jobId, j]));
  const worldId = agent.api.worldId;
  const branchId = b?.branchId ?? ctx.session.world.context().branchId;
  const entities = Object.values(ctx.session.world.worldState.entities) as Entity[];
  const artifacts = entities.filter((e) => e.author?.via === "agent" && !isPendingEntity(e));
  const jobLabel = new Map(live.jobs.map((j) => [j.jobId, j]));
  const ops = b?.storageOperations ?? [];
  const sandbox = ops.filter((o) => o.op.startsWith("sandbox"));
  const recovery = [
    ...ops.filter((o) => (o.attempts ?? 1) > 1 || !o.ok).map((o) => `${clock(o.at)} ${o.op} ${o.ok ? `succeeded after ${o.attempts} attempts` : `failed${o.error ? `: ${o.error}` : ""}`}`),
    ...live.jobs.filter(isOwnJob).filter((j) => j.retryCount > 0).map((j) => `${j.label}: retried ${j.retryCount} of ${j.maxRetries} times`),
    ...live.jobs.filter(isOwnJob).filter((j) => j.error?.code === "workerLost").map((j) => `${j.label}: a worker stopped and the job was ${j.status === "failed" ? "stopped" : "picked up again"}`),
  ];
  const validation = Object.values(s.jobs).flatMap((j) => [
    ...j.failedSteps.map((f) => `${j.label}: ${f.message} (${f.code})`),
    ...j.repairs.map((r) => `${j.label}: ${r.reason} (${r.code}, ${r.action}${r.outcome ? `, ${r.outcome}` : ""})`),
    // The technical side of a failure lives here only (the job card shows the player sentence).
    ...(j.status === "failed" && j.error ? [`${j.label}: failed (${j.error.code}${j.error.category ? `, ${j.error.category}` : ""})${j.error.details?.technical ? `: ${j.error.details.technical}` : ""}`] : []),
  ]);
  const planners = live.jobs.filter(isOwnJob).filter((j) => j.planner && j.planner.latencyMs > 0);
  const firstVisible = live.jobs.filter(isOwnJob).map((j) => j.result?.firstVisibleMs).filter((n): n is number => typeof n === "number");
  const mean = b?.commitTimings.mean ?? {};
  return (
    <div className="btw-dock">
      <aside className="btw" aria-label="Behind the world" data-testid="behind-the-world" data-live="true">
        <header className="btw__head">
          <h2>Behind the world</h2>
          <Badge kind={storageLocal ? "local" : "cloud"}>{storageLocal ? "Local" : "Cloud"}</Badge>
          {prov?.fixtureAi && <Badge kind="fixture">Fixture</Badge>}
          <span className="spacer" />
          <span className="muted agent-small" data-testid="behind-updated">{live.error ? `Couldn't refresh: ${live.error}` : live.at ? `Updated ${clock(live.at)}` : "Loading…"}</span>
          <IconButton label="Close" onClick={onClose} tipSide="left" className="btw__close">
            <Icon.X />
          </IconButton>
        </header>

        <Section title="World">
          {b ? (
            <dl className="kv">
              <dt>World revision</dt>
              <dd className="mono" data-testid="behind-revision" data-revision={b.revision.revision}>
                Revision {b.revision.revision}
                {b.revision.revisionId ? ` · ${short(b.revision.revisionId)}` : ""}
              </dd>
              {b.revision.label && (
                <>
                  <dt>Last change</dt>
                  <dd>
                    {b.revision.label}
                    {b.revision.author ? ` by ${b.revision.author.displayName}` : ""}
                  </dd>
                </>
              )}
              {b.revision.manifestHash && (
                <>
                  <dt>Manifest</dt>
                  <dd className="mono">{short(b.revision.manifestHash)} · {entities.length} objects loaded here</dd>
                </>
              )}
              <dt>Storage</dt>
              <dd data-testid="behind-storage" data-mode={b.storage?.mode ?? (storageLocal ? "local" : "archil")}>
                {storageLabel}
                {b.provenance.region ? ` · ${b.provenance.region}` : ""}
              </dd>
              <dt>Writer lease</dt>
              <dd className="mono">{b.lease.holder ? `${short(b.lease.holder)} · fence ${b.lease.fencingToken}` : "nobody holds it"}</dd>
            </dl>
          ) : (
            <p className="muted">Loading…</p>
          )}
        </Section>

        <Section title="Builders">
          <ul className="plain">
            {people.map((p) => (
              <li key={p.userId}>
                <Swatch slot={p.slot} size={16} /> {p.name}
                {p.you ? " (you)" : ""} · {p.role[0]!.toUpperCase() + p.role.slice(1)} · {p.connected ? "live" : "reconnecting"}
              </li>
            ))}
          </ul>
          {b && <p className="muted agent-small">The server counts {b.activeBuilders.length} active {b.activeBuilders.length === 1 ? "builder" : "builders"} in {b.rooms.length} {b.rooms.length === 1 ? "room" : "rooms"}.</p>}
        </Section>

        <Section title="Agent tasks" testId="behind-jobs">
          {live.jobs.length === 0 ? (
            <p className="muted">No agent tasks in this world yet.</p>
          ) : (
            <>
            {(() => {
              const kinds = new Set(live.jobs.map((j) => providerBadge(j.provider).kind));
              return kinds.size === 1 && kinds.has("fixture") ? (
                <p className="muted agent-small" data-testid="behind-jobs-provider">
                  <Badge kind="fixture">Fixture</Badge> · revision {b?.revision.revision ?? ctx.session.world.worldState.revision}
                </p>
              ) : null;
            })()}
            <ul className="plain">
              {live.jobs.slice(0, 12).map((j) => {
                const who = agent.net.personOf(j.creatorId);
                const m = s.jobs[j.jobId];
                const pb = providerBadge(j.provider);
                return (
                  <li key={j.jobId} data-testid="behind-job" data-job-id={j.jobId}>
                    <Swatch slot={who.slot} size={16} /> {j.creatorId === agent.me ? "You" : who.name}: {j.label}{" "}
                    {m && <JobStateTag job={{ jobId: j.jobId, title: j.label, doing: "", state: uiState(m), progress: j.progress, steps: [], ownerName: who.name, ownerSlot: who.slot, mine: m.mine, provenance: pb.kind }} />}
                    {!m && <span className="mono muted">{j.status}</span>}
                    {pb.kind !== "fixture" && (
                      <>
                        {" "}
                        <Badge kind={pb.kind}>{pb.kind === "local" ? "Local" : "Cloud"}</Badge> <span className="mono muted">{pb.text}</span>
                        {j.appliedRevision !== null && <span className="mono muted"> · revision {j.appliedRevision}</span>}
                      </>
                    )}
                    {agentJob.get(j.jobId) && <AgentJobDetail job={agentJob.get(j.jobId)!} />}
                  </li>
                );
              })}
            </ul>
            </>
          )}
        </Section>

        <Section title="Made by agents" testId="behind-artifacts">
          {artifacts.length === 0 ? (
            <p className="muted">Nothing in this world was made by an agent yet.</p>
          ) : (
            <ul className="plain">
              {groupByJob(artifacts).slice(0, 20).map(({ key, root: e, count }) => {
                const job = e.author?.jobId ? jobLabel.get(e.author.jobId) : undefined;
                const maker = agent.net.personOf(e.author!.userId);
                const hashes = [e.assets.model && { kind: "model", hash: e.assets.model }, e.assets.recipe && { kind: "recipe", hash: e.assets.recipe }].filter(Boolean) as { kind: string; hash: string }[];
                return (
                  <li key={key} data-testid="behind-artifact" data-entity-id={e.id} data-job-id={e.author?.jobId ?? ""}>
                    <Swatch slot={maker.slot} size={14} /> {e.name || "Something"} · {count} {count === 1 ? "piece" : "pieces"}{" "}
                    <button type="button" className="linkish" aria-expanded={inspect === e.id} onClick={() => setInspect((x) => (x === e.id ? null : e.id))} data-testid="behind-inspect">
                      Inspect
                    </button>
                    {inspect === e.id && (
                      <dl className="kv" data-testid="behind-artifact-detail">
                        <dt>Asked for by</dt>
                        <dd>{e.author!.userId === agent.me ? `${maker.name} (you)` : maker.name}, via their agent</dd>
                        <dt>Task</dt>
                        <dd className="mono">{job ? `${job.label} · ${short(job.jobId)}` : e.author?.jobId ? short(e.author.jobId) : "not recorded"}</dd>
                        {job && (
                          <>
                            <dt>Made with</dt>
                            <dd>{providerBadge(job.provider).text}</dd>
                          </>
                        )}
                        <dt>Assets</dt>
                        <dd className="mono">
                          {hashes.length === 0 && (e.assets.prefab ? `built-in prefab ${e.assets.prefab.id}` : "built-in shape")}
                          {hashes.map((h) => (
                            <a key={h.hash} href={`/api/assets/${encodeURIComponent(worldId)}/${encodeURIComponent(branchId)}/${h.kind}/${h.hash}`} target="_blank" rel="noreferrer">
                              {h.kind} {short(h.hash)}{" "}
                            </a>
                          ))}
                        </dd>
                      </dl>
                    )}
                  </li>
                );
              })}
              {groupByJob(artifacts).length > 20 && <li className="muted">and {groupByJob(artifacts).length - 20} more</li>}
            </ul>
          )}
        </Section>

        <Section title="Providers">
          <ul className="plain">
            <li data-testid="behind-provider-ai">
              Agent: {prov ? `${prov.aiLabel}${cfg?.ai.model ? ` (${cfg.ai.model})` : ""}` : "unknown"} <Badge kind={prov?.fixtureAi ? "fixture" : "cloud"}>{prov?.fixtureAi ? "Fixture" : "Cloud"}</Badge>
              {prov && !prov.aiConfigured && <span className="muted"> · not set up on this server</span>}
            </li>
            <li data-testid="behind-provider-storage">
              Storage: {storageLabel} <Badge kind={storageLocal ? "local" : "cloud"}>{storageLocal ? "Local" : "Cloud"}</Badge>
            </li>
            {prov?.assetsLabel && (
              <li>
                Assets: {prov.assetsLabel} <Badge kind={prov.fixtureAssets ? "local" : "cloud"}>{prov.fixtureAssets ? "Local" : "Cloud"}</Badge>
              </li>
            )}
            <li>Physics: Rapier character controller (server authority, client prediction)</li>
          </ul>
          {prov?.fixtureAi && <p className="note">The agent here is the fixture planner: deterministic rules, not an AI model.</p>}
        </Section>

        <Section title="Sandbox" open={!!b?.sandboxes?.length} testId="behind-sandboxes">
          {b?.sandboxes && b.sandboxes.length > 0 && (
            <ul className="plain">
              {b.sandboxes.map((sb, i) => (
                <li key={`${sb.userId}-${i}`} data-testid="behind-sandbox" data-state={sb.state}>
                  {sb.mine ? "Your agent's sandbox" : `${agent.net.personOf(sb.userId).name}'s agent's sandbox`}: {sb.providerLabel}{" "}
                  <span className="mono muted">
                    · {sb.state}
                    {sb.sandboxId ? ` · ${short(sb.sandboxId)}` : ""} · used {clock(sb.lastUsedAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {b?.sandboxes && b.sandboxes.length === 0 && <p className="muted">No agent sandboxes on this branch yet.</p>}
          {sandbox.length === 0 ? (
            <p className="muted">No sandbox runs in the server's recent log for this world.</p>
          ) : (
            <ul className="plain mono">
              {sandbox.slice(-8).map((o, i) => (
                <li key={i}>
                  {clock(o.at)} {o.op} · {ms(o.ms)} · {o.ok ? "ok" : `failed${o.error ? `: ${o.error}` : ""}`}
                </li>
              ))}
            </ul>
          )}
        </Section>

        <Section title="Where this came from" testId="behind-ancestry">
          {b?.branchAncestry?.length ? (
            <ol className="plain btw__chain" aria-label="Branch ancestry" data-testid="behind-branch-ancestry">
              {b.branchAncestry.map((br, i) => (
                <li key={br.branchId} className="mono">
                  {branchLine(br, b.branchAncestry!)}
                  {i === 0 ? " · this one" : ""}
                </li>
              ))}
            </ol>
          ) : (
            <p className="muted">{b ? "The server didn't report this branch's history." : "Loading…"}</p>
          )}
          {b?.worldAncestry && (
            b.worldAncestry.length === 0 ? (
              <p className="muted agent-small" data-testid="behind-world-ancestry">An original world: not forked or remixed from another.</p>
            ) : (
              <ol className="plain btw__chain" aria-label="World ancestry" data-testid="behind-world-ancestry">
                {b.worldAncestry.map((a, i) => (
                  <li key={`${a.at}-${i}`}>
                    {a.kind === "remix" ? "Remixed" : "Forked"} from <strong>{a.title}</strong>
                    <span className="mono muted">
                      {" "}
                      at revision {a.sourceRevision}
                      {a.sourceRevisionId ? ` · ${short(a.sourceRevisionId)}` : ""}
                      {a.storageMode ? ` · ${a.storageMode === "branch" ? "storage branch" : a.storageMode === "copy" ? "copied files" : a.storageMode}` : ""} · {clock(a.at)}
                    </span>
                  </li>
                ))}
              </ol>
            )
          )}
          {live.branches.length > 1 && (
            <p className="muted agent-small">
              {live.branches.length} branches in this world: {live.branches.map((br) => `${br.name} (head ${br.headRevision})`).join(", ")}
            </p>
          )}
        </Section>

        <Section title="Saves" testId="behind-saves">
          {!b?.saves ? (
            <p className="muted">{b ? "The server didn't report saves." : "Loading…"}</p>
          ) : b.saves.length === 0 ? (
            <p className="muted">No named saves or checkpoints on this branch yet.</p>
          ) : (
            <ul className="plain">
              {b.saves.map((sv) => (
                <li key={sv.saveId} data-testid="behind-save" data-revision={sv.revision}>
                  {sv.label ?? (sv.kind === "named" ? "Named save" : "Checkpoint")} <span className="mono muted">
                    · revision {sv.revision} · {sv.kind}
                    {sv.providerCheckpoint ? ` · ${sv.provider ?? "provider"} ${short(sv.providerCheckpoint)}` : sv.provider ? ` · ${sv.provider}` : ""}
                    {typeof sv.timings?.["totalMs"] === "number" ? ` · ${ms(sv.timings["totalMs"])}` : ""} · {clock(sv.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Section>

        <Section title="Checkpoints" testId="behind-checkpoints">
          {live.revisions.length === 0 ? (
            <p className="muted">No saved revisions yet.</p>
          ) : (
            <ul className="plain">
              {live.revisions.map((r) => {
                const t = b?.commitTimings.recent.find((c) => c.revision === r.revision);
                return (
                  <li key={r.revision} className="mono">
                    {clock(r.createdAt)} · Revision {r.revision} · {r.label}
                    {r.author ? ` · ${r.author.displayName}` : ""}
                    {t ? ` · saved in ${ms(t.totalMs)}` : ""}
                  </li>
                );
              })}
            </ul>
          )}
        </Section>

        <Section title="Recovery" open={recovery.length > 0}>
          {recovery.length ? (
            <ul className="plain">
              {recovery.map((r, i) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
          ) : (
            <p className="muted">No retries or recoveries reported.</p>
          )}
        </Section>

        <Section title="Timings">
          <dl className="kv mono">
            <dt>Save (mean of last {b?.commitTimings.recent.length ?? 0})</dt>
            <dd>
              {ms(mean["totalMs"])} total · check {ms(mean["validateMs"])} · files {ms(mean["blobsMs"])} · manifest {ms(mean["manifestMs"])} · database {ms(mean["dbMs"])}
            </dd>
            <dt>Your agent's planning</dt>
            <dd>{planners.length ? planners.slice(0, 3).map((j) => `${j.label}: ${ms(j.planner!.latencyMs)}${j.planner!.fastPath ? " (fast path)" : ""}`).join(" · ") : "no planned tasks yet"}</dd>
            <dt>First piece visible</dt>
            <dd>{firstVisible.length ? firstVisible.slice(0, 3).map((n) => ms(n)).join(" · ") : "n/a"}</dd>
          </dl>
        </Section>

        <Section title="Validation" open={validation.length > 0}>
          {validation.length ? (
            <ul className="plain">
              {validation.slice(-8).map((v, i) => (
                <li key={i}>{v}</li>
              ))}
            </ul>
          ) : (
            <p className="muted">No failed checks in your agent's tasks this session.</p>
          )}
        </Section>

        <Section title="Operation log" open={false} testId="behind-oplog">
          {ops.length === 0 ? (
            <p className="muted">No storage operations recorded yet.</p>
          ) : (
            <ul className="plain mono">
              {ops.slice(-12).map((o, i) => (
                <li key={i}>
                  {clock(o.at)} {o.op} {short(o.target)} · {ms(o.ms)} · {o.ok ? "ok" : "failed"}
                  {o.provider ? ` · ${o.provider}` : ""}
                </li>
              ))}
            </ul>
          )}
        </Section>
      </aside>
    </div>
  );
}
