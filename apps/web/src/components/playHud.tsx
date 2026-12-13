/** Play-mode HUD (spec 6.3 to 6.6): countdown, objective banner with timer, mini/full scoreboard, results with rematch. */
import { useEffect, useState } from "react";
import { Button, Swatch, cx } from "../ui/primitives";
import { Icon } from "../ui/icons";

export function Countdown({ from = 3, objective, onGo, reducedMotion }: { from?: number; objective: string; onGo?: () => void; reducedMotion?: boolean }) {
  const [n, setN] = useState(from);
  useEffect(() => {
    if (n < 0) return;
    const t = setTimeout(() => {
      if (n === 0) onGo?.();
      setN((x) => x - 1);
    }, 1000);
    return () => clearTimeout(t);
  }, [n, onGo]);
  if (n < 0) return null;
  return (
    <div className="countdown" data-testid="countdown">
      <p className="countdown__objective">{objective}</p>
      <p key={n} className={cx("countdown__num", !reducedMotion && "is-animated")} aria-hidden="true">
        {n === 0 ? "Go" : n}
      </p>
      <span className="sr-only" aria-live="assertive">
        {n === from ? `Round starts in ${from}` : n === 0 ? "Go" : ""}
      </span>
    </div>
  );
}

export function formatClock(s: number): string {
  const m = Math.floor(Math.max(0, s) / 60);
  const r = Math.floor(Math.max(0, s) % 60);
  return `${m}:${String(r).padStart(2, "0")}`;
}

export function ObjectiveBanner({ text, progress, secondsLeft, personal }: { text: string; progress?: string; secondsLeft: number; personal?: string }) {
  const urgent = secondsLeft < 10;
  return (
    <div className="objective" data-testid="objective">
      <div className="objective__pill glass" aria-live="polite">
        <Icon.Flag size={18} />
        <span className="objective__text">
          {text}
          {progress && <>: {progress}</>}
        </span>
        <span className={cx("objective__timer", urgent && "is-urgent")} data-motion={urgent ? "essential" : undefined}>
          {urgent && <Icon.Help size={14} />}
          {formatClock(secondsLeft)}
        </span>
      </div>
      {personal && <div className="objective__personal glass">{personal}</div>}
    </div>
  );
}

export interface ScoreRow {
  id: string;
  name: string;
  slot: number;
  score: number;
  you?: boolean;
  stat?: string;
}

export function MiniScoreboard({ rows, onOpen }: { rows: readonly ScoreRow[]; onOpen?: () => void }) {
  const sorted = [...rows].sort((a, b) => b.score - a.score);
  const top = sorted.slice(0, 4);
  const me = sorted.find((r) => r.you);
  if (me && !top.includes(me)) top[3] = me;
  return (
    <button type="button" className="mini-score glass" onClick={onOpen} aria-label="Scoreboard" data-testid="mini-scoreboard">
      <ol>
        {top.map((r) => (
          <li key={r.id} className={cx(r.you && "is-you")} style={r.you ? { outlineColor: `var(--player-${r.slot})` } : undefined}>
            <span className="mini-score__rank">{sorted.indexOf(r) + 1}</span>
            <Swatch slot={r.slot} size={18} />
            <span className="mini-score__name">{r.name}</span>
            <span className="mini-score__pts mono">{r.score}</span>
          </li>
        ))}
      </ol>
    </button>
  );
}

export function FullScoreboard({ rows, column = "Points" }: { rows: readonly ScoreRow[]; column?: string }) {
  const sorted = [...rows].sort((a, b) => b.score - a.score);
  return (
    <div className="full-score glass-strong" role="dialog" aria-label="Scoreboard">
      <table>
        <thead>
          <tr>
            <th scope="col">#</th>
            <th scope="col">Player</th>
            <th scope="col">{column}</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((r, i) => (
            <tr key={r.id} className={cx(r.you && "is-you")}>
              <td>{i + 1}</td>
              <td>
                <Swatch slot={r.slot} size={18} /> {r.name}
              </td>
              <td className="mono">{r.score}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Results({ rows, youId, isHost, readyCount, total, onPlayAgain, onBackToBuild, onChangeRules, onStartNow, reducedMotion }: {
  rows: readonly ScoreRow[];
  youId: string;
  isHost: boolean;
  readyCount: number | null;
  total: number;
  onPlayAgain: () => void;
  onBackToBuild: () => void;
  onChangeRules: () => void;
  onStartNow?: () => void;
  reducedMotion?: boolean;
}) {
  const sorted = [...rows].sort((a, b) => b.score - a.score);
  const winner = sorted[0];
  const tie = sorted.length > 1 && sorted[0]!.score === sorted[1]!.score;
  const headline = !winner ? "Time's up" : tie ? "It's a tie" : winner.id === youId ? "You win" : sorted.some((r) => r.id === youId) ? `So close. ${winner.name} got there first.` : `${winner.name} wins`;
  const podium = [sorted[1], sorted[0], sorted[2]];
  return (
    <div className="results" data-surface="paper" role="dialog" aria-label="Round results" data-testid="results">
      <h2 className="results__title">{headline}</h2>
      <div className="podium" aria-hidden="true">
        {podium.map((r, i) =>
          r ? (
            <div key={r.id} className={cx("podium__step", `podium__step--${i}`, i === 1 && reducedMotion && "is-winner-outline")}>
              <Swatch slot={r.slot} size={28} />
              <span>{r.name}</span>
              <span className="mono">{r.score}</span>
              <span className="podium__block" style={{ background: `var(--player-${r.slot})` }} />
            </div>
          ) : (
            <div key={`empty-${i}`} className="podium__step" />
          ),
        )}
      </div>
      <table className="results__table">
        <tbody>
          {sorted.map((r, i) => (
            <tr key={r.id}>
              <td>{i + 1}</td>
              <td>
                <Swatch slot={r.slot} size={18} /> {r.name}
              </td>
              <td className="mono">{r.score}</td>
              <td className="muted">{r.stat}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="results__actions">
        <Button variant="primary" size="lg" data-autofocus onClick={onPlayAgain}>
          {readyCount !== null ? `Waiting for others… ${readyCount} of ${total}` : "Play again"}
        </Button>
        {isHost && readyCount !== null && <Button onClick={onStartNow}>Start now</Button>}
        <Button onClick={onBackToBuild}>Back to building</Button>
        <Button onClick={onChangeRules}>Change the rules</Button>
      </div>
    </div>
  );
}
