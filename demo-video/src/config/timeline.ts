// Scene structure, transitions, captions and the audio mix.
// Each scene is a list of segments (seconds). Segments marked `flex` absorb extra time when a
// voiceover file is longer than the plan (see ../timeline/resolve.ts).
// `shots` says which segments each footage shot covers: [firstSegment, lastSegment].

import type { ShotId } from "./media";

export const FPS = 30;
export const WIDTH = 1920;
export const HEIGHT = 1080;

export type SceneId = "s1" | "s2" | "s3" | "s4" | "s5" | "s6" | "s7" | "s8" | "s9";

export type TransitionIn =
  | { kind: "cut" }
  /** Two flat colour blocks (coral, teal) cross the frame. Drawn over the cut, does not shorten the film. */
  | { kind: "blockWipe"; frames: number }
  /** Cross-fade. Overlaps the two scenes, so it shortens the film by `frames`. */
  | { kind: "fade"; frames: number };

export type Segment = { id: string; sec: number; flex?: boolean };

export type SceneDef = {
  title: string;
  segments: Segment[];
  transitionIn: TransitionIn;
  shots: Partial<Record<ShotId, [string, string]>>;
  /** Seconds kept after the last voiceover line ends before the scene may end. */
  tailSec: number;
};

export const SCENE_ORDER: SceneId[] = ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9"];

export const SCENES: Record<SceneId, SceneDef> = {
  s1: {
    title: "Opening hook",
    transitionIn: { kind: "cut" },
    tailSec: 0.6,
    segments: [
      { id: "kart", sec: 3.2 },
      { id: "tractor", sec: 3.8, flex: true },
    ],
    shots: { s1_kart: ["kart", "kart"], s1_tractor: ["tractor", "tractor"] },
  },
  s2: {
    title: "Introduction and world generation",
    transitionIn: { kind: "cut" },
    tailSec: 0.6,
    segments: [
      { id: "logo", sec: 2.0 },
      { id: "home", sec: 6.3 },
      { id: "generate", sec: 6.7, flex: true },
    ],
    shots: { s2_tractor: ["logo", "logo"], s2_home: ["home", "home"], s2_generate: ["generate", "generate"] },
  },
  s3: {
    title: "Multiplayer creation",
    transitionIn: { kind: "cut" },
    tailSec: 0.5,
    segments: [
      { id: "invite", sec: 1.8 },
      { id: "join", sec: 1.9 },
      { id: "split", sec: 16.3 },
      // Alternatives: Manu previews and chooses one of the castle options (each built in its own
      // Archil sandbox fork). Ends back on the equal split; Scene 4 pulls back from it.
      { id: "pick", sec: 5.6, flex: true },
    ],
    shots: {
      s3_invite: ["invite", "invite"],
      s3_join: ["join", "join"],
      s3_manu: ["split", "split"],
      s3_sam: ["split", "split"],
      s3_pick_manu: ["pick", "pick"],
      s3_pick_sam: ["pick", "pick"],
    },
  },
  s4: {
    title: "Archil infrastructure (animated)",
    transitionIn: { kind: "cut" },
    tailSec: 1.2,
    // The whole scene is InfraSequence (src/infra). Its footage shots use plannedSec.
    segments: [{ id: "infra", sec: 30, flex: true }],
    shots: {},
  },
  s5: {
    title: "Checkpoints and branching",
    transitionIn: { kind: "cut" },
    tailSec: 0.8,
    segments: [
      { id: "save", sec: 2.8 }, // short, so the checkpoint animation plays under vo-05a
      { id: "branch", sec: 7.0 },
      { id: "split", sec: 8.0, flex: true },
    ],
    shots: { s5_save: ["save", "save"], s5_original: ["split", "split"], s5_fork: ["split", "split"] },
  },
  s6: {
    title: "The tractor",
    transitionIn: { kind: "cut" },
    tailSec: 0.3,
    segments: [
      { id: "prompt", sec: 4.5 },
      { id: "arrive", sec: 4.0 },
      { id: "getin", sec: 2.5 },
      { id: "drive", sec: 6.0, flex: true },
    ],
    shots: {
      s6_original: ["prompt", "arrive"],
      s6_fork: ["prompt", "arrive"],
      s6_getin: ["getin", "getin"],
      s6_drive: ["drive", "drive"],
    },
  },
  s7: {
    title: "Bringing it back",
    transitionIn: { kind: "cut" },
    tailSec: 0.8,
    segments: [
      { id: "hold", sec: 2.55 }, // ends on "Absolutely" (vo-07c): the smash cut
      { id: "bring", sec: 2.55 }, // the insert starts 15 f earlier so the landing meets "shared island"
      { id: "insert", sec: 3.4 },
      { id: "split", sec: 7.0, flex: true },
    ],
    shots: {
      s7_tractor: ["hold", "hold"],
      s7_bring: ["bring", "bring"],
      s7_manu: ["split", "split"],
      s7_sam: ["split", "split"],
    },
  },
  s8: {
    title: "Playing the game",
    transitionIn: { kind: "cut" },
    tailSec: 0.4,
    segments: [
      { id: "play", sec: 1.5 },
      { id: "countdown", sec: 3.0 },
      { id: "race", sec: 3.0 },
      { id: "castle", sec: 2.5 },
      { id: "results", sec: 2.0 },
      { id: "build", sec: 2.0, flex: true },
    ],
    shots: {
      s8_play: ["play", "play"],
      s8_countdown: ["countdown", "countdown"],
      s8_race: ["race", "race"],
      s8_castle: ["castle", "castle"],
      s8_results: ["results", "results"],
      s8_build: ["build", "build"],
    },
  },
  s9: {
    title: "Publishing and closing",
    transitionIn: { kind: "blockWipe", frames: 14 },
    tailSec: 1.5,
    segments: [
      { id: "publish", sec: 1.7 },
      { id: "gallery", sec: 1.3 },
      { id: "stranger", sec: 1.6 },
      { id: "closing", sec: 4.4, flex: true },
    ],
    shots: {
      s9_publish: ["publish", "publish"],
      s9_gallery: ["gallery", "gallery"],
      s9_stranger: ["stranger", "stranger"],
      s9_closing: ["closing", "closing"],
    },
  },
};

/** Labels shared with the infra sequences so the animation and the split screen match. */
export const LABELS = {
  original: "Original World",
  fork: "Forked World",
  checkpointName: "Race Day",
  strangerPlate: "opened from the link",
} as const;

export const CAPTIONS = {
  /** "always" (design default), "whenNoVoiceover" (subtitles only where a VO file is missing), or "never". */
  mode: "always" as "always" | "whenNoVoiceover" | "never",
};

/** Burn the "PREVIEW RENDER: n clips missing" strip when any footage is a placeholder. */
export const SHOW_PREVIEW_STRIP = true;

// ---------------------------------------------------------------------------- audio
// Levels in dB (0 = unity). Bus levels multiply with per-shot volume from media.ts.
export const AUDIO = {
  voDb: 0,
  /** Music level when nothing is spoken. */
  musicAloneDb: -6,
  /** Music level under voiceover. */
  musicDuckedDb: -20,
  /** Full-energy moments: [scene, fromSec, toSec]. */
  musicFull: [
    ["s1", 0, 3.2],
    ["s2", 0.5, 1.6],
    ["s8", 0, 14],
  ] as Array<[SceneId, number, number]>,
  /** Music muted: [scene, fromSec, toSec] (the two comedic stops). Use toSec 999 for "to scene end". */
  musicStops: [
    ["s1", 3.2, 999],
    ["s2", 0, 0.5],
    ["s6", 11.8, 999],
    ["s7", 0, 2.55],
  ] as Array<[SceneId, number, number]>,
  /** Duck attack before / release after a line, seconds. Gaps shorter than mergeGapSec stay ducked. */
  duckAttackSec: 0.2,
  duckReleaseSec: 0.4,
  mergeGapSec: 0.67,
  /** Music fade in/out at the very start and end of the film, seconds. */
  musicFadeInSec: 0.05,
  musicFadeOutSec: 2.5,
  /** Game-audio bus under voiceover and when alone. */
  gameDuckedDb: -18,
  gameAloneDb: -8,
  sfxDb: -10,
  /** Music file candidates in public/music/ (first that exists wins). */
  musicFiles: ["track.mp3", "track.wav"],
  /** Seconds into the music file where the film starts. */
  musicStartSec: 0,
};

export const dbToGain = (db: number) => (db <= -90 ? 0 : Math.pow(10, db / 20));
