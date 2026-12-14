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
interface BehindPayload {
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

export function LiveBehind({ ctx, agent, onClose }: { ctx: WorldCtx; agent: AgentController; onClose: () => void }) {
  const live = useLive(agent);
  const s = useStore(agent.store);
  const people = useStore(agent.net.people);
  const [inspect, setInspect] = useState<string | null>(null);
  const b = live.behind;
  const cfg = ctx.config?.provenance;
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
    ...j.repairs.map((r) => `${j.label}: ${r.reason} (${r.code}, ${r.action})`),
  ]);
  const planners = live.jobs.filter(isOwnJob).filter((j) => j.planner && j.planner.latencyMs > 0);
  const firstVisible = live.jobs.filter(isOwnJob).map((j) => j.result?.firstVisibleMs).filter((n): n is number => typeof n === "number");
  const mean = b?.commitTimings.mean ?? {};
  return (
    <div className="btw-dock">
      <aside className="btw" aria-label="Behind the world" data-testid="behind-the-world" data-live="true">
        <header className="btw__head">
          <h2>Behind the world</h2>
          <Badge kind={cfg?.ai.fixture ? "fixture" : cfg?.storage.cloud ? "cloud" : "local"}>{cfg?.ai.fixture ? "Fixture" : cfg?.storage.cloud ? "Cloud" : "Local"}</Badge>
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
              <dd>
                {plainLabel(b.provenance.label)}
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
            <li>
              Agent: {cfg ? `${cfg.ai.label}${cfg.ai.model ? ` (${cfg.ai.model})` : ""}` : "unknown"} <Badge kind={cfg?.ai.fixture ? "fixture" : "cloud"}>{cfg?.ai.fixture ? "Fixture" : "Cloud"}</Badge>
            </li>
            <li>
              Storage: {plainLabel(b?.provenance.label ?? cfg?.storage.label ?? "unknown")} <Badge kind={cfg?.storage.cloud ? "cloud" : "local"}>{cfg?.storage.cloud ? "Cloud" : "Local"}</Badge>
            </li>
            <li>Physics: Rapier character controller (server authority, client prediction)</li>
          </ul>
          {cfg?.ai.fixture && <p className="note">The agent here is the fixture planner: deterministic rules, not an AI model.</p>}
        </Section>

        <Section title="Sandbox" open={false}>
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

        <Section title="Branches" open={false}>
          {live.branches.length === 0 ? (
            <p className="muted">No branch information.</p>
          ) : (
            <ul className="plain mono">
              {live.branches.map((br) => (
                <li key={br.branchId}>
                  {br.name} · head {br.headRevision}
                  {br.branchId === branchId ? " · this one" : ""}
                </li>
              ))}
            </ul>
          )}
          <p className="muted agent-small">The server doesn't report which branch each one was forked from.</p>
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
