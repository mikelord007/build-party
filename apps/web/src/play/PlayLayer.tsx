/**
 * Play HUD for shared worlds (spec 6): interaction prompt, mount bar, round panel (start / host
 * lock / queued rule changes), countdown, objective banner with the explicit rule and a timer, live
 * scoreboard (mini + full, a real table), inventory, wrong-gate hints and the next-gate marker,
 * results with rematch / back to building, spectator follow, and the VFX layer.
 * Everything comes from the GameplayClient's store; nothing is decided locally.
 */
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import type { WorldCtx } from "../world/hud";
import { useStore } from "../lib/store";
import { announce } from "../lib/announcer";
import { effectiveReducedMotion, settingsStore } from "../lib/settings";
import { Button, Swatch, Switch, clearToasts, cx, toast } from "../ui/primitives";
import { type GameplayClient, type PlayState, gameplayOf } from "./client";
import { type Objective, formatClock, formatRaceTime, headlineOf, isRanked, modeLabel, objectiveLine, objectiveOf, ordinal, progressOf, sortScores } from "./rules";
import type { ScoreView } from "./roomView";
import { Vfx } from "./Vfx";
import "./play.css";

const EDIT_ROLES = ["owner", "builder"];

function usePlay(client: GameplayClient): PlayState {
  return useStore(client.state);
}

/** Ticks a re-render every `ms` while `on` (timers, countdown). */
function useTicker(on: boolean, ms = 250): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setN((x) => x + 1), ms);
    return () => clearInterval(t);
  }, [on, ms]);
  return n;
}

export function PlayLayer({ ctx }: { ctx: WorldCtx }) {
  const client = gameplayOf(ctx.session.net);
  if (!client) return null;
  return <PlayLayerInner ctx={ctx} client={client} />;
}

function PlayLayerInner({ ctx, client }: { ctx: WorldCtx; client: GameplayClient }) {
  const ps = usePlay(client);
  const hud = useStore(ctx.store);
  const role = useStore(ctx.session.net!.role);
  const settings = useStore(settingsStore);
  const reduced = effectiveReducedMotion(settings);
  const [fullScore, setFullScore] = useState(false);
  const world = ctx.session.world.worldState;
  const stage = ps.round.stage;
  const inRound = stage === "countdown" || stage === "active";
  // The rules the room's round actually uses (`round.rules`); the document may hold changes queued
  // for the next round, which a late joiner must not see as the current objective.
  const activeRules = ps.roundRules?.rules ?? null;
  const liveObjective = useMemo(() => objectiveOf(activeRules ? { ...world, rules: activeRules } : world, ps.round.mode || ps.env?.mode || undefined), [world, activeRules, ps.round.mode, ps.env?.mode]);
  // A running round keeps the rules it started with (mid-round rule edits are queued server-side):
  // freeze the objective per round id until the world returns to the lobby. Re-freeze once the
  // server's `round.rules` arrives (a late joiner's first frame may only have the document's).
  const frozen = useRef<{ key: string; o: typeof liveObjective } | null>(null);
  const freezeKey = `${ps.round.roundId}|${activeRules ? "round" : "doc"}`;
  if (stage === "lobby") frozen.current = null;
  else if (!frozen.current || frozen.current.key !== freezeKey) frozen.current = { key: freezeKey, o: liveObjective };
  const objective = frozen.current?.o ?? liveObjective;

  useEffect(() => {
    client.attachView(ctx.view);
    // Test / diagnostic hook (also set at attach time when the debug object already existed).
    const dbg = window.__bpDebug as unknown as { play?: unknown } | undefined;
    if (dbg) dbg.play = client;
  }, [client, ctx.view]);

  // In Build, E does not mount / use things (matches the "Play to ..." hint).
  useEffect(() => client.setBuildMode(hud.mode === "build"), [client, hud.mode]);

  // Round start -> everyone into Play; return -> builders back to building.
  useEffect(
    () =>
      client.onRound(({ type }) => {
        if (type === "start" && ctx.store.get().mode !== "play") {
          ctx.view.setMode("play");
          ctx.store.set((s) => ({ ...s, mode: "play", tab: "team", promptCollapsed: true, lockPill: false }));
        }
        if (type === "return") {
          toast("Round over. The world is back as you built it.");
          if (EDIT_ROLES.includes(ctx.session.net!.role.get()) && ctx.store.get().mode !== "build") {
            ctx.view.setMode("build");
            ctx.store.set((s) => ({ ...s, mode: "build", tab: "agent", promptCollapsed: false }));
          }
        }
      }),
    [client, ctx],
  );

  // Tab / F-key scoreboard command (the HUD would otherwise say "No round is running").
  useEffect(
    () =>
      ctx.view.events.on("command", (c) => {
        if (c.cmd !== "scoreboard") return;
        const st = client.state.get().round.stage;
        if (st === "lobby" && !client.state.get().round.scores.length) return;
        (c as { handled: boolean }).handled = true;
        setFullScore((v) => !v);
      }),
    [client, ctx.view],
  );

  const me = client.myUserId;
  const myScore = ps.round.scores.find((s) => s.id === me) ?? null;
  const canStart = client.mayControlRound;
  const spectator = role === "spectator";

  return (
    <div className={cx("play-layer", hud.touch && "is-touch")} data-testid="play-layer" data-stage={stage}>
      <Vfx client={client} view={ctx.view} reduced={reduced} />
      {stage === "countdown" && <CountdownOverlay round={ps.round} objective={objective} reduced={reduced} skew={ps.clockSkew} />}
      {(inRound || stage === "results") && <ObjectiveBanner client={client} ps={ps} objective={objective} me={myScore} />}
      {ps.objective && !inRound && (
        <div className="play-quest glass" role="status" data-testid="quest-objective">
          {ps.objective}
        </div>
      )}
      {ps.hint && (
        <div className="play-hint" role="alert" data-testid="play-hint">
          {ps.hint}
        </div>
      )}
      {(inRound || stage === "results") && ps.round.mode === "race" && <NextGateMarker client={client} ctx={ctx} />}
      {ps.round.scores.length > 0 && stage !== "lobby" && isRanked(objective) && <MiniScore client={client} ps={ps} onOpen={() => setFullScore(true)} />}
      {fullScore && ps.round.scores.length > 0 && <FullScore client={client} ps={ps} onClose={() => setFullScore(false)} />}
      <RoundPanel client={client} ps={ps} ctx={ctx} canStart={canStart} isOwner={role === "owner"} objective={objective} mode={hud.mode} />
      {ps.riding && <MountBar client={client} ps={ps} touch={hud.touch} />}
      {!ps.riding && hud.flying && hud.touch && <HoverToggle client={client} />}
      {ps.prompt && !spectator && <InteractPrompt client={client} ps={ps} touch={hud.touch} build={hud.mode === "build"} />}
      {ps.inventory.length > 0 && <Inventory items={ps.inventory} />}
      {ps.effects.length > 0 && <Effects effects={ps.effects} reduced={reduced} />}
      {spectator && <SpectatorBar client={client} ctx={ctx} />}
      {ps.passive && <PassiveBanner client={client} />}
      {ps.results && stage === "results" && <ResultsCard client={client} ps={ps} ctx={ctx} canStart={canStart} reduced={reduced} />}
    </div>
  );
}

// ============================================================================================ countdown

function CountdownOverlay({ round, objective, reduced, skew }: { round: PlayState["round"]; objective: Objective; reduced: boolean; skew: number }) {
  useTicker(true, 100);
  // A zero-second start (server waiting on behaviour setup) shows "countdown" for about a tick with
  // startsAt ~ now: no overlay for that, the round just begins.
  const [brief] = useState(() => round.startsAt > 0 && round.startsAt - (Date.now() + skew) < 600);
  const left = Math.max(0, Math.ceil((round.startsAt - (Date.now() + skew)) / 1000));
  const shown = round.startsAt > 0 ? left : 3;
  if (brief) return null;
  return (
    <div className="play-countdown" data-testid="countdown" data-left={shown}>
      <p className="play-countdown__objective">{objectiveLine(objective)}</p>
      <p key={shown} className={cx("play-countdown__num", !reduced && "is-animated")} aria-hidden="true">
        {shown === 0 ? "Go" : shown}
      </p>
      <div className="play-countdown__lights" aria-hidden="true">
        {[3, 2, 1].map((n) => (
          <span key={n} className={cx("play-light", shown <= n - 1 && "is-on", shown === 0 && "is-go")} />
        ))}
      </div>
      {/* Spec 11: the countdown is announced (alert), once per number. */}
      <span className="sr-only" role="alert">
        {shown === 0 ? "Go" : `Round starts in ${shown}`}
      </span>
    </div>
  );
}

// ============================================================================================ objective

function ObjectiveBanner({ client, ps, objective, me }: { client: GameplayClient; ps: PlayState; objective: Objective; me: ScoreView | null }) {
  const [at, setAt] = useState({ ms: ps.round.remainingMs, t: performance.now() });
  useEffect(() => setAt({ ms: ps.round.remainingMs, t: performance.now() }), [ps.round.remainingMs]);
  useTicker(ps.round.stage === "active" && at.ms > 0, 250);
  const left = at.ms >= 0 && ps.round.stage === "active" ? Math.max(0, at.ms - (performance.now() - at.t)) : at.ms;
  const progress = progressOf(objective, me, ps.round.mode);
  const urgent = left >= 0 && left < 10_000 && ps.round.stage === "active";
  const rank = me && me.rank > 0 ? ordinal(me.rank) : null;
  const total = ps.round.scores.length;
  void client;
  return (
    <div className="play-objective" data-testid="objective">
      <div className="play-objective__pill glass" role="status" aria-live="polite">
        <span className="play-objective__goal" data-testid="objective-rule">
          {objectiveLine(objective)}
        </span>
        {progress && (
          <span className="play-objective__progress mono" data-testid="objective-progress">
            {progress}
          </span>
        )}
        {rank && total > 1 && isRanked(objective) && (
          <span className="play-objective__rank" data-testid="objective-rank">
            {rank} of {total}
          </span>
        )}
        {left >= 0 && ps.round.stage !== "countdown" && (
          <span className={cx("play-objective__timer mono", urgent && "is-urgent")} data-testid="round-timer" aria-label={`${Math.ceil(left / 1000)} seconds left`}>
            {formatClock(left)}
          </span>
        )}
      </div>
    </div>
  );
}

// ============================================================================================ scoreboard

interface Row {
  id: string;
  name: string;
  slot: number;
  score: number;
  rank: number;
  lap: number;
  checkpoint: number;
  finishedMs: number;
  you: boolean;
}

function rowsOf(client: GameplayClient, ps: PlayState): Row[] {
  return sortScores(ps.round.scores).map((s) => ({ ...s, name: client.nameOf(s.id), slot: client.slotOf(s.id), you: s.id === client.myUserId }));
}

function MiniScore({ client, ps, onOpen }: { client: GameplayClient; ps: PlayState; onOpen: () => void }) {
  const rows = rowsOf(client, ps);
  const top = rows.slice(0, 4);
  const me = rows.find((r) => r.you);
  if (me && !top.includes(me)) top[3] = me;
  const race = ps.round.mode === "race" || ps.round.mode === "obstacleCourse";
  return (
    <button type="button" className="play-mini glass" onClick={onOpen} data-testid="mini-scoreboard" aria-label="Scoreboard (Tab)">
      <ol>
        {top.map((r) => (
          <li key={r.id} className={cx(r.you && "is-you")} data-testid="mini-row" data-user={r.id} style={r.you ? ({ "--pc": `var(--player-${r.slot})` } as CSSProperties) : undefined}>
            <span className="play-mini__rank">{ordinal(r.rank > 0 ? r.rank : rows.indexOf(r) + 1)}</span>
            <Swatch slot={r.slot} size={16} />
            <span className="play-mini__name">{r.name}</span>
            <span className="play-mini__pts mono" data-testid="mini-score">
              {race ? (r.finishedMs >= 0 ? formatRaceTime(r.finishedMs) : `Lap ${r.lap + 1}`) : r.score}
            </span>
          </li>
        ))}
      </ol>
    </button>
  );
}

function FullScore({ client, ps, onClose }: { client: GameplayClient; ps: PlayState; onClose: () => void }) {
  const rows = rowsOf(client, ps);
  const race = ps.round.mode === "race" || ps.round.mode === "obstacleCourse";
  return (
    <div className="play-full glass-strong" role="dialog" aria-label="Scoreboard" data-testid="full-scoreboard" onKeyDown={(e) => e.key === "Escape" && onClose()}>
      <table>
        <caption>{modeLabel(ps.round.mode)} standings</caption>
        <thead>
          <tr>
            <th scope="col">Place</th>
            <th scope="col">Player</th>
            <th scope="col">Points</th>
            {race && <th scope="col">Lap</th>}
            {race && <th scope="col">Gate</th>}
            {race && <th scope="col">Time</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r.id} className={cx(r.you && "is-you")} aria-label={`${ordinal(r.rank > 0 ? r.rank : i + 1)}, ${r.you ? "you" : r.name}, ${r.score} points`}>
              <td>{ordinal(r.rank > 0 ? r.rank : i + 1)}</td>
              <td>
                <Swatch slot={r.slot} size={16} /> {r.name}
                {r.you && <span className="muted"> (you)</span>}
              </td>
              <td className="mono">{r.score}</td>
              {race && <td className="mono">{r.lap + 1}</td>}
              {race && <td className="mono">{r.checkpoint >= 0 ? r.checkpoint + 1 : "-"}</td>}
              {race && <td className="mono">{r.finishedMs >= 0 ? formatRaceTime(r.finishedMs) : ""}</td>}
            </tr>
          ))}
        </tbody>
      </table>
      <Button size="sm" onClick={onClose}>
        Close
      </Button>
    </div>
  );
}

// ============================================================================================ round panel

function RoundPanel({ client, ps, ctx, canStart, isOwner, objective, mode }: { client: GameplayClient; ps: PlayState; ctx: WorldCtx; canStart: boolean; isOwner: boolean; objective: Objective; mode: "build" | "play" }) {
  const stage = ps.round.stage;
  const rules = ps.roundRules?.rules ?? ctx.session.world.worldState.rules;
  const hasGame = rules.mode !== "sandbox" || rules.winCondition.kind !== "none";
  const locked = ps.round.hostLocked;
  const queued = (ps.round.queuedChanges > 0 || !!ps.roundRules?.queued) && (stage === "countdown" || stage === "active");
  if (stage === "results") return null;
  if (stage === "lobby") {
    // Free play (no game rules): nothing to start, so no panel.
    if (!hasGame) return null;
    return (
      <div className="play-round glass" data-testid="round-panel" data-mode={mode}>
        <div className="play-round__head">
          <strong>{modeLabel(rules.mode)}</strong>
          <span className="play-round__rule">{objectiveLine(objective)}</span>
        </div>
        {canStart && (
          <Button variant="primary" size="sm" onClick={() => client.startRound()} data-testid="round-start">
            Start round
          </Button>
        )}
        {!canStart && <p className="note">{locked ? `${client.nameOf(ownerOf(client) ?? "")} locked the round. Only they can start it.` : "Waiting for a builder to start the round."}</p>}
        {isOwner && <Switch label="Lock building during the round" helper="Only you can start, end or restart rounds." checked={locked} onChange={(v) => void client.setHostLock(v)} testId="host-lock" />}
      </div>
    );
  }
  return (
    <div className="play-round play-round--live" data-testid="round-panel" data-live="true">
      {queued && (
        <div className="play-queued glass" role="status" data-testid="queued-notice">
          Rule changes apply next round
          {canStart && (
            <Button size="sm" onClick={() => client.startRound({ restart: true })} data-testid="round-restart">
              Restart round
            </Button>
          )}
        </div>
      )}
      {locked && !isOwner && (
        <div className="play-locked glass" data-testid="host-locked">
          {client.nameOf(ownerOf(client) ?? "")} locked the round. Building is paused until it ends.
        </div>
      )}
      {canStart && (
        <Button size="sm" className="play-round__end" onClick={() => client.endRound()} data-testid="round-end">
          End round
        </Button>
      )}
    </div>
  );
}

/** Who locked the round: the server's lock holder, else the owner in the roster. */
function ownerOf(client: GameplayClient): string | null {
  return client.hostLockHolder ?? client.roster().find((r) => r.role === "owner")?.userId ?? null;
}

// ============================================================================================ results

function ResultsCard({ client, ps, ctx, canStart, reduced }: { client: GameplayClient; ps: PlayState; ctx: WorldCtx; canStart: boolean; reduced: boolean }) {
  const res = ps.results!;
  const youId = client.myUserId;
  const headline = headlineOf(res.rows, youId, res.reason);
  const podium = [res.rows[1], res.rows[0], res.rows[2]];
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Results replace the round's chatter: a "+100 coins!" toast must not sit over the table.
    clearToasts();
    ref.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    announce(headline);
  }, [headline]);
  return (
    <div className="play-results-wrap">
      <div ref={ref} className="results play-results" data-surface="paper" role="dialog" aria-modal="false" aria-label="Round results" data-testid="results">
        <h2 className="results__title" data-testid="results-headline">
          {headline}
        </h2>
        <div className="podium" aria-hidden="true">
          {podium.map((r, i) =>
            r ? (
              <div key={r.id} className={cx("podium__step", `podium__step--${i}`, i === 1 && reduced && "is-winner-outline")}>
                <Swatch slot={r.slot} size={28} />
                <span>{r.you ? "You" : r.name}</span>
                <span className="mono">{r.score}</span>
                <span className="podium__block" style={{ background: `var(--player-${r.slot})` }}>
                  <span className="podium__place">{ordinal(r.rank || (i === 1 ? 1 : i === 0 ? 2 : 3))}</span>
                </span>
              </div>
            ) : (
              <div key={`empty-${i}`} className="podium__step" />
            ),
          )}
        </div>
        <table className="results__table" data-testid="results-table">
          <caption className="sr-only">Final standings</caption>
          <thead className="results__head">
            <tr>
              <th scope="col">Place</th>
              <th scope="col">Player</th>
              <th scope="col" className="results__score">Score</th>
              <th scope="col">
                <span className="sr-only">Detail</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {res.rows.map((r, i) => (
              <tr key={r.id} data-testid="results-row" data-user={r.id} data-rank={r.rank || i + 1} aria-label={`${ordinal(r.rank || i + 1)}, ${r.you ? "you" : r.name}, ${r.score} points`}>
                <td>{ordinal(r.rank || i + 1)}</td>
                <td>
                  <Swatch slot={r.slot} size={18} /> {r.name}
                </td>
                <td className="mono results__score">{r.score}</td>
                <td className="muted">{r.stat}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="results__actions">
          {canStart ? (
            <Button variant="primary" size="lg" data-autofocus onClick={() => client.startRound()} data-testid="rematch">
              Play again
            </Button>
          ) : (
            <p className="note">Waiting for the host to start another round.</p>
          )}
          {canStart && (
            <Button onClick={() => client.returnToBuild()} data-testid="return-to-build">
              Back to building
            </Button>
          )}
          {canStart && (
            <Button
              onClick={() => {
                client.returnToBuild();
                ctx.store.set((s) => ({ ...s, promptCollapsed: false }));
                toast("Tell your agent what to change, then start a new round.");
              }}
            >
              Change the rules
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

// ============================================================================================ prompt / mount

function InteractPrompt({ client, ps, touch, build }: { client: GameplayClient; ps: PlayState; touch: boolean; build: boolean }) {
  const p = ps.prompt!;
  // Review P2-15: in Build the key does nothing useful, so the prompt is a hint, not a button
  // (E is ignored there too); getting off a mount still works in Build.
  if (build && p.action !== "dismount")
    return (
      <div className="play-prompt" data-testid="interact-prompt" data-target={p.id} data-kind={p.kind} data-build="true">
        <span className="play-prompt__btn play-prompt__hint glass">
          <span className="play-prompt__text" data-testid="interact-text">
            Play to {p.text.charAt(0).toLowerCase()}{p.text.slice(1)}
          </span>
        </span>
      </div>
    );
  return (
    <div className="play-prompt" data-testid="interact-prompt" data-target={p.id} data-kind={p.kind}>
      <button type="button" className={cx("play-prompt__btn glass", p.disabled && "is-disabled")} aria-disabled={p.disabled} onClick={() => client.interact()} aria-label={touch ? `Use: ${p.text.toLowerCase()}` : `${p.text} (E)`} data-testid="interact-button">
        {!touch && <kbd className="play-key">E</kbd>}
        <span className="play-prompt__text" data-testid="interact-text">
          {p.text}
        </span>
      </button>
    </div>
  );
}

function MountBar({ client, ps, touch }: { client: GameplayClient; ps: PlayState; touch: boolean }) {
  const r = ps.riding!;
  const keys: [string, string][] =
    r.kind === "flyer"
      ? [["W S", "Speed"], ["A D", "Turn"], ["Space", "Climb"], ["Shift", "Dive"], ["H", "Hover"], ["E", "Get off"]]
      : r.kind === "vehicle"
        ? [["W", "Drive"], ["S", "Brake"], ["A D", "Steer"], ["Shift", "Boost"], ["E", "Get out"]]
        : r.kind === "seat"
          ? [["E", "Get off"]]
          : [["W", "Go"], ["A D", "Turn"], ["Shift", "Gallop"], ["Space", "Jump"], ["E", "Get off"]];
  const kmh = Math.round(r.speed * 3.6);
  return (
    <div className="play-mount glass" data-testid="mount-bar" data-mount={r.id} data-kind={r.kind}>
      <span className="play-mount__name">{{ drive: "Driving", ride: "Riding", sail: "Sailing", fly: "Flying" }[r.verb] ?? "Riding"} {r.name.toLowerCase()}</span>
      {r.kind !== "seat" && (
        <span className="play-mount__speed mono" data-testid="speed" aria-label={`Speed ${kmh} kilometres per hour`}>
          {kmh} <small>km/h</small>
        </span>
      )}
      {r.kind === "flyer" && <span className="play-mount__alt">{r.airborne ? "Flying" : "Landed"}</span>}
      {!touch && (
        <ul className="play-mount__keys" aria-label="Riding controls">
          {keys.map(([k, v]) => (
            <li key={k}>
              <kbd className="play-key">{k}</kbd> {v}
            </li>
          ))}
        </ul>
      )}
      {/* Flyers climb / descend with the HUD's Fly up / Fly down buttons; this one boosts ground mounts. */}
      {touch && r.kind !== "seat" && r.kind !== "flyer" && (
        <button
          type="button"
          className="touch__btn play-touch-dive"
          aria-label="Boost"
          onPointerDown={() => (client.touchSprint = true)}
          onPointerUp={() => (client.touchSprint = false)}
          onPointerCancel={() => (client.touchSprint = false)}
          data-testid="touch-dive"
        >
          Boost
        </button>
      )}
    </div>
  );
}

/** Multi-tab: another tab controls my player; this one can still look, build and chat. */
function PassiveBanner({ client }: { client: GameplayClient }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="play-passive glass" role="status" data-testid="passive-banner">
      <span>Playing in another tab</span>
      <Button
        size="sm"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void client.playHere().finally(() => setBusy(false));
        }}
        data-testid="play-here"
      >
        Play here
      </Button>
    </div>
  );
}

/** Touch: hold position while flying on foot (keyboard: hold H). */
function HoverToggle({ client }: { client: GameplayClient }) {
  const [on, setOn] = useState(client.touchHover);
  useEffect(() => () => void (client.touchHover = false), [client]);
  return (
    <button
      type="button"
      className={cx("touch__btn play-touch-hover", on && "is-on")}
      aria-pressed={on}
      onClick={() => {
        client.touchHover = !on;
        setOn(!on);
      }}
      data-testid="touch-hover"
    >
      Hover
    </button>
  );
}

function Inventory({ items }: { items: PlayState["inventory"] }) {
  return (
    <ul className="play-inventory glass" aria-label="You are carrying" data-testid="inventory">
      {items.map((i) => (
        <li key={i.item} data-item={i.item}>
          <span className={cx("play-item", `play-item--${i.item}`)} aria-hidden="true" />
          {i.item} <span className="mono">×{i.count}</span>
        </li>
      ))}
    </ul>
  );
}

const EFFECT_COPY: Record<string, string> = { boost: "Boost", slick: "Slippery", shield: "Shield", grow: "Big", magnet: "Magnet" };

function Effects({ effects, reduced }: { effects: PlayState["effects"]; reduced: boolean }) {
  useTicker(true, 250);
  return (
    <>
      {effects.map((e) => (
        <div key={e.effect} className={cx("play-effect-overlay", `play-effect-overlay--${e.effect}`, reduced && "is-calm")} aria-hidden="true" />
      ))}
      <ul className="play-effects" aria-label="Power-ups" data-testid="effects">
        {effects.map((e) => (
          <li key={e.effect} className={cx("play-effect", `play-effect--${e.effect}`)}>
            {EFFECT_COPY[e.effect] ?? e.effect} <span className="mono">{Math.max(0, Math.ceil((e.until - Date.now()) / 1000))} s</span>
          </li>
        ))}
      </ul>
    </>
  );
}

// ============================================================================================ race marker

/** The marker (ring + label, drawn above its point) is about this tall. */
const GATE_MARKER_H = 64;

/**
 * Keep the gate marker from sliding under the objective bar: when it would overlap the bar, it
 * rests just below it at the same x (still pointing the right way across the screen).
 */
export function gateMarkerY(x: number, y: number, bar: { left: number; right: number; bottom: number } | null = objectiveBarRect()): number {
  if (!bar) return y;
  const pad = 8;
  const overlapsX = x + 60 > bar.left && x - 60 < bar.right;
  const minY = bar.bottom + pad + GATE_MARKER_H;
  return overlapsX && y < minY ? minY : y;
}

function objectiveBarRect(): { left: number; right: number; bottom: number } | null {
  if (typeof document === "undefined") return null;
  const r = document.querySelector("[data-testid=objective]")?.getBoundingClientRect();
  return r && r.width > 0 ? r : null;
}

function NextGateMarker({ client, ctx }: { client: GameplayClient; ctx: WorldCtx }) {
  const [m, setM] = useState<{ x: number; y: number; n: number; d: number; finish: boolean } | null>(null);
  useEffect(() => {
    const t = setInterval(() => {
      const g = client.nextGate();
      const me = client.session.players.predictedState?.position;
      if (!g || !me) return setM(null);
      const p = ctx.view.project([g.position[0], g.position[1] + 2, g.position[2]]);
      const d = Math.round(Math.hypot(g.position[0] - me[0], g.position[2] - me[2]));
      setM(p ? { x: p.x, y: gateMarkerY(p.x, p.y), n: g.number, d, finish: g.finish } : null);
    }, 100);
    return () => clearInterval(t);
  }, [client, ctx.view]);
  if (!m) return null;
  return (
    <div className="play-gate" style={{ left: m.x, top: m.y }} data-testid="next-gate" data-gate={m.n}>
      <span className="play-gate__ring" aria-hidden="true" />
      <span className="play-gate__label">
        {m.finish ? "Finish" : `Gate ${m.n}`} · {m.d} m
      </span>
    </div>
  );
}

// ============================================================================================ spectators

function SpectatorBar({ client, ctx }: { client: GameplayClient; ctx: WorldCtx }) {
  const [follow, setFollow] = useState<string | null>(null);
  const players = client.roster().filter((r) => r.role !== "spectator" && r.connected);
  useTicker(true, 1000);
  useEffect(() => {
    if (!follow) return;
    const t = setInterval(() => {
      const r = ctx.session.players.remotes(performance.now()).find((x) => client.session.players.rows().find((row) => row.sessionId === x.id)?.userId === follow);
      if (r) ctx.view.camera.frame(r.position);
    }, 250);
    return () => clearInterval(t);
  }, [follow, client, ctx]);
  return (
    <div className="play-spectate glass" data-testid="spectator-bar" role="group" aria-label="Watching">
      <span>Watching</span>
      <Button size="sm" variant={follow === null ? "primary" : undefined} onClick={() => setFollow(null)}>
        Free camera
      </Button>
      {players.slice(0, 6).map((p) => (
        <Button key={p.userId} size="sm" variant={follow === p.userId ? "primary" : undefined} onClick={() => setFollow(p.userId)}>
          Follow {p.name.split(" ")[0]}
        </Button>
      ))}
    </div>
  );
}
