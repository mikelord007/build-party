/** Extra Sound rows for the Settings sheet: master volume, music and "Reduce sound". */
import { useStore } from "../lib/store";
import { Slider, Switch } from "../ui/primitives";
import { soundStore, updateSound } from "./settings";

const pct = (v: number) => `${Math.round(v * 100)}%`;

export function SoundSettings() {
  const s = useStore(soundStore);
  return (
    <>
      <Slider label="Volume" value={s.volume} min={0} max={1} step={0.05} onChange={(v) => updateSound({ volume: v })} format={pct} />
      <Slider label="Music" value={s.music} min={0} max={1} step={0.05} onChange={(v) => updateSound({ music: v })} format={pct} />
      <Switch
        label="Reduce sound"
        helper="Quieter, with only the important cues: no footsteps or background loops."
        checked={s.reduceSound}
        onChange={(v) => updateSound({ reduceSound: v })}
        testId="reduce-sound"
      />
    </>
  );
}
