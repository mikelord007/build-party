import { describe, expect, it } from "vitest";
import { AudioEngine, audioCounters } from "./engine";
import { SOUND_NAMES } from "./sounds";
import { DEFAULT_SOUND, soundStore, updateSound } from "./settings";

describe("audio", () => {
  it("has a recipe for every gameplay cue", () => {
    for (const n of ["click", "tick", "go", "coin", "chest-open", "checkpoint", "finish", "fanfare", "jump", "land", "step", "slide", "flap", "hoof", "splash", "bridge-raise", "bridge-lower", "error"]) expect(SOUND_NAMES).toContain(n);
  });

  it("stays silent and leak-free before a gesture (no AudioContext without one)", () => {
    const before = { ...audioCounters };
    const e = new AudioEngine();
    expect(e.ready).toBe(false);
    expect(e.play("coin")).toBe(false);
    e.dispose();
    e.dispose();
    expect(audioCounters.contexts).toBe(before.contexts);
    expect(audioCounters.listeners).toBe(before.listeners);
  });

  it("sound settings default and patch", () => {
    expect(soundStore.get()).toEqual(DEFAULT_SOUND);
    updateSound({ reduceSound: true });
    expect(soundStore.get().reduceSound).toBe(true);
    updateSound({ reduceSound: false });
  });
});
