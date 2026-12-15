// Voiceover script, one entry per audio file.
//
// Files go in public/voiceover/ named exactly `<id>.mp3` (or `<id>.wav`), e.g. vo-04b.mp3.
// When a file exists, its measured length is used and the scene stretches if needed
// (see resolveTimeline in ../timeline/resolve.ts). When it is missing, `estSec` is used
// and the line shows as a subtitle only.
//
// atSec = the earliest moment (seconds from the scene start) the line may begin.
// A line never starts before the previous line of the same scene has finished + 0.25 s.

import type { SceneId } from "./timeline";

export type VoLine = {
  id: string;
  scene: SceneId;
  atSec: number;
  /** Estimated spoken length when no file exists (about 2.6 words per second). */
  estSec: number;
  text: string;
  /** Words to set in italic in the subtitle (quoted prompts). */
  italic?: string[];
};

export const NARRATION: VoLine[] = [
  // Scene 1: opening hook
  { id: "vo-01a", scene: "s1", atSec: 0.2, estSec: 2.0, text: "We set out to build a racing game." },
  { id: "vo-01b", scene: "s1", atSec: 4.0, estSec: 1.9, text: "So why am I driving a tractor?" },
  // Scene 2: introduction and world generation
  { id: "vo-02a", scene: "s2", atSec: 0.3, estSec: 1.3, text: "This is Build Party." },
  { id: "vo-02b", scene: "s2", atSec: 2.3, estSec: 4.4, text: "You and your friends build a game from inside it. We start with one sentence." },
  { id: "vo-02c", scene: "s2", atSec: 9.0, estSec: 3.6, text: "Claude plans the island in pieces, so you can watch it take shape." },
  // Scene 3: multiplayer creation
  { id: "vo-03a", scene: "s3", atSec: 0.2, estSec: 3.4, text: "Sam joins with a link. We each get a personal AI agent." },
  { id: "vo-03b", scene: "s3", atSec: 4.8, estSec: 3.2, text: "I point at this hill and say, build a castle here.", italic: ["build", "a", "castle", "here."] },
  { id: "vo-03c", scene: "s3", atSec: 9.6, estSec: 3.6, text: "While my agent works, Sam asks for a forest behind the village." },
  { id: "vo-03e", scene: "s3", atSec: 19.9, estSec: 5.2, text: "I asked for two options. Each one builds in its own Archil sandbox fork, held aside until I pick one." },
  // vo-03d "Now we can see both." dropped: Scene 3 now ends mid-build and Scene 4 pulls back from the split.
  // Scene 4: Archil infrastructure (fact-checked against the codebase)
  { id: "vo-04a", scene: "s4", atSec: 0.6, estSec: 2.6, text: "But what's actually happening underneath this world?" },
  { id: "vo-04b", scene: "s4", atSec: 4.5, estSec: 7.6, text: "Every player gets a personal AI agent. Its build tools run in that player's own isolated Archil sandbox, so creations come together in parallel." },
  { id: "vo-04c", scene: "s4", atSec: 15.0, estSec: 7.4, text: "Each world lives on an Archil disk. Agent tools read it through a read-only mount, and the server validates every creation before saving it." },
  { id: "vo-04d", scene: "s4", atSec: 24.2, estSec: 5.6, text: "The sandboxes can disappear. The world doesn't. Every creation is ready for the next agent, the next session, or the next player." },
  // Scene 5: checkpoints and branching
  { id: "vo-05a", scene: "s5", atSec: 0.4, estSec: 4.0, text: "Naming a save takes an Archil checkpoint, capturing the world exactly as it is." },
  { id: "vo-05b", scene: "s5", atSec: 5.9, estSec: 5.0, text: "With Archil branches, I can experiment in my own version while my friend continues playing in the original." },
  // Scene 6: the tractor
  { id: "vo-06a", scene: "s6", atSec: 0.3, estSec: 5.6, text: "In my version, I ask for a tractor. There's no tractor in the catalogue. Claude makes one out of simple shapes." },
  { id: "vo-06b", scene: "s6", atSec: 9.0, estSec: 2.8, text: "Now for the important part. Is it fast?" },
  // Scene 7: bringing it back (split for comic timing)
  { id: "vo-07a", scene: "s7", atSec: 0.15, estSec: 0.5, text: "No." },
  { id: "vo-07b", scene: "s7", atSec: 1.1, estSec: 0.9, text: "Am I keeping it?" },
  { id: "vo-07c", scene: "s7", atSec: 2.35, estSec: 0.7, text: "Absolutely." },
  { id: "vo-07d", scene: "s7", atSec: 3.4, estSec: 3.0, text: "I can bring just the tractor back to our shared island." },
  { id: "vo-07e", scene: "s7", atSec: 10.2, estSec: 2.0, text: "Watch Sam's screen. There it is." },
  // Scene 8: playing the game
  { id: "vo-08a", scene: "s8", atSec: 0.3, estSec: 2.2, text: "For the actual race, we stick to karts." },
  { id: "vo-08b", scene: "s8", atSec: 7.6, estSec: 2.0, text: "That's the castle we built on the hill." },
  { id: "vo-08c", scene: "s8", atSec: 10.0, estSec: 3.2, text: "And when the round ends, we can jump straight back into Build." },
  // Scene 9: publishing and closing
  { id: "vo-09a", scene: "s9", atSec: 0.15, estSec: 3.8, text: "Once we publish, anyone with the link can play this version or remix it." },
  { id: "vo-09b", scene: "s9", atSec: 5.4, estSec: 1.2, text: "That's Build Party." },
];
