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
void CENTER;

/**
 * Seconds of 03a/03b skipped between the Scene 3 split and the options pick (waiting for the
 * options to build). The same gap is applied to both clips so they stay in sync. Set it from the
 * real recordings: (03a time when the "2 options for your castle" tray shows both ready, minus 0.5 s)
 * minus (03a time where the split ends).
 */
export const PICK_GAP_SEC = 20;

export const SHOTS: Record<ShotId, Shot> = {
  // ---------------------------------------------------------------- Scene 1
  s1_kart: { clip: "01-home-create", action: "The race track", inSec: 121, rate: 1, volume: 0 },
  s1_tractor: { clip: "08-tractor-drive", action: "Tractor past the castle", inSec: 62, rate: 1, volume: 0.6, locked: true },
  // ---------------------------------------------------------------- Scene 2
  s2_tractor: {
    clip: "08-tractor-drive",
    action: "Tractor still crawling, under the logo",
    continues: "s1_tractor",
    rate: 1,
    volume: 0.4,
    locked: true,
  },
  s2_home: { clip: "01-home-create", action: "Typing the prompt, Create World", inSec: 2, rate: 2, volume: 0,
    zoom: [ { at: 0, scale: 1, cx: 960, cy: 540 }, { at: 0.7, scale: 1.3, cx: 960, cy: 480, ease: "push" }, { at: 5.6, scale: 1.3, cx: 960, cy: 480 }, { at: 6.2, scale: 1, cx: 960, cy: 540 } ],
    markers: { promptIn: 1.2, promptOut: 4.8, createClick: 99 }, points: { createClick: { x: 1368, y: 585 }, promptCard: { x: 960, y: 480 } } },
  s2_generate: { clip: "01-home-create", action: "World generating (sped up)", inSec: 62, rate: 8, volume: 0 },
  // ---------------------------------------------------------------- Scene 3
  s3_invite: { clip: "02-invite-join", action: "Share, Copy link", inSec: 1.5, rate: 2.5, volume: 0, markers: { shareClick: 99, copyClick: 99 }, points: { shareClick: { x: 1500, y: 70 }, copyClick: { x: 1200, y: 367 } } },
  s3_join: { clip: "02-invite-join", action: "Friend arrives", inSec: 10, rate: 1, volume: 0, zoom: [ { at: 0, scale: 1.1, cx: 760, cy: 560 }, { at: 1.9, scale: 1.25, cx: 760, cy: 560 } ], markers: { samAppears: 0.5 } },
  s3_manu: { clip: "03a-castle-manu", action: "Castle with 2 options", inSec: 6, rate: 2, volume: 0, markers: { hillClick: 99, jobStart: 5.5, jobApplied: 99 }, points: { hillClick: { x: 960, y: 520 } } },
  s3_sam: { clip: "03b-forest-sam", action: "Forest prompt, forest builds", inSec: 4, rate: 1.4, volume: 0, markers: { jobStart: 4.3, jobApplied: 99 } },
  // Alternatives pick (Archil sandbox forks). Same wall clock in both clips, PICK_GAP_SEC later.
  s3_pick_manu: { clip: "03a-castle-manu", action: "Options tray, choose", inSec: 50, rate: 1, volume: 0,
    markers: { trayIn: 0.2, previewClick: 99, chooseClick: 99 }, points: { previewClick: { x: 1200, y: 572 }, chooseClick: { x: 1290, y: 572 }, tray: { x: 1420, y: 400 } },
    zoom: [ { at: 0, scale: 1, cx: 960, cy: 540 }, { at: 0.6, scale: 1.45, cx: 1380, cy: 420, ease: "push" }, { at: 4.4, scale: 1.45, cx: 1380, cy: 420 }, { at: 5.0, scale: 1, cx: 960, cy: 540 } ] },
  s3_pick_sam: { clip: "03b-forest-sam", action: "Forest built", inSec: 23.5, rate: 0.5, volume: 0 },
  // ---------------------------------------------------------------- Scene 4 (used by src/infra)
  s4_pull_manu: {
    clip: "03a-castle-manu",
    action: "Continues the Scene 3 split after the pick: the chosen castle option lands (the camera pulls back under the game)",
    continues: "s3_pick_manu",
    rate: 1,
    volume: 0,
    plannedSec: 5,
  },
  s4_pull_sam: { clip: "03b-forest-sam", action: "Forest built", inSec: 24.5, rate: 0.5, volume: 0, plannedSec: 5 },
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
  s5_save: { clip: "06-save-and-fork", action: "Named save Race Day", inSec: 5, rate: 2.0, volume: 0, zoom: [ { at: 0, scale: 1.4, cx: 930, cy: 480, ease: "push" }, { at: 2.6, scale: 1.4, cx: 930, cy: 480 } ], markers: { saveEntry: 99, forkClick: 99 }, points: { forkClick: { x: 1500, y: 760 }, saveEntry: { x: 1500, y: 520 } } },
  s5_original: { clip: "07b-original-sam", action: "Original world", inSec: 0, rate: 0.55, volume: 0 },
  s5_fork: { clip: "06-save-and-fork", action: "The fork, just opened", inSec: 62.5, rate: 1, volume: 0 },
  // ---------------------------------------------------------------- Scene 6
  s6_original: { clip: "07b-original-sam", action: "Original world: no tractor", continues: "s5_original", rate: 0.55, volume: 0 },
  s6_fork: { clip: "07a-tractor-fork-manu", action: "Tractor prompt, tractor appears (sped up)", inSec: 4, rate: 3.6, volume: 0, markers: { tractorAppears: 8.0 } },
  s6_getin: { clip: "08-tractor-drive", action: "Getting in", inSec: 36, rate: 1.5, volume: 0.5 },
  s6_drive: { clip: "08-tractor-drive", action: "Driving", inSec: 43, rate: 1, volume: 0.7, locked: true },
  // ---------------------------------------------------------------- Scene 7
  s7_tractor: {
    clip: "08-tractor-drive",
    action: "Still driving, still slow",
    continues: "s6_drive",
    rate: 1,
    volume: 0.9,
    locked: true,
  },
  s7_bring: { clip: "09a-bring-back-manu", action: "Bring to my world", inSec: 4.5, rate: 1.3, volume: 0, zoom: [ { at: 0, scale: 1.3, cx: 945, cy: 500, ease: "push" }, { at: 2.5, scale: 1.3, cx: 945, cy: 500 } ] },
  s7_manu: { clip: "09a-bring-back-manu", action: "Bring it here, tractor lands", inSec: 19.5, rate: 1, volume: 0, markers: { applyClick: 99 }, points: { applyClick: { x: 1230, y: 845 }, launch: { x: 960, y: 640 } } },
  s7_sam: { clip: "09b-bring-back-sam", action: "The brought tractor in the original world", inSec: 27, rate: 1, volume: 0, markers: { tractorAppears: 99 }, points: { tractorAppears: { x: 960, y: 640 } } },
  // ---------------------------------------------------------------- Scene 8
  s8_play: { clip: "10-race", action: "On the track", inSec: 6, rate: 1, volume: 0.5, markers: { playClick: 99 }, points: { playClick: { x: 960, y: 120 } } },
  s8_countdown: { clip: "10-race", action: "On the track", continues: "s8_play", rate: 1, volume: 0.6, markers: { beep1: 99, beep2: 99, beep3: 99 } },
  s8_race: { clip: "10-race", action: "On the track", continues: "s8_countdown", rate: 1, volume: 0.6 },
  s8_castle: { clip: "10-race", action: "Past the castle", inSec: 0.5, rate: 1, volume: 0.6, markers: { labelIn: 0.3, labelOut: 2.2 }, points: { castle: { x: 1620, y: 440 } } },
  s8_results: { clip: "10-race", action: "Past the castle", continues: "s8_castle", rate: 1, volume: 0.5 },
  s8_build: { clip: "10-race", action: "Past the castle", continues: "s8_results", rate: 1, volume: 0.4, markers: { buildClick: 99 }, points: { buildClick: { x: 960, y: 120 } } },
  // ---------------------------------------------------------------- Scene 9
  s9_publish: { clip: "11-publish-and-play", action: "Publish dialog with cover", inSec: 6, rate: 1.3, volume: 0, zoom: [ { at: 0, scale: 1.4, cx: 960, cy: 620, ease: "push" }, { at: 1.7, scale: 1.4, cx: 960, cy: 620 } ] },
  s9_gallery: { clip: "11-publish-and-play", action: "Worlds list with the published card", inSec: 19, rate: 1, volume: 0 },
  s9_stranger: { clip: "11-publish-and-play", action: "Back in the world", inSec: 24.5, rate: 1, volume: 0 },
  s9_closing: { clip: "12-closing-shot", action: "Closing shot", inSec: 1, rate: 1, volume: 0.3 },
};
