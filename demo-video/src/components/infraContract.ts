// Contract between the scenes (owned by the main video) and src/infra (the animated
// Archil sequences). The infra components are rendered inside a <Sequence> that starts at
// their first frame, so useCurrentFrame() inside them is 0-based.
//
// Available to infra code:
//   - <Footage shot="s4_pull_manu" width={..} height={..} radius={..} /> from ./Footage
//     (recording or placeholder, sized/positioned by its parent). Infra-only shots:
//     s4_pull_manu (03a) and s4_pull_sam (03b): the split-screen the scene opens on;
//     s4_btw (05-behind-the-world): optional real-panel intercut;
//     s4_return (04-both-built): the gameplay the disk zoom lands in.
//     s5_original / s5_fork (07b / 07a): the split the branch animation lands in (Scene 5
//     plays them itself in its "split" segment, starting on the infra's last frame).
//     Wrap Footage in <Sequence from=.. durationInFrames=..> so its frame 0 is the shot start.
//   - Geometry: ../config/layout (SPLIT_LEFT, SPLIT_RIGHT, focusBoxes, PANE_RADIUS).
//   - Labels: LABELS in ../config/timeline (original / fork / checkpointName).
//   - Tokens: ../theme, springs: ../motion.
// Subtitles and voiceover audio are drawn by the scene, not by infra code; keep the
// caption band (y 880-1008) clear of labels.

export type InfraVoCue = {
  id: string;
  text: string;
  /** Frame (relative to the infra component's own start) where the line begins. */
  from: number;
  durationInFrames: number;
  /** False when no audio file exists yet and timing is an estimate. */
  present: boolean;
};

export type InfraProps = {
  durationInFrames: number;
  /** Voiceover cues falling inside this component's time span, for syncing beats. */
  vo?: InfraVoCue[];
};
