/**
 * Share popover, Publish dialog, History panel (spec 7.3, 7.6), alternatives tray (8.1, 8.3) and
 * Behind the world (9). Static but real: typed props and callbacks; data comes from fixtures or,
 * later, the ApiClient.
 */
import { type ReactNode, useMemo, useState } from "react";
import type { HistoryEntry, RemixPermission, Visibility } from "@buildparty/protocol";
import { Badge, Button, Dialog, IconButton, Segmented, Sheet, Swatch, Switch, cx } from "../ui/primitives";
import { Icon } from "../ui/icons";
import { announce } from "../lib/announcer";
import { relativeTime } from "../lib/time";
import { JobStateTag, type JobView } from "./jobs";

// --------------------------------------------------------------------------------------- share

export interface PersonRow {
  id: string;
  name: string;
  slot: number;
  role: "owner" | "builder" | "player" | "spectator";
  you?: boolean;
  status: string;
}

export function SharePanel({ worldName, links, people, isOwner, local, onClose, onPublish }: {
  worldName: string;
  links: Record<"builder" | "player" | "spectator", string | null>;
  people: readonly PersonRow[];
  isOwner: boolean;
  local: boolean;
  onClose: () => void;
  onPublish?: () => void;
}) {
  const [role, setRole] = useState<"builder" | "player" | "spectator">("builder");
  const [copied, setCopied] = useState(false);
  const link = links[role];
  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      /* clipboard may be blocked; the field is selectable */
    }
    setCopied(true);
    announce("Invite link copied");
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <Dialog title="Invite friends" onClose={onClose} testId="share-dialog">
      {local && (
        <p className="note">
          <Badge kind="local">Local</Badge> This is the offline sandbox. Invite links need the Build Party server, so there's nothing to share yet.
        </p>
      )}
      <div className="share__link">
        <input readOnly className="mono-field" aria-label="Invite link" value={link ?? "Not available offline"} onFocus={(e) => e.currentTarget.select()} />
        <Button variant="primary" onClick={() => void copy()} disabled={!link}>
          {copied ? (
            <>
              <Icon.Check size={16} /> Copied
            </>
          ) : (
            "Copy link"
          )}
        </Button>
      </div>
      <div className="share__role">
        <span className="field-row__label">People who join can</span>
        <Segmented
          label="People who join can"
          value={role}
          onChange={setRole}
          options={[
            { value: "builder", label: "Build" },
            { value: "player", label: "Play" },
            { value: "spectator", label: "Watch" },
          ]}
        />
      </div>
      {typeof navigator !== "undefined" && "share" in navigator && link && (
        <Button onClick={() => void navigator.share({ title: "Build Party", text: `Come build ${worldName} with me`, url: link })}>Share…</Button>
      )}
      <h3 className="subhead">In this world</h3>
      <ul className="people">
        {people.map((p) => (
          <li key={p.id} className="people__row">
            <Swatch slot={p.slot} />
            <span className="people__name">
              {p.name}
              {p.you && <span className="muted"> (you)</span>}
            </span>
            <span className={cx("role-badge", p.role === "owner" && "role-badge--owner")}>{p.role === "spectator" ? "Watching" : p.role[0]!.toUpperCase() + p.role.slice(1)}</span>
            <span className="people__status">{p.status}</span>
          </li>
        ))}
      </ul>
      {isOwner && (
        <p className="share__foot">
          Want everyone to find it?{" "}
          <button type="button" className="linkish" onClick={onPublish}>
            Publish
          </button>
        </p>
      )}
    </Dialog>
  );
}

// ------------------------------------------------------------------------------------- publish

export interface PublishCheck {
  label: string;
  state: "pass" | "fail" | "running";
  reason?: string;
}

export function PublishDialog({ initialTitle, checks, published, local, onPublish, onClose }: {
  initialTitle: string;
  checks: readonly PublishCheck[];
  published: boolean;
  local: boolean;
  onPublish: (v: { title: string; description: string; visibility: Visibility; remix: RemixPermission }) => Promise<string | null>;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(initialTitle.slice(0, 40));
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<Visibility>("link");
  const [remix, setRemix] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<string | null>(null);
  const failing = checks.filter((c) => c.state === "fail");
  const blocked = visibility === "public" && failing.length > 0;
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const url = await onPublish({ title, description, visibility, remix: remix && visibility !== "private" ? "withAttribution" : "none" });
      setLive(url);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const tiles: { v: Visibility; title: string; helper: string }[] = [
    { v: "private", title: "Private", helper: "Only people you invite." },
    { v: "link", title: "Link-only", helper: "Anyone with the link. Not listed in Discover." },
    { v: "public", title: "Public", helper: "Listed in Discover. Anyone can find and play it." },
  ];
  if (live)
    return (
      <Dialog title="Publish" onClose={onClose} wide testId="publish-dialog">
        <p className="big-line">It's live.</p>
        <input readOnly className="mono-field" aria-label="Game link" value={live} />
        <div className="row">
          <Button onClick={() => void navigator.clipboard?.writeText(live)}>Copy link</Button>
          <button type="button" className="linkish danger">
            Unpublish
          </button>
        </div>
      </Dialog>
    );
  return (
    <Dialog title="Publish" onClose={onClose} wide testId="publish-dialog">
      {local && (
        <p className="note">
          <Badge kind="local">Local</Badge> Publishing needs the Build Party server. You can fill this in, but it won't go live from the sandbox.
        </p>
      )}
      <label className="field">
        <span className="field__label">Title</span>
        <input className="text-field" maxLength={40} value={title} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <label className="field">
        <span className="field__label">What's it about?</span>
        <input className="text-field" maxLength={140} placeholder="A one-line pitch. What do you do in this game?" value={description} onChange={(e) => setDescription(e.target.value)} />
      </label>
      <p className="field__label">Players: 2 to 8</p>
      <div role="radiogroup" aria-label="Who can play" className="vis-tiles">
        {tiles.map((t) => (
          <button key={t.v} type="button" role="radio" aria-checked={visibility === t.v} className={cx("vis-tile", visibility === t.v && "is-on")} onClick={() => setVisibility(t.v)}>
            <span className="vis-tile__title">{t.title}</span>
            <span className="vis-tile__helper">{t.helper}</span>
          </button>
        ))}
      </div>
      <Switch label="Let others Remix this" helper={visibility === "private" ? "Private games can't be remixed." : "They get their own copy to change. Yours stays as it is, and they credit you."} checked={remix && visibility !== "private"} disabled={visibility === "private"} onChange={setRemix} />
      <ul className="checks" aria-label="Checks">
        {checks.map((c) => (
          <li key={c.label} className={cx("check", `check--${c.state}`)}>
            {c.state === "pass" ? <Icon.Check size={16} /> : c.state === "fail" ? <Icon.X size={16} /> : <span className="spinner" data-motion="essential" />}
            <span>{c.label}</span>
            <span className="check__word">{c.state === "pass" ? "Passed" : c.state === "fail" ? (c.reason ?? "Failed") : "Checking"}</span>
          </li>
        ))}
      </ul>
      {blocked && <p className="inline-error">Public needs every check to pass. {failing[0]!.reason}</p>}
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      <div className="dialog__actions">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" busy={busy} disabled={blocked || !title.trim()} onClick={() => void submit()}>
          {published ? "Update published game" : "Publish"}
        </Button>
      </div>
    </Dialog>
  );
}

// ------------------------------------------------------------------------------------- history

export interface HistoryRow extends HistoryEntry {
  named?: string;
  published?: boolean;
  forked?: boolean;
  authorSlot: number;
}

function dayLabel(at: number, now: number): string {
  const d = new Date(at), n = new Date(now);
  const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  if (sameDay(d, n)) return "Today";
  const y = new Date(now - 86400000);
  if (sameDay(d, y)) return "Yesterday";
  return `${d.getDate()} ${d.toLocaleString("en-GB", { month: "short" })}`;
}

export function HistoryPanel({ rows, onClose, onVisit, onRestore, onFork, onCompare, onName, local, now = Date.now() }: {
  rows: readonly HistoryRow[];
  onClose: () => void;
  onVisit?: (r: HistoryRow) => void;
  onRestore?: (r: HistoryRow) => void;
  onFork?: (r: HistoryRow) => void;
  onCompare?: (r: HistoryRow) => void;
  onName?: (r: HistoryRow) => void;
  local?: boolean;
  now?: number;
}) {
  const [filter, setFilter] = useState<"all" | "named" | "mine" | "agents">("all");
  const [selected, setSelected] = useState<string | null>(null);
  const list = useMemo(
    () =>
      rows
        .filter((r) => (filter === "named" ? r.named : filter === "agents" ? r.via === "agent" : filter === "mine" ? r.userId === rows[0]?.userId : true))
        .slice()
        .sort((a, b) => b.revision - a.revision),
    [rows, filter],
  );
  const groups = useMemo(() => {
    const out: { day: string; rows: HistoryRow[] }[] = [];
    for (const r of list) {
      const d = dayLabel(r.at, now);
      const g = out[out.length - 1];
      if (g?.day === d) g.rows.push(r);
      else out.push({ day: d, rows: [r] });
    }
    return out;
  }, [list, now]);
  return (
    <Sheet title="History" onClose={onClose} wide testId="history-panel">
      {local && (
        <p className="note">
          <Badge kind="local">Local</Badge> Sandbox history lives in this tab only.
        </p>
      )}
      <Segmented
        label="Show"
        value={filter}
        onChange={setFilter}
        options={[
          { value: "all", label: "All" },
          { value: "named", label: "Named" },
          { value: "mine", label: "Mine" },
          { value: "agents", label: "Agents" },
        ]}
      />
      {groups.length === 0 && <p className="empty">Nothing here yet. Every change you make shows up in History.</p>}
      <div role="listbox" aria-label="Versions" className="history">
        {groups.map((g) => (
          <div key={g.day} role="group" aria-label={g.day}>
            <h3 className="history__day">{g.day}</h3>
            {g.rows.map((r) => {
              const on = selected === r.operationId;
              return (
                <div key={r.operationId} role="option" aria-selected={on} tabIndex={0} className={cx("history__row", on && "is-on")} onClick={() => setSelected(r.operationId)} onKeyDown={(e) => e.key === "Enter" && setSelected(r.operationId)}>
                  <span className="history__thumb" aria-hidden="true" />
                  <span className="history__main">
                    <span className="history__title">
                      {r.named ? <Icon.Flag size={14} /> : null} {r.named ?? r.label}
                    </span>
                    <span className="history__who">
                      <Swatch slot={r.authorSlot} size={16} /> {r.via === "agent" ? `${r.displayName}'s agent` : r.displayName}
                    </span>
                    <span className="history__meta">
                      {relativeTime(r.at, now)} · <span>Version {r.revision}</span>
                    </span>
                  </span>
                  {on && (
                    <span className="history__actions">
                      <Button size="sm" onClick={() => onVisit?.(r)}>
                        Visit
                      </Button>
                      <Button size="sm" onClick={() => onCompare?.(r)}>
                        Compare
                      </Button>
                      <Button size="sm" onClick={() => onRestore?.(r)}>
                        Restore
                      </Button>
                      <Button size="sm" onClick={() => onFork?.(r)}>
                        Fork World
                      </Button>
                      <Button size="sm" onClick={() => onName?.(r)}>
                        {r.named ? "Rename" : "Name it"}
                      </Button>
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </Sheet>
  );
}

// -------------------------------------------------------------------------------- alternatives

export interface Alternative {
  letter: string;
  name: string;
  fact: string;
  state: "ready" | "building" | "failed";
}

export function AlternativesTray({ title, kind, options, onApply, onAdjust, onDiscard, onFocus, onWalk }: {
  title: string;
  kind: string;
  options: readonly Alternative[];
  onApply: (letter: string) => void;
  onAdjust: (letter: string) => void;
  onDiscard: () => void;
  onFocus?: (letter: string) => void;
  onWalk?: () => void;
}) {
  const [focus, setFocus] = useState(options.find((o) => o.state === "ready")?.letter ?? options[0]?.letter ?? "A");
  const [keep, setKeep] = useState(true);
  const pick = (l: string) => {
    setFocus(l);
    onFocus?.(l);
  };
  return (
    <section className="alts glass-strong" aria-label={title} data-testid="alternatives">
      <h3 className="alts__title">{title}</h3>
      <div
        role="radiogroup"
        aria-label={`${kind} options`}
        className="alts__tiles"
        onKeyDown={(e) => {
          const i = options.findIndex((o) => o.letter === focus);
          if (e.key === "ArrowRight") pick(options[(i + 1) % options.length]!.letter);
          else if (e.key === "ArrowLeft") pick(options[(i - 1 + options.length) % options.length]!.letter);
          else if (e.key === "Enter") onApply(focus);
          else if (/^[1-4]$/.test(e.key) && options[Number(e.key) - 1]) pick(options[Number(e.key) - 1]!.letter);
        }}
      >
        {options.map((o) => (
          <button key={o.letter} type="button" role="radio" aria-checked={focus === o.letter} tabIndex={focus === o.letter ? 0 : -1} className={cx("alt", focus === o.letter && "is-on", o.state !== "ready" && `alt--${o.state}`)} onClick={() => pick(o.letter)} onPointerEnter={() => onFocus?.(o.letter)}>
            <span className="alt__thumb" aria-hidden="true" />
            <span className="alt__letter">{o.letter}</span>
            <span className="alt__name">{o.state === "building" ? "Building…" : o.state === "failed" ? "This one didn't work out" : o.name}</span>
            {o.state === "ready" && <span className="alt__fact">{o.fact}</span>}
          </button>
        ))}
      </div>
      <div className="alts__actions">
        <Button variant="primary" size="sm" onClick={() => onApply(focus)}>
          Apply {focus}
        </Button>
        <Button size="sm" onClick={() => onAdjust(focus)}>
          Adjust
        </Button>
        <Button size="sm" onClick={onDiscard}>
          Discard all
        </Button>
        <button type="button" className="linkish" onClick={onWalk}>
          Walk through them
        </button>
      </div>
      <Switch label="Keep the others" checked={keep} onChange={setKeep} />
    </section>
  );
}

// ----------------------------------------------------------------------------- behind the world

export interface BehindData {
  provenance: "local" | "cloud" | "fixture";
  revision: number;
  revisionId: string;
  objects: number;
  saved: string;
  builders: { name: string; slot: number; role: string; ping: string; holding: string }[];
  jobs: JobView[];
  providers: { role: string; value: string; badge: "local" | "cloud" | "fixture" }[];
  checkpoints: { time: string; revision: number; result: string }[];
  incidents: string[];
  timings: { plan: number; build: number; check: number; save: number; frameMs: number };
  validation: string[];
}

function midTruncate(id: string): string {
  return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-3)}` : id;
}

export function BehindTheWorld({ data, onClose, defaultCollapsed = false }: { data: BehindData; onClose: () => void; defaultCollapsed?: boolean }) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [open, setOpen] = useState<Record<string, boolean>>({ World: true, "Agent tasks": true, Providers: true });
  if (collapsed)
    return (
      <button type="button" className="btw-rail" onClick={() => setCollapsed(false)} aria-label="Behind the world, expand">
        <span className="btw-rail__dots" aria-hidden="true">
          <span className="dot dot--ok" />
          <span className="dot dot--ok" />
          <span className="dot dot--ok" />
        </span>
        <span className="btw-rail__label">Behind the world</span>
      </button>
    );
  const total = data.timings.plan + data.timings.build + data.timings.check + data.timings.save || 1;
  const sections: [string, ReactNode][] = [
    [
      "World",
      <dl className="kv">
        <dt>World revision</dt>
        <dd className="mono">
          Revision {data.revision} · {midTruncate(data.revisionId)}
        </dd>
        <dt>Manifest</dt>
        <dd className="mono">{data.objects} objects</dd>
        <dt>Saved</dt>
        <dd>{data.saved}</dd>
      </dl>,
    ],
    [
      "Builders",
      <ul className="plain">
        {data.builders.map((b) => (
          <li key={b.name}>
            <Swatch slot={b.slot} size={16} /> {b.name} · {b.role} · <span className="mono">{b.ping}</span> · {b.holding}
          </li>
        ))}
      </ul>,
    ],
    [
      "Agent tasks",
      data.jobs.length ? (
        <ul className="plain">
          {data.jobs.map((j) => (
            <li key={j.jobId}>
              <Swatch slot={j.ownerSlot} size={16} /> {j.title} <JobStateTag job={j} /> <Badge kind={j.provenance}>{j.provenance}</Badge>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No agent tasks this session.</p>
      ),
    ],
    [
      "Providers",
      <ul className="plain">
        {data.provenance === "local" && <li className="note">Running in local mode. Agents use recorded answers and built-in shapes.</li>}
        {data.providers.map((p) => (
          <li key={p.role}>
            {p.role}: {p.value} <Badge kind={p.badge}>{p.badge === "local" ? "Local" : p.badge === "cloud" ? "Cloud" : "Fixture"}</Badge>
          </li>
        ))}
      </ul>,
    ],
    [
      "Checkpoints",
      <ul className="plain mono">
        {data.checkpoints.map((c) => (
          <li key={c.revision}>
            {c.time} · Revision {c.revision} · {c.result}
          </li>
        ))}
      </ul>,
    ],
    ["Recovery", data.incidents.length ? <ul className="plain">{data.incidents.map((i) => <li key={i}>{i}</li>)}</ul> : <p className="muted">No hiccups this session.</p>],
    [
      "Timings",
      <div>
        <div className="stackbar" aria-label={`Plan ${data.timings.plan} s, Build ${data.timings.build} s, Check ${data.timings.check} s, Save ${data.timings.save} s`}>
          {(["plan", "build", "check", "save"] as const).map((k, i) => (
            <span key={k} className={`stackbar__seg stackbar__seg--${i}`} style={{ flexGrow: data.timings[k] / total }}>
              {k[0]!.toUpperCase() + k.slice(1)} {data.timings[k]} s
            </span>
          ))}
        </div>
        <p className="mono">
          Frame {data.timings.frameMs.toFixed(0)} ms, {Math.round(1000 / Math.max(1, data.timings.frameMs))} fps
        </p>
      </div>,
    ],
    ["Validation", data.validation.length ? <ul className="plain">{data.validation.map((v) => <li key={v}>{v}</li>)}</ul> : <p className="muted">Everything passed.</p>],
  ];
  return (
    <aside className="btw" aria-label="Behind the world" data-testid="behind-the-world">
      <header className="btw__head">
        <h2>Behind the world</h2>
        <Badge kind={data.provenance}>{data.provenance === "local" ? "Local" : data.provenance === "cloud" ? "Cloud" : "Fixture"}</Badge>
        <span className="spacer" />
        <Button size="sm" onClick={() => void navigator.clipboard?.writeText(`Build Party report\nRevision ${data.revision}\nObjects ${data.objects}\nMode ${data.provenance}`)}>
          Copy report
        </Button>
        <Button size="sm" onClick={() => setCollapsed(true)}>
          Collapse
        </Button>
        <IconButton label="Close" onClick={onClose} tipSide="left" className="btw__close">
          <Icon.X />
        </IconButton>
      </header>
      {sections.map(([title, body]) => (
        <section key={title} className="btw__section">
          <h3>
            <button type="button" aria-expanded={!!open[title]} onClick={() => setOpen((o) => ({ ...o, [title]: !o[title] }))}>
              <Icon.Chevron size={16} /> {title}
            </button>
          </h3>
          {open[title] && <div className="btw__body">{body}</div>}
        </section>
      ))}
    </aside>
  );
}
