# Build Party demo video: recording guide

You record 14 clips in one sitting, in the order below. The order follows how the world evolves, so you never have to rebuild anything. Final video order is different; the project maps each clip to its scenes.

## Before you start

**Wait for the scenery fix.** As of writing, new worlds have a bug where plants vanish when the camera turns, and a stray shadow follows the player. Do not record until the lead confirms that fix is deployed.

**Two players, one PC.**
- **Manu** = a normal browser window, signed in as you. Set the display name to `Manu`.
- **Sam** = a private/incognito window, joined as a guest named `Sam`.
- Record one window at a time unless the clip says "record both". For "record both" clips, put the two windows on two monitors, or record the whole desktop with the windows side by side and tell me; I can crop each half.

**Capture settings (OBS or similar).**
- 1920×1080, 30 or 60 fps, MP4 (H.264), high bitrate (20 Mbps or more).
- Browser in full screen (F11), zoom 100%, no bookmarks bar, no other tabs visible.
- Hide notifications. Close anything that could pop up.
- Game music **off** in Settings for every clip (the video has its own music). Leave sound effects on, and capture game audio only where a clip says so.
- Do not talk while recording. Narration is added separately.
- Move the mouse smoothly and pause for one second before and after every click or typed prompt. Those pauses are where the video zooms in.
- Leave "Detailed 3D models (Tripo)" **off**.

**Where to save.** Put every file in `demo-video/public/recordings/` with the exact filename given. The video picks them up automatically.

**If something goes wrong mid-clip,** stop and redo that clip only. If a build fails or looks bad, ask your agent again before recording the next clip; the world carries over.

**Synchronised clips.** Three pairs (03, 07, 09) show both players at the same moment. Start both recordings, then clap once or press a key that shows on both screens, so I can line them up. If you record both windows in one desktop capture, no sync is needed.

## Clip list at a glance

| # | Filename | Who | Raw length | Used in scenes |
|---|---|---|---|---|
| 01 | `01-home-create.mp4` | Manu | 2–3 min | 2 |
| 02 | `02-invite-join.mp4` | Manu | 40 s | 3 |
| 03a | `03a-castle-manu.mp4` | Manu | 2–3 min | 3 |
| 03b | `03b-forest-sam.mp4` | Sam | 2–3 min | 3 |
| 04 | `04-both-built.mp4` | Manu | 20 s | 3 |
| 05 | `05-behind-the-world.mp4` | Manu | 45 s | 4 |
| 06 | `06-save-and-fork.mp4` | Manu | 60 s | 5 |
| 07a | `07a-tractor-fork-manu.mp4` | Manu (fork) | 2 min | 5, 6 |
| 07b | `07b-original-sam.mp4` | Sam (original) | 2 min | 5, 6 |
| 08 | `08-tractor-drive.mp4` | Manu (fork) | 60 s | 1, 6, 7 |
| 09a | `09a-bring-back-manu.mp4` | Manu (original) | 90 s | 7 |
| 09b | `09b-bring-back-sam.mp4` | Sam (original) | 90 s | 7 |
| 10 | `10-race.mp4` | Manu | 2–3 min | 1, 8 |
| 11 | `11-publish-and-play.mp4` | Manu, then a new private window | 90 s | 9 |
| 12 | `12-closing-shot.mp4` | Manu | 30 s | 9 |

---

## 01 — Home page and world creation

- **File:** `01-home-create.mp4`
- **Who:** Manu
- **Start frame:** the Home page, scrolled to the top, prompt box empty, headline visible.
- **Actions:**
  1. Wait 2 seconds on the Home page.
  2. Click the prompt box and type exactly: `A tropical island with a fishing village and a kart race.`
  3. Pause 1 second. Click **Create World**.
  4. Do not touch anything while the loading screen shows.
  5. When the world appears, stay still for 5 seconds, then slowly turn the camera to watch pieces arrive. Keep the progress list visible.
  6. Keep recording until every piece has finished.
- **End frame:** the finished island with the village and the race track visible.
- **Raw length:** 2–3 minutes. **Usable needed:** 6 s of typing and clicking, plus 10 s of the world generating (it will be sped up and labelled as such).
- **Game audio:** no.
- **Sync:** none.
- **Camera:** during generation, aim so the village and at least part of the track are in view.

## 02 — Invite and join

- **File:** `02-invite-join.mp4`
- **Who:** Manu's window. Have Sam's private window open but not yet in the world.
- **Start frame:** Manu standing in the island, Build mode, no panels open.
- **Actions:**
  1. Click **Share**. Pause. Click **Copy link**.
  2. Close the share panel.
  3. In Sam's window (off camera), paste the link and join as `Sam`, choosing Build.
  4. In Manu's window, face the spawn area so Sam's avatar appears on screen. Wait until Sam's name label is visible and Sam walks a few steps.
- **End frame:** both avatars on screen with their name labels.
- **Raw length:** 40 s. **Usable needed:** 6 s.
- **Game audio:** no.
- **Sync:** none.
- **Camera:** make sure Manu's and Sam's avatars are both clearly visible and different colours.

## 03a and 03b — Castle and forest at the same time (record both)

- **Files:** `03a-castle-manu.mp4` (Manu), `03b-forest-sam.mp4` (Sam)
- **Start frame, Manu:** standing below an open hill, the hill centred in view, nothing built on it.
- **Start frame, Sam:** standing in the fishing village facing the open ground behind it.
- **Actions:**
  1. Start both recordings. Do the sync clap or key press.
  2. **Manu:** point at the hill (click it so the marker shows), then type exactly: `Build a castle here and give me 2 options to pick from` Press **Build it**. A cost confirmation appears; pause 1 second, then confirm it.
  3. Right after Manu confirms, **Sam:** type exactly: `Plant a forest behind the village.` Press **Build it**.
  4. Both: do not move for 5 seconds, so the placeholder and the job card are visible. Then watch your own build arrive. Keep the job card on screen.
  5. **Manu:** a tray titled "2 options for your castle" appears with an "Archil" badge. Wait until it says "2 of 2 ready". Click tile **B**, click **Preview B** and hold 2 seconds, then click **Choose B**. The chosen castle then asks for **Apply**; pause 1 second and click it. (If you prefer option A, use A; tell me which.) The two options took about 6 minutes to build in testing; keep both recordings running and stay still while you wait, the edit cuts the wait.
  6. Both: keep recording for 10 seconds after Manu chooses, with both builds finished.
- **End frame:** Manu looking at the chosen castle; Sam looking at the finished forest.
- **If no options tray appears** (the agent just builds one castle), stop and tell me; do not record the rest of this clip.
- **Raw length:** 3–4 minutes each. **Usable needed:** about 48 s each, from the same span of time (the wait for the options is cut in the edit).
- **Game audio:** no.
- **Sync:** yes, with each other.
- **Camera:** frame your own build area so the object lands in the middle third of the screen.

## 04 — Both creations together

- **File:** `04-both-built.mp4`
- **Who:** Manu
- **Start frame:** Build mode, a raised viewpoint where the castle on the hill and the forest behind the village are both in view.
- **Actions:** slowly pan the camera across both, one smooth move. Sam's avatar should be visible somewhere, ideally walking.
- **End frame:** castle and forest both in frame.
- **Raw length:** 30 s. **Usable needed:** 8 s (it closes Scene 3 and is also where the infrastructure animation lands back in the game).
- **Game audio:** no. **Sync:** none.

## 05 — Behind the world

- **File:** `05-behind-the-world.mp4`
- **Who:** Manu
- **Start frame:** Build mode, castle in view, no panels open.
- **Actions:**
  1. Open the world menu and click **Behind the world**. Pause 2 seconds.
  2. Find the castle job in the list. Hover it for 2 seconds, then open it.
  3. Hover, in turn and for 2 seconds each: the storage line (it should say the world is on Archil), the sandbox the job ran in, and the list of files it produced.
  4. Scroll slowly once through the panel. Close it.
- **End frame:** panel closed, castle in view.
- **Raw length:** 45 s. **Usable needed:** 4 s (the scene is now mostly animation; this clip is a short cut-in that shows the real panel as evidence).
- **Game audio:** no. **Sync:** none.
- **Important:** nothing in this panel is faked in the video. If a section is empty or says "local", stop and tell me before recording further.

## 06 — Named save and Fork World

- **File:** `06-save-and-fork.mp4`
- **Who:** Manu, in the original world. Sam stays in the original world too, walking around in view if possible.
- **Start frame:** Build mode, castle and forest in view.
- **Actions:**
  1. Open **History**. Create a named save and type the name exactly: `Race Day` (the video's animation shows this name). Confirm. Pause 2 seconds on the new entry.
  2. Click **Fork World**. Confirm if asked.
  3. Wait for the fork to open. Stay still for 4 seconds once it has loaded.
- **End frame:** Manu standing in the fork (same island, and the world name shows it is a fork).
- **Raw length:** 60 s. **Usable needed:** 10 s.
- **Game audio:** no. **Sync:** none.
- **Afterwards:** Manu stays in the fork. Sam stays in the original.

## 07a and 07b — Tractor appears only in the fork (record both)

- **Files:** `07a-tractor-fork-manu.mp4` (Manu, in the fork), `07b-original-sam.mp4` (Sam, in the original)
- **Start frame:** both players stand at the **same spot** on the island, facing the **same direction**, with the castle in the background and open flat ground in front. Match the two views as closely as you can; they are shown side by side.
- **Actions:**
  1. Start both recordings. Sync clap or key press.
  2. **Manu:** type exactly: `Build a tractor in front of me.` Press **Build it**. Stay still.
  3. **Sam:** do nothing. Stand still, or turn the camera very slightly.
  4. Keep recording until the tractor has appeared and applied in Manu's fork, plus 5 seconds.
- **End frame:** Manu's view has a tractor in front; Sam's view has empty ground.
- **Raw length:** 2 minutes each. **Usable needed:** 10 s each, from the same span of time.
- **Game audio:** no.
- **Sync:** yes, with each other.

## 08 — Driving the tractor

- **File:** `08-tractor-drive.mp4`
- **Who:** Manu, in the fork
- **Start frame:** Build mode, standing next to the tractor.
- **Actions:**
  1. Click **Play**. Pause 1 second.
  2. Walk to the tractor until the "Drive the tractor" prompt shows. Pause 1 second. Press **E**.
  3. Drive forward in a straight line for at least 10 seconds, with the camera behind the tractor. Do not steer much; the slowness is the joke.
  4. Then drive it **slowly past the castle** so the castle fills the background, for at least 8 seconds, with the camera to the side of the tractor if you can manage it.
  5. Press **E** to get out. Click **Build**.
- **End frame:** standing next to the parked tractor in Build mode.
- **Raw length:** 60 s. **Usable needed:** 4 s getting in, 8 s driving straight, 4 s passing the castle.
- **Game audio:** yes.
- **Sync:** none.
- **Camera:** the castle pass is the opening joke of the video. Get the tractor and the castle in the same frame.

## 09a and 09b — Bringing the tractor back (record both)

- **Files:** `09a-bring-back-manu.mp4` (Manu), `09b-bring-back-sam.mp4` (Sam)
- **Before recording:** Manu returns to the **original** world. Both players stand at the same spot facing the same open ground, as in clip 07.
- **Actions:**
  1. Start both recordings. Sync clap or key press.
  2. **Manu:** open **Bring to my world…**. Choose the fork as the source. Select the tractor. Pause 2 seconds on the selection.
  3. **Manu:** point at the open ground in front. A ghost of the tractor shows there. Pause 1 second. Click **Apply**.
  4. **Sam:** stand still, looking at the same ground, and watch the tractor appear.
  5. Both: hold for 5 seconds after it appears. Manu, hover the tractor so its attribution label shows.
- **End frame:** the tractor is in the original world on both screens.
- **Raw length:** 90 s each. **Usable needed:** 10 s each, from the same span of time.
- **Game audio:** no.
- **Sync:** yes, with each other.

## 10 — The race

- **File:** `10-race.mp4`
- **Who:** Manu, in the original world. Sam joins the race too.
- **Start frame:** Build mode, near the race start.
- **Actions:**
  1. Click **Play**. Pause 1 second.
  2. Start the race round (**Start round**). Let the countdown play in full.
  3. Race at least one full lap, driving as fast and cleanly as you can. Make sure the route passes the castle on the hill, with the castle clearly in frame for at least 3 seconds.
  4. Finish. Hold on the results screen for 4 seconds.
  5. Return to Build. Hold for 3 seconds.
- **End frame:** Build mode, back in the world.
- **Raw length:** 2–3 minutes. **Usable needed:** 3 s countdown, 8 s of fast racing, 3 s passing the castle, 3 s results, 2 s back in Build.
- **Game audio:** yes (countdown and karts).
- **Sync:** none.
- **Camera:** the first seconds of this clip's fastest racing are also the opening shot of the whole video. Get at least 5 seconds of a kart at speed with the tropical island and water in view. Do a second lap if the first is messy.

## 11 — Publish and play as a stranger

- **File:** `11-publish-and-play.mp4`
- **Who:** Manu, then a **new** private window (not Sam's)
- **Start frame:** Build mode in the original world, the castle, village and tractor in view.
- **Actions:**
  1. Click **Share**, then **Publish**. Choose public. Pause 2 seconds on the cover image preview. Confirm.
  2. Copy the play link.
  3. Go to the Home page and scroll to the public gallery. Pause 2 seconds with your game's card in view.
  4. Switch the recording to the new private window. Paste the play link. Let the game load and walk a few steps.
- **End frame:** the stranger's avatar standing in the published game.
- **Raw length:** 90 s. **Usable needed:** 3 s publish, 2 s gallery, 3 s stranger playing.
- **Game audio:** no. **Sync:** none.
- **If the cover looks bad,** use "Set cover from this view" from a good angle before confirming.

## 12 — Closing shot

- **File:** `12-closing-shot.mp4`
- **Who:** Manu, original world, Play mode
- **Start frame:** the best-looking view of the island you can find, ideally at sunset or with the castle, village and water together.
- **Actions:** one slow, smooth camera move for 15 seconds, or drive a kart along the shore with the castle in the distance. No interface clicks.
- **End frame:** a calm, wide view. The logo is placed over the last 3 seconds, so keep the centre of the frame fairly uncluttered at the end.
- **Raw length:** 30 s. **Usable needed:** 5 s.
- **Game audio:** yes, quietly. **Sync:** none.

---

## After recording

1. Put all files in `demo-video/public/recordings/`.
2. From `demo-video/`, run `npm run check-assets`. It lists anything missing or too short.
3. Run `npm run dev` to preview. Trim points, zooms and speeds are adjusted in one config file, not by re-recording.

## Things only you can provide

- The 14 clips above.
- Optionally, your own voice for the narration (one file per scene; the README will list the filenames). If you would rather use a generated voice, tell me and I will ask before spending anything.
