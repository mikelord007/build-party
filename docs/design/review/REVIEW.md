# Build Party design review

Reviewer: a Fable design agent, working from rendered screenshots of the running app (see the screenshots in this folder).

Reviewed 14 December 2026 against `docs/design/experience.md` and `apps/web/src/styles/tokens.css`.
The app ran from the built web bundle with `STORAGE_PROVIDER=local AI_PROVIDER=fixture ASSET_PROVIDER=procedural`, driven by Playwright (Chromium, hardware GPU, deviceScaleFactor 2).
All screenshots named below are in this folder unless a `docs/screens/` path is given.
File paths are relative to `apps/web/src` unless they start with `apps/` or `docs/`.

## 1. Verdict

The foundation is good: the Home hero, the logo, the glass HUD, the Build/Play switch, the paper join card and the honesty badges look like one product, fonts are self-hosted, and nothing overflows at 390 px or 1024 px on Home.
It is not ready to show to strangers yet. Three things would embarrass a demo: the agent's failure messages print coordinates and entity ids, new builds land on top of the player so the camera ends up inside them, and the cover of a published game is a grey rectangle on a green blob.
Behind those sit a layer of layout collisions (side panels over the prompt bar and mode switch, toasts over cards), developer copy in player-facing places, and small touch targets on phone.
Most fixes are copy strings and a few lines of CSS; the placement and cover problems need real work.

Counts: **3 P0, 24 P1, 25 P2.**

## 2. Issues

### P0: broken or embarrassing

**P0-01. Agent failure copy leaks coordinates and ids, and contradicts itself.**
Shots: `15-agent-job-thinking-1440.png`, `16-agent-job-in-progress-1440.png`, `59-hud-history-1024.png`.
Seen: "I couldn't finish that: position (36.0, 609.1) is outside the island", "the house would overlap Castle (castle-43138f8ff9)". The same sentence appears three times in one card (agent message, step line, card footer). The step line has no separator: "Building a castleDidn't build. position…". A failed card also lists "Fixed it: moved it a little to find a clear spot" twice.
Files: `agent/model.ts:283`, `agent/ui.tsx:125` and `:138`, `components/jobs.tsx:189`; the raw message comes from the server.
Fix:
- Map known causes to fixed strings and never print `error.message` raw. "outside the island" → "That spot is off the edge of the island. Mark a spot on the ground and try again." Overlap → "There isn't room there: it would overlap {entity name}. Pick another spot or move {entity name}." Anything else → "That didn't work this time. Nothing in your world changed." (already in `agent/api.ts:58`).
- Strip `(id)` suffixes and coordinate tuples from any server string before display.
- Show the reason once, in the card footer. The agent message becomes "I couldn't finish that." The step line shows only "Didn't build" in `--status-danger`, separated by `margin-left: var(--space-2)`.
- Hide the repair list when the job failed, and de-duplicate identical repair lines.

**P0-02. New builds land on top of the player and the camera ends up inside them.**
Shots: `18b-castle-in-world-1440.png`, `18-agent-job-finished-1440.png`, `20-agent-dragon-finished-1440.png`, `38b-history-row-actions-1440.png`.
Seen: after "build a castle" and "add a dragon" the view is filled by a wall or a wing; the avatar is hidden and the name label shows through the transcript. With no target, the fixture planner places at the player's position.
Files: placement is in `apps/server/src/orchestrator/fixture-planner.ts` (outside the web package, for the server owner); the camera move is `agent/controller.ts` (`focus`, line 287 area).
Fix:
- With no target chip, place the build in front of the avatar at a distance of half the build's footprint plus 6 m, never containing the avatar.
- When a job is applied, frame it: camera at 1.6 × the bounding radius, 25° above the horizon, 400 ms `--ease-out` (instant under reduced motion). If the avatar is inside the new bounds, move the avatar to the nearest free edge.

**P0-03. The cover of a published game is a grey rectangle on a green blob.**
Shots: `46-stranger-play-page-1440.png`, `45-home-worlds-gallery-1440-full.png`, `44b-publish-dialog-filled-1440.png`, `38b-history-row-actions-1440.png`.
Seen: the top-down map draws the castle as a flat light-grey box and the island as a pixelated blob. It is the largest element on the stranger play page and the Discover card. In History, unnamed versions show a hatched placeholder instead.
Files: `publish/PublishDialog.tsx` (cover, line 180), `gallery/ReleaseCard.tsx`, `gallery/PlayRoute.tsx`, `history/HistoryPanel.tsx`.
Fix: capture the cover from the 3D canvas (`toBlob` at 960×600 from a three-quarter camera framing the world bounds) at publish and at named save. Keep the map only as a fallback, and then draw each entity in its `material.baseColour` with a 1 px `#2B1A3F` outline and smooth the coastline. Change the note to "Cover: a picture of your world as it looks now."

### P1: clearly hurts quality

**P1-01. Focus ring missing on controls that set their own box-shadow. Fixed in CSS (see section 5).**
Shots: `02-home-focus-first-tab.png`, `08-hud-focus-ring-1440.png`.
Seen: Start Empty, Share, the selected "My agent" tab and the Controls "?" button showed no ring. The global rule in `styles/tokens.css:436` is zero-specificity, so any `box-shadow` overrides it.
Files: `styles/app.css` (`.btn--primary`, `.btn--outlined`, `.conv-tab--agent.is-on`, `.glass-btn`).

**P1-02. Double focus ring on both prompt cards. Fixed in CSS (see section 5).**
Shots: `02-home-focus-first-tab.png`, `15-agent-job-thinking-1440.png`, `17-ghost-preview-card-1440.png`.
Seen: a gold rounded ring on the card plus a square gold ring on the textarea inside it.
Files: `styles/app.css` (`.prompt-card:focus-within`, `.prompt:focus-within`, `.prompt__field`, `.prompt-card__field`).

**P1-03. A gold frame surrounds the whole screen on phone.**
Shot: `50-hud-build-390.png`.
Seen: the canvas takes focus on load and `canvas:focus-visible` draws a 3 px inset gold outline around the viewport.
File: `styles/tokens.css:441`.
Fix: show the canvas ring only after a key press. Have the app set `data-kbd="true"` on `<html>` on the first `keydown` and remove it on `pointerdown`, then scope the rule to `html[data-kbd="true"] canvas:focus-visible`.

**P1-04. Local and fixture labels disappear on phone.**
Shots: `50-hud-build-390.png`, `52-hud-menu-390.png`.
Seen: the `LOCAL` and `FIXTURE AI` badges are hidden below 600 px and nothing replaces them. The honesty rule says local and fixture modes are always labelled.
Files: `world/hud.tsx` (identity group), `styles/app.css` (`.provenance`).
Fix: at ≤ 599 px keep one combined badge after the world name, text "LOCAL", `.badge--local`; tapping it opens Behind the world. Also show both badges in the menu header at every width.

**P1-05. Side panels cover the prompt bar, and at 1024 px the mode switch.**
Shots: `59-hud-history-1024.png`, `38b-history-row-actions-1440.png`, `12b-settings-full-1440.png`, `22-behind-the-world-1440.png`.
Seen: at 1440 px the History, Settings and Behind the world sheets hide the "Build it" button. At 1024 px History also hides "Play", the Progress tab and half the transcript, and the interact prompt is cut off.
Files: `styles/app.css` (`.sheet`, `.hud-conv`, `.hud-top-centre`), `world/hud.tsx`.
Fix: when a sheet is open set `--sheet-open-width` on `.hud` (360 px or 440 px) and offset the centre column: `.hud-conv` and `.hud-top-centre` get `max-width: calc(100vw - var(--sheet-open-width) - 3 * var(--hud-inset) - 100px)` and centre in the remaining space. Below 1100 px collapse the conversation to the tab strip while a sheet is open.

**P1-06. The toast sits on top of the transcript, job cards and the Progress panel.**
Shots: `21-progress-tab-1440.png`, `28c-alternative-chosen-1440.png`, `32-play-countdown-1440.png`, `35-play-score-1440.png`.
Seen: fixed at `bottom: calc(var(--hud-inset) + 150px)`, it covers text whenever the conversation is expanded; in Play it covers the avatar during the countdown, and "+100 coins!" covers the "Open the chest" prompt.
File: `styles/app.css:603` (`.toast`).
Fix: anchor the toast above the conversation region (`bottom: calc(var(--hud-conv-height) + var(--hud-inset) + var(--space-3))`, with the HUD publishing `--hud-conv-height`). In Play, place it at `top: 120px`, below the round banner. Do not toast "Your agent finished" while the agent tab is open on that job.

**P1-07. One agent event is announced four times.**
Shots: `21-progress-tab-1440.png`, `20-agent-dragon-finished-1440.png`.
Seen: toast "Your agent finished: Placing a dragon.", feed row "Your agent / Done: placing a dragon", feed row "Maya (agent) / Placing a dragon", agent message "Done.", plus the job card.
Files: `agent/controller.ts:287`, `world/netPanels.tsx` (feed), `agent/ui.tsx`.
Fix: one feed row per job ("Maya's agent · Placed a dragon · Show me"). Drop the "Maya (agent)" duplicate for your own jobs, and drop the bare "Done." message when a job card follows it.

**P1-08. A billing meter sits permanently in the prompt bar.**
Shots: `07-hud-build-1440.png`, `50-hud-build-390.png`.
Seen: "0 of 60 requests today · $0.00 of $5.00" above the prompt at all times, including dollars in fixture mode where nothing is billed.
File: `agent/ui.tsx:277-287`, `agent/agent.css:156`.
Fix: hide the meter until usage reaches 80% of the quota; then show "{n} requests left today". Never show the dollar figure in the prompt bar; keep it in Behind the world. In fixture mode show nothing.

**P1-09. The prompt placeholder asks "What should we build first?" after six builds.**
Shots: `28c-alternative-chosen-1440.png`, `38b-history-row-actions-1440.png`.
File: `world/hud.tsx:791`.
Fix: use "What should we build first?" only while the world revision is 1 and this player has no jobs. Otherwise "Tell your agent what to build…".

**P1-10. The clarification card is in the wrong place and reads like a debug note.**
Shots: `24-clarification-card-1440.png`, `25-clarify-let-me-point-1440.png`.
Seen: docked top right, away from the conversation (the spec puts it directly above the prompt bar). Body: "Best guess: Blue tower (1 in the world). Picked on this screen from what's near your target, not by the agent." "Waiting for your answer" appears in the card, the feed and a world label at once, and the candidate tag overlaps the mode switch.
Files: `agent/ui.tsx:635`, `agent/agent.css`.
Fix: render the card inside `.hud-conv`, above the prompt, full conversation width, `--radius-lg`, `--surface-raised`. Body copy: "Do you mean the **Blue tower**?" with "Yes, that one", "The other one" (only when there are exactly two), "Let me point". Remove the "Picked on this screen…" sentence. Keep one status line, in the feed. Clamp world tags to stay 8 px clear of HUD groups.

**P1-11. Progress tab rows are broken.**
Shot: `21-progress-tab-1440.png`.
Seen: the swatch sits on its own line, "Your agent" floats mid-row, the label and status are on a third line.
File: `agent/agent.css:191` (`.agent-progress__row`).
Fix: `display: grid; grid-template-columns: 20px auto minmax(0, 1fr) auto; align-items: center; column-gap: var(--space-2);` in the order swatch, who, what, status. Row min-height 32 px.

**P1-12. The menu header wraps the wordmark onto two lines.**
Shot: `09-hud-menu-1440.png`.
Seen: "Build / Party" stacked beside two stacked badges.
File: `world/hud.tsx:470` (`.menu__head`), `styles/app.css`.
Fix: `.menu__head { display: flex; align-items: center; gap: var(--space-2); white-space: nowrap; }`, menu `min-width: 280px`, badges in one row with `gap: var(--space-1)`.

**P1-13. The people popover ignores Escape and stays open under dialogs.**
Shots: `10-people-popover-1440.png`, `11-share-dialog-1440.png`.
File: `world/netPanels.tsx` (people popover), `styles/app.css:625` (`.popover`).
Fix: close on Escape, on outside press and when any dialog or sheet opens; return focus to `people-count`. Restyle the first line "Everyone in this world right now." as a plain `--text-sm` `--text-secondary` caption with no sunken box.

**P1-14. The alternatives tray shows three identical pictures.**
Shots: `28-alternatives-tray-1440.png`, `28b-alternatives-tray-selected-1440.png`.
Seen: each thumbnail is a tiny house on the same whole-island view; names are "House #1/#2/#3"; "412 triangles"; header says "LOCAL Local parallel runners"; the job card already says "Added" before a choice is made; the agent says "Here's a preview (it uses expensive generation). Apply, adjust or cancel?".
Files: `branching/BranchingLayer.tsx`, `branching/model.ts:42`, `branching/branching.css`, `agent/model.ts`.
Fix: frame each thumbnail on the candidate (1.6 × bounding radius). Name them by their difference ("Tall, red roof"); if none is known, show only A, B, C. Remove the triangle count. Header becomes "3 options for your house" with the `LOCAL` badge alone. Job status reads "Pick one" (`--status-warning`) until a choice is made. Agent line: "I made 3 options. Pick one, or discard them all."

**P1-15. The round objective reads as a cut-off sentence.**
Shots: `31-play-lobby-1440.png`, `32-play-countdown-1440.png`, `33-play-round-running-1440.png`.
Seen: "Open 3 chests. First to 3 wins. Everyone has their own" with no noun and no full stop, in the lobby, the banner and the countdown.
File: `play/rules.ts:90-91`.
Fix: strings "Everyone has their own {unit}." and "First to grab one keeps it."; `objectiveLine` ends with a full stop. Hide the banner timer during the countdown (it shows 0:03 beside the big 3).

**P1-16. "End round" fails contrast over the world.**
Shots: `33-play-round-running-1440.png`, `35-play-score-1440.png`.
Seen: a quiet button (10% cream fill) floating bottom right over grass. Computed 2.33:1 over grass and 1.60:1 over the sunset sky.
Files: `play/PlayLayer.tsx:331`, `play/play.css`.
Fix: put it on glass: `background: var(--surface-glass-strong); backdrop-filter: var(--glass-blur); border: 1px solid var(--border-subtle); box-shadow: var(--shadow-2);` height 44 px. Applies to any quiet button placed straight on the canvas.

**P1-17. Share, mute and settings stay in the top bar during Play.**
Shots: `32-play-countdown-1440.png`, `33-play-round-running-1440.png`.
Seen: the spec moves them into the menu in Play; here the scoreboard is pushed under them and the "Share" primary competes with the round.
File: `world/hud.tsx` (party group).
Fix: in Play show only the people count in the party group, and dock the mini scoreboard in that corner.

**P1-18. A fork shows the parent's name in the header.**
Shots: `42-history-forked-from-1440.png`, `43-lineage-tree-1440.png`.
Seen: inside "Maya's experiment" the header reads "Empty island", while Home and the family tree use the right name.
File: `world/hud.tsx` (world name), `world/hudStore.ts`.
Fix: take the header name from the world record returned by the server for this world id, not from the copied world document.

**P1-19. "Version" and "Revision" are both used for the same number.**
Shots: `45-home-worlds-gallery-1440-full.png` ("Yours · Revision 5"), `43b-lineage-node-popover-1440.png` ("From revision 5"), `42-history-forked-from-1440.png` (row "Forked from "Empty island" at revision 5" under the line "…at version 5"), `38b-history-row-actions-1440.png` ("Version 5", "v5").
Files: `gallery/MyWorlds.tsx:105`, `gallery/LineageTree.tsx:306`, `world/hudStore.ts:149`, `components/panels.tsx:299`, server label for the fork row.
Fix: player-facing word is "version" everywhere: "Yours · Version 5", "From version 5", "Saved just now. Version 5." Keep "revision" only inside Behind the world.

**P1-20. The conflict card shows a property path and hex codes.**
Shot: fallback `docs/screens/conflict-card.png` (not reached live).
Seen: "Tower three · material.baseColour", "#86C25A", "#3E7FB8", and a "SHARED WORLD" badge in front of the reassurance line.
Files: `world/netPanels.tsx:295`, `components/jobs.tsx:285`.
Fix: "Tower three · colour"; label the swatches "Green" and "Blue" using the nearest palette name and drop the hex. Remove the badge; keep "Nothing is lost: both versions are in History." Both actions are the same weight: "Keep Asha's" and "Keep mine" as secondary buttons, with the player's own colour on each swatch border.

**P1-21. Touch targets are below 44 px on phone.**
Shots: `50-hud-build-390.png`, `53-history-390.png`, `46b-stranger-play-page-390.png`, `03-home-signed-out-390.png`.
Measured at 390 px: Build 58×32 and Play 54×32; My agent, Team chat, Progress 34 high; Share 42×32; saved status 24×40; tool buttons 40×44; History segments 36 high; "Save as…" 78×32; Home footer links about 20 high; "Open the local sandbox" 137×15; logo link 128×32.
Files: `styles/app.css` (`.conv-tab` height 34 px, `.btn--sm`, `.seg`, `.iconbtn`, the `@media (pointer: coarse)` block at line 3007).
Fix: inside `@media (pointer: coarse)` set `.conv-tab`, `.seg__item`, `.btn--sm`, `.hud-mode button` to `min-height: var(--target-min)`, `.iconbtn` and tool buttons to 44×44, the saved status to `min-width: 44px`, and footer links to `padding-block: 12px`.

**P1-22. Home shows a developer link to every visitor.**
Shots: `01b-home-signed-out-1440-full.png`, `03b-home-signed-out-390-full.png`.
Seen: "Open the local sandbox LOCAL single player, no server, for development."
File: `routes/Home.tsx:191-193`.
Fix: render `.home__dev` only when `import.meta.env.DEV` is true or the URL has `?dev=1`.

**P1-23. Signed out, Home shows a dead "G" circle instead of a way in.**
Shots: `01-home-signed-out-1440.png`, `02b-home-focus-fifth-tab.png`.
Seen: the account circle is not focusable and has no label.
File: `routes/Home.tsx` (header).
Fix: signed out, show a quiet button "Sign in" (`.btn--quiet .btn--sm`). With a guest profile, make the circle a button labelled "Your look, {name}" that opens the avatar editor.

**P1-24. The "It's live" state is cramped and repeats itself.**
Shot: `44d-publish-live-1440.png`.
Seen: the play link field is about 20 px tall with clipped text; "Copy link" and "Unpublish" appear twice; the meta line ends "· 44 files".
File: `publish/PublishDialog.tsx:119` and the result block.
Fix: link field height `var(--control-md)`, `--font-mono`, `--text-sm`, `padding: 0 var(--space-3)`. Remove the "Published from this world" block while the fresh result is shown. Meta line: "Public · Version 5 · Remix allowed". Move "Unpublish" to a quiet button on the right.

### P2: polish

- **P2-01. Badges touch.** `LOCAL` and `FIXTURE AI` have no gap (`07-hud-build-1440.png`). `styles/app.css` `.provenance`: `display: inline-flex; gap: var(--space-1);`.
- **P2-02. The FIXTURE badge has a double border** on job cards, a pill inside a pill (`18-agent-job-finished-1440.png`). `agent/ui.tsx:106` area: render one `.badge.badge--fixture`, remove the wrapper border in `agent/agent.css`.
- **P2-03. "planned in 0.0 s"** (`18-agent-job-finished-1440.png`). `agent/ui.tsx:106`: hide in fixture mode and below 0.5 s.
- **P2-04. "LOCAL Unknown" badge on a queued job** (seen while a job was queued). `agent/model.ts:288`: show no badge until the provider is reported.
- **P2-05. Panel headers differ.** Settings has a "Close" text button and an X (`12b-settings-full-1440.png`); Behind the world has a "Close" button on its own row (`22-behind-the-world-1440.png`); History has one X (`38b-history-row-actions-1440.png`). `agent/behind.tsx:138`, `components/panels.tsx`: one 40×40 X icon button, top right, `aria-label="Close"`, in all three.
- **P2-06. Sound sliders are 76 px apart** (`12b-settings-full-1440.png`). `audio/SoundSettings.tsx`: label and value on one line, slider 8 px below, rows `gap: var(--space-4)`.
- **P2-07. Behind the world is noisy** (`22-behind-the-world-1440.png`, `22b-behind-the-world-mid-1440.png`). Group "Made by agents" by job with a count ("Dragon · 14 pieces"), show times as "3:43 am", print "FIXTURE · revision 2" once, and reword "Local disk on this server (not Archil)" to "Local disk on this server".
- **P2-08. Tool icons are unclear** (`07-hud-build-1440.png`). Snapping reads as a link or tag; Terrain brush is a bare chevron. `ui/icons.tsx`: a magnet for Snapping, a small hill for Terrain brush, 24 px, 2 px stroke.
- **P2-09. Home footer symbol is invisible** (`01b-home-signed-out-1440-full.png`, `60-logo-16-32.png`). `routes/Home.tsx:201` loads `symbol-mono.svg` (ink) on dusk. Use `symbol.svg`, or inline the SVG with `fill="currentColor"`.
- **P2-10. Example-row icons do not match their text** (`01b-home-signed-out-1440-full.png`): a spark for the snow race, an up arrow for the pirate cove. `routes/Home.tsx`: one icon for all rows, or snowflake, flag, anchor.
- **P2-11. World tiles are letter placeholders and default names repeat** (`45-home-worlds-gallery-1440-full.png`: two "Empty island"). `gallery/MyWorlds.tsx`: use the cover from P0-03; name new empty worlds "{name}'s island".
- **P2-12. Avatar preview has a hard black disc shadow** (`05-join-card-1440.png`, `48-stranger-after-play-1440.png`). `routes/JoinCard.tsx`, `styles/app.css:1070`: shadow `rgb(43 26 63 / 0.18)`, blurred; face plate `#FFF0DC`.
- **P2-13. The paper focus colour never applies** (`48-stranger-after-play-1440.png`). `--focus-ring` is resolved at `:root`, so the paper override of `--focus-ring-color` (#5B40AE) has no effect; gold on paper is 1.19:1 and only the 2 px dark inner ring carries it. `styles/tokens.css:427`: re-declare `--focus-ring` inside the paper scope.
- **P2-14. Ghost preview offers Apply, Adjust and Cancel twice** (`17-ghost-preview-card-1440.png`), with two primary buttons on screen. Keep the actions on the preview card; the job card shows only "Ready to review".
- **P2-15. "E Ride the dragon" shows in Build mode** and fires nothing useful (`23-selection-quick-actions-1440.png`, `41b-fork-world-created-1440.png`). `play/PlayLayer.tsx`: in Build show "Play to ride the dragon" without the key cap, or hide it.
- **P2-16. Name labels show through the transcript** (`18-agent-job-finished-1440.png`, `28c-alternative-chosen-1440.png`). Hide world labels that fall under `.hud-conv`, or give the transcript `--surface-glass-strong`.
- **P2-17. Results table is loose** (`36-play-results-1440.png`). `components/playHud.tsx`: visible header row (Place, Player, Score) in `--text-xs` caps, score right-aligned in `--font-mono`, dismiss "+100 coins!" when results open.
- **P2-18. Mini scoreboard has a square outline inside a pill** (`33-play-round-running-1440.png`). `play/play.css`: own-row highlight `border-radius: var(--radius-pill)`.
- **P2-19. The round panel uses a lighter, redder glass** than other HUD groups (`31-play-lobby-1440.png`). `play/play.css:328`: `background: var(--surface-glass)`.
- **P2-20. High-cost dialog** (`26-high-cost-dialog-1440.png`): "Generations 3 / Alternatives 3" says one thing twice and "the server's estimate" is technical. Show "3 options" once and "Estimated cost". Keep the fixture note.
- **P2-21. History details** (`38b-history-row-actions-1440.png`): "Version 5" is set in mono next to proportional text (use Figtree; keep mono for `v5` on the thumbnail), "Versions are kept by Local disk on this server." → "Versions are saved on this server's disk.", "Starter island (generated)" → "Starter island". `history/HistoryPanel.tsx:445`.
- **P2-22. Fork progress line** (`41b-fork-world-created-1440.png`): "Storage: this server's local disk (a new branch of the files)" → "Saved on this server's disk." `branching/BranchingLayer.tsx:235`.
- **P2-23. Play page credit** (`46-stranger-play-page-1440.png`): "Remixed from Private world" → "Remixed from a private world". `gallery/PlayRoute.tsx:189`. The join card after a public Play says "Maya invited you to" (`48-stranger-after-play-1440.png`); from a play link use "You're about to play".
- **P2-24. Low-contrast pairs.** Disabled "Create World" and "Build it": `--action-disabled-text` on `--action-disabled` is 3.91:1 (exempt, but it is the main call to action at rest; raise the text to `#B4A8C6`, about 5:1). `--text-muted` on glass over a bright sky is 4.20:1; use `--text-secondary` for hints on `.glass`.
- **P2-25. Small things.** The 16 px PNG favicon is soft next to the SVG (`60-logo-16-32.png`); re-export `apps/web/public/brand/favicon-16.png` on the pixel grid. The loading screen frame I caught was plain dusk with no logo or progress (`06-loading-screen-1440.png`); confirm the logo is in the first paint. Publish checks list only "Has a title" and "Every change is saved on the server" (`44b-publish-dialog-filled-1440.png`); reword the second to "Everything is saved".

## 3. Good: do not change

- Home hero: headline, prompt card and example rows have a clear order, and the sunset backdrop carries the brand (`01-home-signed-out-1440.png`).
- The logo lockup at 44 px and 32 px in the Home header, join card and play page, and the symbol at 32 px in the HUD. At 16 px the three coloured blocks still read (`60-logo-16-32.png`).
- `LOCAL` and `FIXTURE AI` badges on desktop, "Scripted fixtures (no AI model)" in Behind the world, and the fixture note in the high-cost dialog. Local mode is never described as Archil or as a live AI anywhere I looked.
- Glass HUD groups, the Build/Play switch (teal and gold with ink text, 6.38:1 and 9.88:1), and the name label pill with the player's shape.
- Player swatch plus shape glyph on every attributed row; job status as icon plus word, never colour alone.
- The paper join card and the paper results card with "You win".
- Controls overlay, Share dialog, Save a named version, Restore confirm ("Nothing is deleted…"), Fork World dialog, visit and compare banners. Their copy is plain and kind.
- Self-hosted fonts: every request on Home and in the HUD went to the app's own origin (167 of 167); Figtree, Fredoka and JetBrains Mono load from `/assets`.
- Reduced motion: with the OS setting on, `--motion-scale` is 0, no animations run and the Settings switch shows on.
- Text contrast on solid surfaces: primary 15.4:1, secondary 9.8:1, muted 6.4:1, primary button 5.6:1, status colours 6.3:1 or better, paper text 5.4:1 or better.
- No horizontal overflow and nothing off screen at 390 px or 1024 px on Home, the play page or the HUD.

## 4. Not reached or not verified

- **Conflict card**: not reached live. Reviewed from `docs/screens/conflict-card.png`.
- **Play mode on phone**: my script could not tap the mode switch at 390 px. Reviewed from `docs/screens/phone-play.png`; phone results screen not seen. In that fallback two name labels overlap.
- **Prompt bar open on phone** and the on-screen keyboard: not captured.
- **Multiplayer states** (two or more people, team chat, remote cursors, someone else's job): only single-player was driven.
- **Real AI and Archil modes**: fixture and local only, by design.
- **Alternatives while building** and **job cancel**: passed too quickly in fixture mode.
- **Screen reader output**: tab order and names were checked; no screen reader was run. Tab order in the HUD differs from spec 11.3 (the canvas comes last, tabs and tools are separate stops, no skip links); I did not rank it because I could not test it with assistive technology.
- **Discover page** (`49-discover-1440.png`), **remix dialog** (`47-remix-dialog-1440.png`), `16-agent-job-in-progress-1/3`, `19`, `22c`, `30`, `34`, `37b`, `38`, `44`, `02b`, `03b-…-1024-full`, `04`, `52`, `58`, `46b`: captured but not opened one by one; their states are covered by neighbouring shots that were.
- **Two things in my own captures are not app bugs**: the named version "After building a castleAfter the castle" (my script typed after the suggested name without clearing it) and the history label "Build 1 towers" (a label my script supplied).
- Tiles on Home have no menu I could find to test rename or delete.

## 5. CSS changes made

One block appended to the end of `apps/web/src/styles/app.css` (fixes P1-01 and P1-02). I checked it by injecting the same rules into the running app: Share, the selected tab and the prompt bar each show a single ring. It has not been checked in a rebuilt bundle.

```css
.btn:focus-visible,
.conv-tab:focus-visible,
.glass-btn:focus-visible {
  box-shadow: var(--focus-ring);
}
.btn--primary:focus-visible {
  box-shadow: var(--shadow-button-ledge), var(--focus-ring);
}
.prompt__field:focus-visible,
.prompt-card__field:focus-visible {
  box-shadow: none;
}
```

No other source file was changed.
