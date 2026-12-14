/**
 * Extra Sound rows for the Settings sheet: master volume, ambience mute, music volume / mute,
 * "Now playing" with a "Next track" button, and "Reduce sound". (The global Mute and the Effects /
 * Ambience sliders are the shared HUD settings rendered just above.)
 */
import { useStore } from "../lib/store";
import { Button, Slider, Switch } from "../ui/primitives";
import { musicControl, nowPlayingStore } from "./music/player";
import { soundStore, updateSound } from "./settings";

const pct = (v: number) => `${Math.round(v * 100)}%`;

export function SoundSettings() {
  const s = useStore(soundStore);
  const now = useStore(nowPlayingStore);
  return (
    <>
      <Switch label="Mute ambience" checked={s.ambienceMuted} onChange={(v) => updateSound({ ambienceMuted: v })} testId="mute-ambience" />
      <Slider label="Volume" value={s.volume} min={0} max={1} step={0.05} onChange={(v) => updateSound({ volume: v })} format={pct} />
      <Slider label="Music" value={s.music} min={0} max={1} step={0.05} onChange={(v) => updateSound({ music: v })} format={pct} />
      <Switch label="Mute music" checked={s.musicMuted} onChange={(v) => updateSound({ musicMuted: v })} testId="mute-music" />
      <div className="field-row" data-testid="now-playing">
        <span className="field-row__label" aria-live="polite">
          Now playing: {now ? now.name : "nothing yet (starts after your first click or key press)"}
        </span>
        <Button size="sm" disabled={!now} onClick={() => musicControl.current?.next()} data-testid="next-track">
          Next track
        </Button>
      </div>
      <Switch
        label="Reduce sound"
        helper="Quieter, with only the important cues: no footsteps, music or background loops."
        checked={s.reduceSound}
        onChange={(v) => updateSound({ reduceSound: v })}
        testId="reduce-sound"
      />
    </>
  );
}
