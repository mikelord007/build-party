// ============================================================================
// THE ONE FILE YOU EDIT AFTER RECORDING.
//
// CLIPS   = the recordings (filenames match RECORDING_GUIDE.md; do not rename).
// SHOTS   = how a clip is used in a scene: source in-point, speed, volume, crop,
//           zoom keyframes, overlay markers.
//
// Units: seconds everywhere. Coordinates: source pixels of a 1920x1080 recording.
// Shot-relative times ("at", markers) are in OUTPUT seconds from the start of the
// shot on screen (after speed-up), so they line up with what you see in Studio.
//
// Scene lengths, segment lengths, transitions and audio levels live in
// ./timeline.ts. Voiceover lines live in ./narration.ts.
// ============================================================================

export type Rect = { x: number; y: number; w: number; h: number };

export type ClipId =
  | "01-home-create"
  | "02-invite-join"
  | "03a-castle-manu"
  | "03b-forest-sam"
  | "04-both-built"
  | "05-behind-the-world"
  | "06-save-and-fork"
  | "07a-tractor-fork-manu"
  | "07b-original-sam"
  | "08-tractor-drive"
  | "09a-bring-back-manu"
  | "09b-bring-back-sam"
  | "10-race"
  | "11-publish-and-play"
  | "12-closing-shot";

export type Clip = {
  /** File inside public/recordings/. */
  file: string;
  who: string;
  description: string;
  /** Usable footage the recording guide asks for (seconds). */
  usableSec: number;
  gameAudio: boolean;
  /**
   * For synchronised pairs (03, 07, 09): seconds from the start of this file to the sync
   * clap / key press. All shot in-points of the clip are measured from that moment, so
   * the two files of a pair stay aligned. 0 for unsynchronised clips.
   */
  syncOffsetSec: number;
};

export const CLIPS: Record<ClipId, Clip> = {
  "01-home-create": {
    file: "01-home-create.mp4",
    who: "Manu",
    description: "Home page: the prompt is typed, Create World clicked, the island generates piece by piece",
    usableSec: 16,
    gameAudio: false,
    syncOffsetSec: 0,
  },
  "02-invite-join": {
    file: "02-invite-join.mp4",
    who: "Manu",
    description: "Share, Copy link, then Sam's avatar arrives with a name label",
    usableSec: 6,
    gameAudio: false,
    syncOffsetSec: 0,
  },
  "03a-castle-manu": {
    file: "03a-castle-manu.mp4",
    who: "Manu (synced with 03b)",
    description: "Manu points at the hill, asks for a castle with 2 options, the castle builds, then he previews the options and chooses one",
    usableSec: 48,
    gameAudio: false,
    syncOffsetSec: 0,
  },
  "03b-forest-sam": {
    file: "03b-forest-sam.mp4",
    who: "Sam (synced with 03a)",
    description: "Sam asks for a forest behind the village, the forest builds (same wall clock as 03a, including the options pick)",
    usableSec: 48,
    gameAudio: false,
    syncOffsetSec: 0,
  },
  "04-both-built": {
    file: "04-both-built.mp4",
    who: "Manu",
    description: "Raised view panning across the finished castle and forest",
    usableSec: 4,
    gameAudio: false,
    syncOffsetSec: 0,
  },
  "05-behind-the-world": {
    file: "05-behind-the-world.mp4",
    who: "Manu",
    description: "The real Behind the world panel: castle job, Archil storage line, sandbox, output files",
    usableSec: 4,
    gameAudio: false,
    syncOffsetSec: 0,
  },
  "06-save-and-fork": {
    file: "06-save-and-fork.mp4",
    who: "Manu (original world)",
    description: 'History: named save "Race Day", then Fork World and the fork loading',
    usableSec: 10,
    gameAudio: false,
    syncOffsetSec: 0,
  },
  "07a-tractor-fork-manu": {
    file: "07a-tractor-fork-manu.mp4",
    who: "Manu, in the fork (synced with 07b)",
    description: "Manu asks for a tractor in the fork; it appears in front of him",
    usableSec: 18,
    gameAudio: false,
    syncOffsetSec: 0,
  },
  "07b-original-sam": {
    file: "07b-original-sam.mp4",
    who: "Sam, in the original (synced with 07a)",
    description: "Same spot in the original world: the ground stays empty",
    usableSec: 18,
    gameAudio: false,
    syncOffsetSec: 0,
  },
  "08-tractor-drive": {
    file: "08-tractor-drive.mp4",
    who: "Manu, in the fork",
    description: "Getting into the tractor and driving it, very slowly, past the castle",
    usableSec: 20,
    gameAudio: true,
    syncOffsetSec: 0,
  },
  "09a-bring-back-manu": {
    file: "09a-bring-back-manu.mp4",
    who: "Manu, original world (synced with 09b)",
    description: "Bring to my world: choose the fork, select the tractor, place it, Apply",
    usableSec: 12,
    gameAudio: false,
    syncOffsetSec: 0,
  },
  "09b-bring-back-sam": {
    file: "09b-bring-back-sam.mp4",
    who: "Sam, original world (synced with 09a)",
    description: "Sam watching the same ground; the tractor appears",
    usableSec: 12,
    gameAudio: false,
    syncOffsetSec: 0,
  },
  "10-race": {
    file: "10-race.mp4",
    who: "Manu (Sam racing too)",
    description: "Play mode, countdown, racing (incl. past the castle), results, back to Build",
    usableSec: 24,
    gameAudio: true,
    syncOffsetSec: 0,
  },
  "11-publish-and-play": {
    file: "11-publish-and-play.mp4",
    who: "Manu, then a new private window",
    description: "Publish with the generated cover, the public gallery, a stranger opening the play link",
    usableSec: 8,
    gameAudio: false,
    syncOffsetSec: 0,
  },
  "12-closing-shot": {
    file: "12-closing-shot.mp4",
    who: "Manu, Play mode",
    description: "One slow cinematic move across the island; centre uncluttered at the end",
    usableSec: 6,
    gameAudio: true,
    syncOffsetSec: 0,
  },
};

/** A camera keyframe. scale 1 = full frame. (cx, cy) = source point placed at frame centre. */
export type ZoomKey = {
  at: number;
  scale: number;
  cx: number;
  cy: number;
  /** Name of the zoom target (shown on placeholders). */
  name?: string;
  /** "push" = fast-out ease for the first push into a click, default "move". */
  ease?: "move" | "push";
};

export type Shot = {
  clip: ClipId;
  /** What happens in this part of the clip (shown on the placeholder). */
  action: string;
  /** Source in-point in seconds (measured from the clip's sync point). */
  inSec?: number;
  /** Start exactly where another shot ended (for shots that continue across a cut or scene). */
  continues?: ShotId;
  /** Extra seconds to skip after the continued shot's end. */
  continuesGapSec?: number;
  /** Playback speed. > 1.25 shows the "sped up" badge automatically. */
  rate: number;
  /** 0..1 game-audio level for this shot (multiplied by the game-audio bus). 0 = muted. */
  volume: number;
  /** Optional crop of the source (source pixels). Cropped area is scaled to fill. */
  crop?: Rect;
  /** Camera zoom keyframes. Omit for a static frame (a slow drift is added unless locked). */
  zoom?: ZoomKey[];
  /** Disable the subtle 1.00 -> 1.03 drift (comedic locked-off holds). */
  locked?: boolean;
  /** Overlay timing markers, output seconds from the shot start. */
  markers?: Record<string, number>;
  /** Overlay positions in source pixels (click points, label anchors). */
  points?: Record<string, { x: number; y: number }>;
  /** For shots used by the infra sequences, which set their own length: planned on-screen seconds. */
  plannedSec?: number;
};

export type ShotId =
  | "s1_kart"
  | "s1_tractor"
  | "s2_tractor"
  | "s2_home"
  | "s2_generate"
  | "s3_invite"
  | "s3_join"
  | "s3_manu"
  | "s3_sam"
  | "s3_pick_manu"
  | "s3_pick_sam"
  | "s4_pull_manu"
  | "s4_pull_sam"
  | "s4_btw"
  | "s4_return"
  | "s5_save"
  | "s5_original"
  | "s5_fork"
  | "s6_original"
  | "s6_fork"
  | "s6_getin"
  | "s6_drive"
  | "s7_tractor"
  | "s7_bring"
  | "s7_manu"
  | "s7_sam"
  | "s8_play"
  | "s8_countdown"
  | "s8_race"
  | "s8_castle"
  | "s8_results"
  | "s8_build"
  | "s9_publish"
  | "s9_gallery"
  | "s9_stranger"
  | "s9_closing";

const CENTER = { cx: 960, cy: 540 };

/**
 * Seconds of 03a/03b skipped between the Scene 3 split and the options pick (waiting for the
 * options to build). The same gap is applied to both clips so they stay in sync. Set it from the
 * real recordings: (03a time when the "2 options for your castle" tray shows both ready, minus 0.5 s)
 * minus (03a time where the split ends).
 */
export const PICK_GAP_SEC = 20;

export const SHOTS: Record<ShotId, Shot> = {
  // ---------------------------------------------------------------- Scene 1
  s1_kart: {
    clip: "10-race",
    action: "Fastest kart racing with the tropical island and water in view",
    inSec: 40,
    rate: 1,
    volume: 0.8,
    zoom: [
      { at: 0, scale: 1.03, ...CENTER },
      { at: 3.2, scale: 1.08, ...CENTER },
    ],
  },
  s1_tractor: {
    clip: "08-tractor-drive",
    action: "The tractor crawling past the castle (real speed, locked off)",
    inSec: 24,
    rate: 1,
    volume: 0.9,
    locked: true,
  },
  // ---------------------------------------------------------------- Scene 2
  s2_tractor: {
    clip: "08-tractor-drive",
    action: "Tractor still crawling, under the logo",
    continues: "s1_tractor",
    rate: 1,
    volume: 0.4,
    locked: true,
  },
  s2_home: {
    clip: "01-home-create",
    action: "Typing the prompt, then clicking Create World",
    inSec: 2,
    rate: 1.5,
    volume: 0,
    zoom: [
      { at: 0, scale: 1, ...CENTER },
      { at: 0.7, scale: 1.35, cx: 960, cy: 620, name: "prompt card", ease: "push" },
      { at: 5.0, scale: 1.35, cx: 960, cy: 620 },
      { at: 5.4, scale: 1.6, cx: 1180, cy: 700, name: "Create World" },
      { at: 5.9, scale: 1.6, cx: 1180, cy: 700 },
      { at: 6.3, scale: 1, ...CENTER },
    ],
    markers: { promptIn: 1.2, promptOut: 4.8, createClick: 5.6 },
    points: { createClick: { x: 1180, y: 700 }, promptCard: { x: 960, y: 620 } },
  },
  s2_generate: {
    clip: "01-home-create",
    action: "World generating piece by piece (sped up)",
    inSec: 30,
    rate: 8,
    volume: 0,
    zoom: [
      { at: 0, scale: 1, ...CENTER },
      { at: 0.6, scale: 1.25, cx: 1500, cy: 400, name: "progress list" },
      { at: 2.6, scale: 1.25, cx: 1500, cy: 400 },
      { at: 3.2, scale: 1.0, ...CENTER },
    ],
  },
  // ---------------------------------------------------------------- Scene 3
  s3_invite: {
    clip: "02-invite-join",
    action: "Share, then Copy link",
    inSec: 1,
    rate: 1.5,
    volume: 0,
    zoom: [
      { at: 0, scale: 1.5, cx: 1600, cy: 200, name: "Share", ease: "push" },
      { at: 0.9, scale: 1.5, cx: 1600, cy: 200 },
      { at: 1.3, scale: 1.5, cx: 1500, cy: 450, name: "Copy link" },
    ],
    markers: { shareClick: 0.3, copyClick: 1.4 },
    points: { shareClick: { x: 1600, y: 200 }, copyClick: { x: 1500, y: 450 } },
  },
  s3_join: {
    clip: "02-invite-join",
    action: "Sam's avatar arrives with his name label",
    inSec: 20,
    rate: 1,
    volume: 0,
    zoom: [
      { at: 0, scale: 1.15, ...CENTER, name: "Sam's avatar" },
      { at: 1.9, scale: 1.3, ...CENTER },
    ],
    markers: { samAppears: 0.3 },
  },
  s3_manu: {
    clip: "03a-castle-manu",
    action: "Manu clicks the hill, types the castle-with-2-options prompt, confirms the cost, the castle builds",
    inSec: 1,
    rate: 1,
    volume: 0,
    // jobApplied after the scene ends: Scene 3 closes with both builds still in progress.
    markers: { hillClick: 1.6, jobStart: 4.0, jobApplied: 99 },
    points: { hillClick: { x: 960, y: 520 } },
    zoom: [
      { at: 0, scale: 1, ...CENTER },
      { at: 1.0, scale: 1.25, cx: 960, cy: 520, name: "the hill" },
      { at: 4.5, scale: 1.25, cx: 960, cy: 520 },
      { at: 5.0, scale: 1, ...CENTER },
    ],
  },
  s3_sam: {
    clip: "03b-forest-sam",
    action: "Sam types the forest prompt, the forest builds",
    inSec: 1,
    rate: 1,
    volume: 0,
    markers: { jobStart: 6.0, jobApplied: 99 },
  },
  // Alternatives pick (Archil sandbox forks). Same wall clock in both clips, PICK_GAP_SEC later.
  s3_pick_manu: {
    clip: "03a-castle-manu",
    action: 'Options tray "2 options for your castle": Preview B, then Choose B',
    continues: "s3_manu",
    continuesGapSec: PICK_GAP_SEC,
    rate: 1,
    volume: 0,
    // Output seconds from the shot start. Tray position is a guess until the footage exists.
    markers: { trayIn: 0.2, previewClick: 1.6, chooseClick: 3.6 },
    points: { previewClick: { x: 820, y: 930 }, chooseClick: { x: 960, y: 930 }, tray: { x: 960, y: 820 } },
    zoom: [
      { at: 0, scale: 1, ...CENTER },
      { at: 0.6, scale: 1.35, cx: 960, cy: 800, name: "the options tray", ease: "push" },
      { at: 4.2, scale: 1.35, cx: 960, cy: 800 },
      { at: 4.9, scale: 1, ...CENTER },
    ],
  },
  s3_pick_sam: {
    clip: "03b-forest-sam",
    action: "Sam's forest, same moment as Manu's pick",
    continues: "s3_sam",
    continuesGapSec: PICK_GAP_SEC,
    rate: 1,
    volume: 0,
  },
  // ---------------------------------------------------------------- Scene 4 (used by src/infra)
  s4_pull_manu: {
    clip: "03a-castle-manu",
    action: "Continues the Scene 3 split after the pick: the chosen castle option lands (the camera pulls back under the game)",
    continues: "s3_pick_manu",
    rate: 1,
    volume: 0,
    plannedSec: 5,
  },
  s4_pull_sam: {
    clip: "03b-forest-sam",
    action: "Continues the Scene 3 split: Sam's forest",
    continues: "s3_pick_sam",
    rate: 1,
    volume: 0,
    plannedSec: 5,
  },
  s4_btw: {
    clip: "05-behind-the-world",
    action: "Brief intercut: the real Behind the world panel (castle job, Archil storage, sandbox, outputs)",
    inSec: 6,
    rate: 1,
    volume: 0,
    plannedSec: 2.5,
  },
  s4_return: {
    clip: "04-both-built",
    action: "Back to the game: castle and forest, after the zoom into the disk",
    inSec: 1,
    rate: 1,
    volume: 0,
    plannedSec: 3,
  },
  // ---------------------------------------------------------------- Scene 5
  s5_save: {
    clip: "06-save-and-fork",
    action: 'History: typing the save name "Race Day", the new save entry, then Fork World',
    // Segment is 2.8 s (the checkpoint animation follows under vo-05a): source 5.2-10.8 s at 2x.
    inSec: 5.2,
    rate: 2.0,
    volume: 0,
    zoom: [
      { at: 0, scale: 1.5, cx: 1500, cy: 400, name: "save-name field", ease: "push" },
      { at: 0.6, scale: 1.5, cx: 1500, cy: 400 },
      { at: 0.8, scale: 1.5, cx: 1500, cy: 520, name: "new save entry" },
      { at: 1.9, scale: 1.5, cx: 1500, cy: 520 },
      { at: 2.1, scale: 1.6, cx: 1500, cy: 760, name: "Fork World" },
    ],
    markers: { saveEntry: 0.9, forkClick: 2.5 },
    points: { forkClick: { x: 1500, y: 760 }, saveEntry: { x: 1500, y: 520 } },
  },
  s5_original: {
    clip: "07b-original-sam",
    action: "Sam in the original world, same spot as Manu (before the tractor prompt)",
    inSec: 0,
    rate: 1,
    volume: 0,
  },
  s5_fork: {
    clip: "07a-tractor-fork-manu",
    action: "Manu in the fork, same spot as Sam (before the tractor prompt)",
    inSec: 0,
    rate: 1,
    volume: 0,
  },
  // ---------------------------------------------------------------- Scene 6
  s6_original: {
    clip: "07b-original-sam",
    action: "Original world: ground stays empty",
    continues: "s5_original",
    rate: 1,
    volume: 0,
  },
  s6_fork: {
    clip: "07a-tractor-fork-manu",
    action: "Fork: the tractor prompt is typed and the tractor appears",
    continues: "s5_fork",
    rate: 1,
    volume: 0,
    markers: { tractorAppears: 6.5 },
  },
  s6_getin: {
    clip: "08-tractor-drive",
    action: 'Play, walk to the tractor, "Drive the tractor" prompt, press E',
    inSec: 1,
    rate: 1.5,
    volume: 0.6,
    zoom: [
      { at: 0, scale: 1, ...CENTER },
      { at: 1.0, scale: 1.3, cx: 960, cy: 760, name: "Drive the tractor prompt" },
      { at: 2.0, scale: 1.3, cx: 960, cy: 760 },
      { at: 2.5, scale: 1, ...CENTER },
    ],
  },
  s6_drive: {
    clip: "08-tractor-drive",
    action: "Driving straight, camera behind the tractor. Real speed. The slowness is the joke.",
    inSec: 6,
    rate: 1,
    volume: 0.9,
    locked: true,
  },
  // ---------------------------------------------------------------- Scene 7
  s7_tractor: {
    clip: "08-tractor-drive",
    action: "Still driving, still slow",
    continues: "s6_drive",
    rate: 1,
    volume: 0.9,
    locked: true,
  },
  s7_bring: {
    clip: "09a-bring-back-manu",
    action: "Bring to my world: the fork chosen as source, the tractor selected",
    inSec: 1,
    rate: 1.3,
    volume: 0,
    zoom: [
      { at: 0, scale: 1.5, cx: 1400, cy: 420, name: "source list (fork chosen)", ease: "push" },
      { at: 1.4, scale: 1.5, cx: 1400, cy: 420 },
      { at: 2.0, scale: 1.5, cx: 1400, cy: 600, name: "tractor selected" },
    ],
  },
  s7_manu: {
    clip: "09a-bring-back-manu",
    action: "Ghost of the tractor on the ground, Apply clicked",
    inSec: 5,
    rate: 1,
    volume: 0,
    markers: { applyClick: 1.2 },
    points: { applyClick: { x: 1400, y: 820 }, launch: { x: 960, y: 640 } },
  },
  s7_sam: {
    clip: "09b-bring-back-sam",
    action: "Sam's view of the same ground: the tractor appears",
    inSec: 5,
    rate: 1,
    volume: 0,
    markers: { tractorAppears: 2.4 },
    points: { tractorAppears: { x: 960, y: 640 } },
  },
  // ---------------------------------------------------------------- Scene 8
  s8_play: {
    clip: "10-race",
    action: "Clicking Play",
    inSec: 1,
    rate: 1,
    volume: 0.5,
    zoom: [
      { at: 0, scale: 1.6, cx: 960, cy: 120, name: "Build/Play switch", ease: "push" },
      { at: 1.2, scale: 1.6, cx: 960, cy: 120 },
      { at: 1.5, scale: 1, ...CENTER },
    ],
    markers: { playClick: 0.4 },
    points: { playClick: { x: 960, y: 120 } },
  },
  s8_countdown: {
    clip: "10-race",
    action: "Start round: the countdown, real time",
    inSec: 5,
    rate: 1,
    volume: 0.9,
    markers: { beep1: 0.3, beep2: 1.3, beep3: 2.3 },
  },
  s8_race: {
    clip: "10-race",
    action: "Karts launching and racing fast",
    inSec: 9,
    rate: 1,
    volume: 0.8,
    zoom: [
      { at: 0, scale: 1.03, ...CENTER },
      { at: 3, scale: 1.1, ...CENTER },
    ],
  },
  s8_castle: {
    clip: "10-race",
    action: "Racing past the castle on the hill",
    inSec: 30,
    rate: 1,
    volume: 0.7,
    zoom: [
      { at: 0, scale: 1, ...CENTER },
      { at: 2.5, scale: 1.15, cx: 1200, cy: 420, name: "castle" },
    ],
    markers: { labelIn: 0.3, labelOut: 2.2 },
    points: { castle: { x: 1250, y: 380 } },
  },
  s8_results: {
    clip: "10-race",
    action: "Results screen",
    inSec: 90,
    rate: 1,
    volume: 0.5,
    zoom: [
      { at: 0, scale: 1, ...CENTER },
      { at: 0.7, scale: 1.2, ...CENTER, name: "results card" },
    ],
  },
  s8_build: {
    clip: "10-race",
    action: "Back to Build",
    inSec: 96,
    rate: 1,
    volume: 0.4,
    zoom: [
      { at: 0, scale: 1.6, cx: 960, cy: 120, name: "mode switch", ease: "push" },
      { at: 1.0, scale: 1.6, cx: 960, cy: 120 },
      { at: 1.4, scale: 1, ...CENTER },
    ],
    markers: { buildClick: 0.5 },
    points: { buildClick: { x: 960, y: 120 } },
  },
  // ---------------------------------------------------------------- Scene 9
  s9_publish: {
    clip: "11-publish-and-play",
    action: "Publish dialog with the generated cover; confirm",
    inSec: 2,
    rate: 1.3,
    volume: 0,
    zoom: [
      { at: 0, scale: 1.5, ...CENTER, name: "cover preview", ease: "push" },
      { at: 1.7, scale: 1.5, ...CENTER },
    ],
  },
  s9_gallery: {
    clip: "11-publish-and-play",
    action: "Public gallery with this game's card",
    inSec: 20,
    rate: 1,
    volume: 0,
    zoom: [
      { at: 0, scale: 1.2, ...CENTER },
      { at: 1.3, scale: 1.4, ...CENTER, name: "this game's card" },
    ],
  },
  s9_stranger: {
    clip: "11-publish-and-play",
    action: "A new private window opens the play link and walks around",
    inSec: 40,
    rate: 1,
    volume: 0,
  },
  s9_closing: {
    clip: "12-closing-shot",
    action: "Slow cinematic move across the island (logo goes over the end)",
    inSec: 2,
    rate: 1,
    volume: 0.4,
  },
};
