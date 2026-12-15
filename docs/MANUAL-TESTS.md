# Manual test list

Things that were fixed or built without a confirming browser run. Each line is: what to do → what
should happen. Use the live demo (https://build-party.vercel.app) or `npx pnpm@10.34.10 dev`.

## A. The shared demo (do these first)

1. Open https://build-party.vercel.app → you land in the game (ngrok may show a one-time notice page first).
2. On Home, type a prompt such as the pirate cove idea and press Create World → progress steps appear; the world matches the prompt (ships, palms) rather than the default castle. With Claude configured the pieces are planned by the model; a "Template" label appears only if planning fell back.
3. Copy the invite link into a second browser (or a private window) → both avatars see each other, move, and see each other's names.
4. Ask your agent to build something ("build a watchtower here") → steps, then the build lands in front of you, never on top of you; "Show me" flies the camera to frame it.
5. Open "Dragon Keep" from the gallery → walk in through the castle gate, lower and raise the drawbridge, ride the dragon (mount, climb, land, dismount), start the treasure hunt and open a chest.
6. Stop the demo (close the `start-demo.cmd` window, or stop the process) → within about 10 seconds people in a world see the "taking a nap" banner, and https://build-party.vercel.app shows the nap card with the countdown ticking each second. Start it again → both recover on their own.

## B. Agents and co-creation

7. Clarifying question with numbered tags:
   1. In Build mode, ask your agent "build a small stone tower", wait until it is added, then ask "build another small stone tower over there" (or mark a spot a few metres away first) so there are two towers side by side.
   2. Click empty ground so that nothing is selected (no object chip above the prompt).
   3. Ask "paint the tower blue". The agent can't tell which tower you mean, so its card asks which one.
   4. Expected: a tag "1" appears over one tower and a tag "2" over the other.
   5. Click one of the tags → that answers the question; only that tower turns blue, the job card shows it as added and the question card closes.
8. Four people each give their agent a different job at once → all four finish; nobody sees anyone else's prompt text; each card shows its own steps.
9. Put someone else's object on the castle approach, then let a forest job finish → its card says "The castle entrance is blocked by …, but not by what I just added", with no ids or coordinates.
10. Make a job fail (ask for something off the island edge) → one short plain sentence, shown once; no coordinates, no "Fixed it" line.
11. Preview a job → walk through the ghost shapes, Apply. Preview another, Cancel → nothing changes.
12. Open Behind the world after a castle job → it lists the job, its sandbox, artifacts, saves and branch ancestry, and names the real storage mode.
13. Use "Shape the ground" → the popover stays on screen; raising ground is seen by the other player.
14. Two people recolour the same object at the same moment → a conflict card with colour names; picking one resolves it for both.
15. Make an edit, refresh the page, press Undo → your edit is undone (the button shows "Undo: …").
16. Ask for "a house here, show me 3 alternatives" → cost dialog with an estimate; confirm → tray with distinct thumbnails; preview B (banner says so; others unaffected); Choose → it is applied, the rest go away.
17. On a forked world with an empty prompt → chips "Make this world sci-fi" / "Underwater version"; using one restyles buildings, trees, sky and water in place; one Undo restores the look.

## C. Play

18. Start a round while standing near another player → the countdown digit does not cover their name.
19. Race-track world in two browsers → no orange slab over the track; avatars are visible on the deck; the next-gate marker sits below the objective bar.
20. Dragon in two browsers → no pink boxes around it; the observer sees it bank and land.
21. On a slow connection (throttle to Slow 3G in dev tools) fly a dragon and land → it lands.
22. Build a race track, delete it, build an obstacle course and run it → crossing the finish counts.
23. Join a round late → you see the active round's rules and objective, not the queued ones.
24. As a spectator, try to open a chest → nothing is scored.
25. Sound: collect a chest and toggle mute in the Build Party menu → sound plays, then doesn't.

## D. Phone and touch (390 px wide, or a real phone)

26. LOCAL / FIXTURE AI badges (in local mode) are visible and do not squeeze the world name.
27. Fly (avatar flight or dragon) → Fly up / Fly down buttons replace Jump; holding them climbs or descends; landing brings Jump back.
28. Fork, publish, alternatives, gallery and lineage views fit the screen; all buttons are easy to tap.

## E. Saves, forks, publishing

29. History → Save as… → edit → Visit the save (read-only banner) → Back to now → Restore as owner → a new version appears. As a builder, Restore is disabled with an explanation.
30. Fork World → edit in the fork → the parent is unchanged; History shows "Forked from …".
31. Bring to my world from another world, and from a published game that allows remix → ghost at the pointed spot, Apply, attribution chip stays after refresh.
32. Publish (link visibility) → the release has a rendered cover picture; open the play link signed out in a private window → play-only; Remix opens a new world.
33. Paste a play link into a chat app → the preview shows the game's title and cover.
34. A world with no picture on Home or in the gallery → generated cover (gradient, initial, island glyph).

## F. World management and account

35. Home → ⋯ on a world you own → Rename → tile updates. Delete → button stays disabled until you type the exact name → tile disappears.
36. In a world as owner → Settings → This world → Rename (header changes), Transfer ownership to a member (you become a builder), Delete (back to Home). As a builder there is no "This world" block.
37. Home → account → Create recovery link (copied) → Sign out → open the recovery link → same guest, same worlds.
38. Reconnect: turn Wi-Fi off for 5 seconds and on again in a world → same seat, same position, missed edits appear.

## G. Inspector, layout, accessibility

39. Select one object → change Scale → it resizes, Ctrl+Z undoes; Behaviours are listed by name; History lists edits since you opened the world.
40. Select several objects → shared colour, Move together and Delete all work.
41. Short window (about 800 px tall), select something → selection actions sit left of the tools; Settings is not covered.
42. Home footer → How it works, Safety, Privacy each scroll to a real section.
43. Keyboard: Tab from the top of a world → "Skip to game" / "Skip to prompt", then identity → mode → party → feed → world → tools → prompt bar. Every focused control has a visible ring.
44. Home: four different ideas on each visit, all four cards the same height (one line on desktop, two on a phone); Shuffle picks another four; tapping one puts it in the prompt box.

## Not testable without more keys

- Meshy text-to-3D and image-to-3D, and the reference-picture control (needs `MESHY_API_KEY`).
- OpenAI agents (needs `OPENAI_API_KEY`).

## H. Home headline, ideas, music (added last; nothing here was run in a browser)

45. Watch the Home headline → the second line types "play?" on a soft highlight (question mark inside it), holds, deletes, pauses briefly with nothing there, then types build?, explore?, imagine?, race?; the tail of the "y" above never touches the highlight; the prompt card below never moves (check phone and desktop widths). Switch tabs and back → typing resumes.
46. Enter a world and stand still → no hiss or clicking, only faint wind; soft lapping near water; sparse crickets at night, occasional birds by day.
47. After your first click, music fades in over about 2 seconds and sits behind footsteps and effects.
48. Settings → "Now playing" shows a track name; "Next track" crossfades; the Music slider, "Mute music", "Mute ambience" and the global Mute each work and survive a reload.
49. Leave and re-enter a world several times → a different track each time, never the same twice in a row.
50. Start a round → drums fade in; the music dips under the "go" sound and the win fanfare.
51. Leave it playing 4 minutes or more → it moves to a new track with no harsh notes, distortion or volume jumps.
52. Use "Next track" to hear all 20 and note any that sound off, too loud or too quiet.

## I. Self-conflicts, conflict card, world planning (Dec 2026 fixes; only unit-tested)

53. Alone, drag the castle around quickly for 10 s (release and grab again before it settles; also hold an arrow key to nudge) → no "changed this first" dialog ever; the castle ends where you last let go; Undo steps back one move at a time.
54. Same world open in two tabs as the same person, move the same object in both → no conflict card (last move wins).
55. Two different people move the same object at once → card titled "<their name> changed this first", values in words ("4.5 m east of Maya's · at 42 m west, 12.5 m north…"), no braces or long numbers; at 320 px and 375 px width the card has no sideways scrollbar and the two versions stack.
56. Two people recolour the same object → card shows colour names with swatches; Keep mine / Keep <name>'s both work.
57. Open the history compare, alternatives, publish dialog and a clarification card at 320 px width → nothing cut off, no sideways scroll.
58. On Home, create "Pirate cove at night with a rope bridge, palm trees and a go-kart race." → planned by Claude (no Template label): night sky, ships, bridge, palms, a kart track with a race.
59. With the AI unavailable (or AI_PROVIDER=fixture), create "Fairground with a carousel", "Robot town with a rocket base", "Coral reef under the sea", "A farm harvest race" → each world matches its prompt (carousel/ferris wheel; spaceship + robots; submarine + coral; farm + race), not a castle; if the model failed, the job card says "The AI planner had a problem, so this world was built from a template." with no error text.

## J. Playtest fixes (Dec 2026, web client; typechecked and unit-tested only, not run in a browser)

60. Build/Play switch: in a world, click "Play" then "Build" with the mouse several times, also right after clicking the world → the switch always responds; no "Skip to game" / "Skip to prompt" text ever appears for mouse use. Then reload, press Tab once → "Skip to game" appears below the top bar; Tab again → "Skip to prompt"; press Enter → the prompt opens and the skip link disappears. On Home, Tab once shows "Skip to prompt"; clicking anywhere hides it.
61. Server down: in a shared world, stop the server (or the ngrok tunnel) → within ~10 s the banner says "Build Party is taking a nap…", never "You no longer have access to this world"; it keeps retrying; start the server again → the world reconnects by itself and the banner goes away.
62. Real access loss still shows: as the owner remove a guest from the world → the guest sees "You were removed from this world."
63. Mouse direction: in Build, hold the right mouse button and drag right → the view turns right (the world slides left); drag up → you look up. Settings → "Invert vertical look" on → dragging up now looks down; "Look sensitivity" changes the speed; both survive a reload.
64. Play mouse-look: switch to Play, click the world → the pointer disappears and a hint "Move the mouse to look around · Esc to release the mouse" shows once (not again after a reload). Moving the mouse turns the camera without holding a button; looking up/down stops at sensible limits; scroll zooms. Press W → you walk away from the camera; A/D/S → you walk left/right/towards the camera and the avatar turns to face where it walks; release keys → the avatar keeps facing that way. Esc → pointer comes back and the HUD buttons work. While captured, press Enter (prompt) or Tab, or finish a round (results) → the pointer is released automatically.
65. Touch (phone): one-finger drag right on the world → the view turns right (same as the mouse).
66. Agent placeholder: stand still, face open ground, ask "build a small hut" → the dashed work area / placeholder appears several metres in front of you, not around your avatar, and the finished hut lands where the placeholder was (if the server sends a placement, the placeholder jumps to exactly that spot).
67. Loading agents: on Home create a world from a prompt → in the world the feed shows "Waking up your agents…" with a sliding bar, then "Planning your world…", until the first job appears and its piece list replaces it. Asking your agent anything shows "Your agent is thinking…" with a sliding bar until the first step starts.
68. Loading screen: open a world alone → lines rotate between "Opening your world…", "Unpacking the island…", "Shaping the hills…", "Placing N things…" (and "Waking up your agents…" right after creating from a prompt); nothing mentions friends. Open it while someone else is in it → "Opening the door for your friends…" may appear.
69. Terrain brush: in a shared world at 1280×720 and at 900 px wide, open the tool rail's terrain brush ("Shape the ground") → the whole popover is visible to the left of the rail, no horizontal scrollbar; Raise/Lower/Flatten/Smooth/Paint tabs wrap if needed; the Size slider, Ground select and "Shape the ground" button fill the popover width. The colour popover on the selection actions column also fits.
70. Conflict wording: two people each select the same tree and ask their agents "make it 1.5× bigger" one right after the other → the second card never says "Two versions". If the second one was not applied it reads "<name>'s agent changed this <tree> just before yours, so yours wasn't applied. Retry to apply it now." with a Retry button (state "Not applied"); if it was applied after all it reads "…Yours was applied on top." with "Show me" and no Retry.

## K. Drivable vehicles (Dec 2026; planner rule, presets and prompts unit-tested, two live planner calls; nothing here was run in a browser)
71. Tractor: ask "build a tractor" → the reply says you can hop on with E; the finished-job notes say "Hop on with E…". Switch to Play, walk to the tractor → prompt "[E] Drive the tractor". Press E → you sit on the seat (not inside the ground, not floating above the roof), the bar reads "Driving tractor", a toast lists W / S / A / D / Shift / E. W drives it forwards (the end you modelled as the front leads, it does not drive sideways or backwards), slowly (about 20 km/h max); A/D steer; the camera follows. Press E → you stand beside it (not inside it); it stays where you parked it.
72. Sports car: ask "build a red sports car" → same flow, but it is clearly fast (80+ km/h, more with Shift) and the camera keeps up. A second player walking to it while you drive sees "<you> is driving" (disabled).
73. Build mode: with a drivable tractor selected/near you in Build, the prompt reads "Play to drive the tractor" and E does nothing; in Play it works.
74. Existing object: select something you built earlier that looks like a vehicle (e.g. a composeShapes "Jeep") and ask "make this drivable" / "let me ride this" → it becomes drivable with a seat on it (prompt "Drive the jeep"); undo removes both the behaviour and the seat.
75. Boat: ask "build a rowing boat on the lake" (or at the beach) → prompt "Sail the rowing boat"; on water it floats at the surface and steers; it stops at the shoreline instead of driving onto land; on land it only crawls (about 7 km/h) until it reaches water.
76. Other kinds: "build a motorbike" → "Ride the motorbike"; "build a helicopter" → "Fly the helicopter", Space/Shift climb and dive like the dragon; after getting off mid-air it hovers where you left it (same as the dragon). "build a barn with a tractor inside" → only the tractor-named object (if any) is drivable, never the barn.
77. Touch (phone): walk to the tractor → tap the "Drive the tractor" button to get in, drive with the joystick, tap "Get out" to get off; the Boost button works while held.
78. Remote view: a second player watches you drive → your avatar sits on the tractor and moves with it smoothly; when you get out both of you see it parked at the same spot.
106. The owner's tractor (E-does-nothing report; needs a server restart for the log/refusal lines and a web build for the E latch and toasts): open world `wld_21vv…`, Play, walk to `tractor-44f6f27e27` → "[E] Drive the tractor"; press E → you sit on it and W drives it. If it still does nothing, note what toast appears (if any) and grep the server log for `interact refused` (it names the reason).
107. Quick tap: drop the frame rate (DevTools → Performance → CPU 6x slowdown), stand at the tractor and tap E as briefly as you can, ten times → every tap gets in or out (none is lost).
108. Refusal toasts: stand ~3 m from the tractor at an angle where the prompt still shows, walk away while pressing E → "Get a little closer."; while a second player drives, press E at it → "<name> is riding. Wait for a turn."; open the same world in a second tab, go back to the first and press E → "You're playing in another tab or window."; with the server stopped (owner only) press E → "Not connected right now. Try again in a moment.". Each refusal adds an info line `interact refused` with userId, targetId, reason (no e-mails or tokens) to the server log.
109. Old tractor: the earlier tractor in the same world (`tractor-8f187bb013`, built before vehicles were drivable) shows no prompt. Select it and ask "make this drivable" → it gets a seat and the vehicle behaviour; prompt "Drive the tractor"; E mounts it.

## L. Release covers and gallery thumbnails (Dec 2026; framing, art, upload checks unit-tested; nothing here was run in a browser; needs a server restart for migration 0009)
79. Gallery art: on Home (signed out too) every Discover card has a 16:9 thumbnail; a game without a picture shows a drawn landscape (sky for its time of day, island / floating island / flat land, its landmark such as a castle or village, trees, a dragon for Dragon Keep), never a single letter; all cards are the same height, also with a "Remix of…" line on one of them.
80. Loading: throttle the network → each card first shows its drawn art slightly muted, then the picture fades in over it (no fade with reduced motion); a broken picture URL leaves the drawn art.
81. Automatic cover at publish: in a world with a castle on a hill and a few trees far away, open Publish → within a few seconds the cover preview shows the castle group from a raised three-quarter angle, filling most of the height, nothing cut off at the edges, no gizmo / outline / selection ring / ghost preview / avatar / name tag in it, lit from the camera side. Publish → steps "Publishing a frozen copy…", "Adding the cover picture", "Live"; the done screen and Home show that picture.
82. Empty world: publish a world with nothing built → the cover shows the spawn area; if no picture can be taken (e.g. WebGL lost) it still publishes, says the gallery shows drawn art, and the card shows the drawn art.
83. Set cover from this view: close Publish, frame a nice view, reopen Publish, "Set cover from this view" → preview of exactly that view (16:9, HUD and avatars excluded) with "Use this" / "Retake" / "Use automatic shot". Retake → new picture; Use automatic shot → back to the automatic picture; Use this → "Cover: your current view." and publishing uses it.
84. Update cover without republishing: in "Published from this world", each live release shows its cover and an "Update cover" button → it uploads the picture shown above (automatic or your view); toast "New cover for …"; Home and /play/<id> show the new picture after a reload (no stale cached image).
85. Dragon Keep: sign in as the seeded owner (recovery link from setup), open Dragon Keep, wait ~10 s without publishing → Home's Dragon Keep card now shows a real picture of the castle (automatic cover, once). Reopening the world doesn't upload again (DevTools Network: no second POST …/cover). If you edited the world after it was published, nothing is uploaded automatically; use Update cover.
86. Owner-only upload: as a builder (not owner) of the world, POST /api/releases/<id>/cover with a PNG → 403; signed out → 401; a stranger → 404. As owner: a JPEG or an SVG body → 415; a PNG declared as image/webp → 415; a 3000×2000 PNG → 400; > 256 KiB → 413; 21 uploads in an hour → 429.
87. Serving: GET the card's thumbnail URL (…/thumbnail?v=…) → Content-Type image/webp or image/png, X-Content-Type-Options: nosniff, Cache-Control "public, max-age=31536000, immutable" for a public game; the bare …/thumbnail URL (link previews) → max-age=300 and the new picture after an update.
88. Link preview: paste /play/<id> of a public or link game with a cover into a chat app (or check the og:image tag served by `pnpm start`) → it shows the cover picture; without a cover it shows the generic Build Party card.
89. Seed wording: re-run `pnpm run setup` against an existing database → Dragon Keep's world and release descriptions no longer say "in local mode" (setup prints the real storage mode).

## M. Detailed 3D models via Livepeer Agent (Dec 2026; adapter unit-tested against a fake MCP, optimiser tested on a real 1.46 M-triangle Tripo GLB; sign-in, Settings switch and a live build were NOT run; needs `ASSET_PROVIDER=livepeer`, a hosted client metadata URL, a worker bundle rebuild and a server restart)
90. Client metadata: `pnpm livepeer:login -- --client-metadata https://<host>/oauth/build-party-client.json` prints JSON whose `client_id` is that URL; host it there and `curl` it back (Content-Type JSON, same bytes).
91. Sign-in: set `ASSET_PROVIDER=livepeer` + `LIVEPEER_CLIENT_ID`, run `pnpm livepeer:login` → the browser opens Livepeer's sign-in; after approving, the tab says "Signed in…" and the terminal prints only "signed in" and a credit line (no token, e-mail, user id or wallet). `.data/secrets/livepeer.json` exists; `git status` does not list it.
92. Wrong state: start `pnpm livepeer:login -- --no-browser`, then open the printed callback port by hand as `http://127.0.0.1:<port>/callback?code=x&state=wrong` → the tab says the link is not the one Build Party started and the terminal prints "sign-in failed: state mismatch…".
93. Status: `pnpm livepeer:status` → "sign-in: connected…, refreshable" and a credit line; delete the token file → "sign-in: missing".
94. Settings, not signed in: with `ASSET_PROVIDER=livepeer` and no token file, open a world → Settings → Building shows "Detailed 3D models (Tripo)" switched off and disabled, helper "Not set up on this server". With `ASSET_PROVIDER=procedural` it shows "Detailed 3D models", disabled, "Not set up on this server". With `meshy` the row is absent.
95. Settings, signed in: the switch is enabled and OFF; turn it on, reload → still on; sign in as another player in another browser profile → off for them. Nowhere in the panel, the agent feed or replies does the word "Livepeer" appear.
96. Switch off: ask "build a vintage gramophone" → a simple shapes gramophone, reply says it's a simple low-poly version; no Tripo / detailed wording; `provider_tasks` gets no 'livepeer' row.
97. Switch on: ask "build a red farm tractor next to the barn" → reply names Tripo and about 3 minutes; the placement ghost appears at once with "Tripo is making a detailed model, about N minutes…" counting down; after ~2-4 min a detailed tractor (vertex-coloured, ~12 k triangles) stands on the ground at about the planned height, with a note that front/back may be swapped. Ask "turn it around" → it rotates 180°. Hop on with E and drive: forward is along its long side.
98. Spend: after 97, `pnpm livepeer:status` shows 1 generation and about $0.22 spent; the Livepeer dashboard shows one run, finished.
99. Daily cap: set `LIVEPEER_DAILY_CAP_USD=0.6`, restart, build one detailed model, then ask for another object → the second is a simple shapes version with "Detailed models are paused for today, so here's a simple low-poly … made from basic shapes."; Settings now shows the switch disabled with "Paused for today: daily budget reached". No second run in the Livepeer dashboard.
100. Price cap: set `LIVEPEER_MAX_USD_PER_BUILD=0.10` → a detailed build falls back with "That detailed model would cost more than this server allows…"; the Livepeer dashboard shows a planned, never started run.
101. Restart mid-run: start a detailed build, stop the server ~30 s in (owner only), start it again → the job resumes and the model arrives; the Livepeer dashboard shows ONE run for it (not two).
102. Cancel: start a detailed build and cancel the job → the Livepeer run is cancelled within a few seconds (dashboard) and nothing is placed.
103. Expired sign-in: revoke the app's access in Livepeer (or corrupt `refresh_token` in the token file), ask for a detailed build → simple version with "Detailed models aren't available right now…"; Settings shows "Not set up on this server"; the server log has no token text.
104. Picture to 3D: attach a photo of a teapot with the switch on, ask "make this as a 3D model" → a detailed teapot via `tripo-i3d` (UNVERIFIED: the image input shape is a guess; if Livepeer rejects it the reply is the simple version, not an error).
105. Secrets scan: after signing in, `pnpm run scan:secrets -- --build .data/logs` → no hits (it now also looks for the Livepeer access/refresh tokens).

## N. Full worlds: biome scenery, waterfalls, floating islands, richer planning (Dec 2026; planner, data and undo unit-tested, 9 live Anthropic planner calls, renders made with the CPU preview renderer; the PlayCanvas instancing, the water-flow shader and a live world creation were NOT run in a browser; needs a server restart, a web build and a worker bundle)
106. Plant slab gone: open the world that showed "plant (5) · by …'s agent" (or ask an agent "scatter some plants around the fountain") as a second, networked player → you see the individual plants, never a flat dark slate slab; hovering the plants shows no "plant (5)" label. DevTools Network shows one GET for the instance document (JSON, `kind: "instance-batch"`) per batch, 200.
107. Missing model never a slab: in DevTools block the asset URL of one model (Network → Block request URL) and reload → that object is simply absent until it loads; no grey/blue placeholder box anywhere.
108. Biome fill on create: create a world with the prompt "a snowy mountain village" → within a few seconds of the sky changing, snow-capped pines, dead trees, frozen rocks and drifts cover the island (forests in clusters, open meadows between, nothing on the walking paths from the spawn, nothing in the sea or lake, ~12 m clear round the spawn). Repeat with "tropical beach resort" (palms on the beaches, rainforest trees, ferns, flowers) and no prompt (temperate: oaks, birches, pines, bushes, flowers, grass, a ruined arch).
109. Start Empty stays empty: create a world with "Start Empty" → no trees, rocks or grass at all.
110. Switch off: set `WORLD_SCENERY=0`, restart, create a world → no scenery job at all.
111. Builds clear scenery: in a forested area ask "build a big barn here" → the barn appears and, a moment later, the trees and rocks that were inside its footprint are gone (nothing poking through the walls). Undo the barn → the barn goes and exactly the same trees come back.
112. Scenery never blocks: while scenery is still being added (right after create), ask an agent to build something in the forest → it builds without a conflict/retry message; placement does not try to avoid trees.
113. Agent tool: ask "make the area around the pond lush with flowers and reeds" → flowers/reeds appear only round the pond (radius ~30-60 m). Ask "clear the trees near the spawn" → trees within that area go, rocks and grass stay. Ask "add some pine trees on the hill" → pines added without moving existing ones. Undo each → previous state exactly.
114. Walk and collide: walk into a big tree trunk or boulder → you stop against it. Walk through grass, flowers, bushes, pebbles → no collision. Jump onto a boulder → you stand on it.
115. Performance: on a mid laptop, in a fully decorated world, stats overlay (or DevTools Performance) at the spawn: frame time stays within ~2 ms of an empty world; draw calls for scenery ≤ ~300 (measured offline: temperate ≤ 302 + ≤ 98 shadow, 0.26 M triangles). Fly to the far side: distant grass and pebbles vanish beyond ~60-90 m and trees switch to simpler shapes beyond ~70 m and ~150 m without visible popping close by.
116. Clicking: click on a tree or grass → nothing selects (scenery isn't pickable); clicking a built object behind grass still selects it.
117. Waterfall: ask "add a waterfall coming off the cliff" → a curved falling sheet with lighter strands sliding downward (animated), white foam at the bottom, a pool, mist; NOT two flat blue rectangles. The water animation pauses when the tab is hidden and doesn't show up in the click/selection outline.
118. Floating island: create a world with "a floating island with a waterfall" → an island visibly in the air (~18 m up, rocky underside tapering to a point, its own grass and trees), with a waterfall pouring off its edge; nothing at ground level except normal scenery. The scenery is the temperate kit (oaks, birches, flowers) unless the prompt names another biome.
119. Richer plans: create "tropical pirate cove with treasure hunt" → the thread says "Building your world in ~9-11 pieces" (sky, scenery, then plan pieces incl. a bespoke composeShapes ship/wreck and chests + treasure hunt); the job card shows `claude-opus-5-5`; pieces appear in parallel (several "working" at once), not one after another.
120. Planning budget: set `WORLD_CREATE_MAX_USD=0.05`, restart, create a prompted world → no model call; a template world with "This world's AI planning budget was reached". Usage for a normal prompt world (admin usage view, category ai:world-plan) is ~$0.05-0.12.
121. Floating island template: in fixture mode (no AI key) create "floating island with waterfall" → the template world still has a floating island piece (Template label) with its waterfall.
122. Stepping stones: walk to the island's foot (anchor "ground") and jump up the spiral of stones to the top; stand on the top, walk to the edge and look down at the waterfall; walk under the island → no invisible wall.

## O. Small fixes: paths, leases, generated-model names, Livepeer logs, Build-mode E, rail popovers, mode switch, steep slopes (Dec 2026; server and simulation changes unit-tested, web changes typechecked only; nothing here was run in a browser or against a live model; needs a server restart and a web build, no worker bundle)
123. Paths get built: create a world whose idea names a road or trail ("a village with a winding path to the lighthouse") → a path appears; the server log has no `pruned: piece path … params.points` line.
124. Concurrent pieces keep their leases: create a large prompted world (8+ pieces) and watch the server log → no `agent run stopped … why: leaseLost` and no `agent job lease expired; recovered`. If the event loop stalls, the log shows `agent lease renewed after it lapsed` (the job carries on) or `agent lease heartbeat failed; retrying` instead of a lost job.
125. Generated model name: with detailed models on, ask "add a fire hydrant" → the new object is named "Fire hydrant" (inspector / hover label), not "Generated model"; its colour swatch reads white (#FFFFFF) and the model shows its own colours at full brightness. Then "paint it blue" → the whole model turns bluish but keeps its shading and detail.
126. Livepeer log: during that build the server log shows, in order: `livepeer plan priced` (price, cap), `livepeer run started`, one `livepeer run status` per phase change, `livepeer run done` (elapsed s), `livepeer model downloaded` (host `storage.googleapis.com`, bytes), `livepeer run finished`, then `generated model optimised` (triangles before/after, bytes). A price over the cap logs `livepeer refused: price above per-build cap`; a spent daily budget logs `livepeer refused: budget`; a fallback logs `generated model fallback` with the reason. `grep -i "https://\|token" ` on those lines finds nothing.
127. Build-mode vehicle: in Build, walk up to a tractor → the prompt reads "Play to drive the tractor"; press E → nothing mounts, a toast says "Switch to Play to drive the tractor."; W walks. Switch to Play, press E → you mount and W drives. While mounted, switch back to Build and press E → you get out.
128. Rail popovers: open the terrain brush → its "Shape the ground" button sits above the prompt bar and never covers "Build it" (try a short window ~700 px tall and with chips in the prompt bar). Press Esc (focus anywhere) → it closes, and the selection is not cleared by that Esc. Open it again and click the top bar or the prompt bar → it closes; click the ground (marking a spot) → it stays open. Same Esc / outside-click behaviour for the Material swatches (select an object, press the palette button).
129. Mode switch: Tab to the Build / Play switch, then press arrow keys → the mode does not change. Enter or Space on "Play" switches to Play; on "Build" switches back. Screen reader announces two toggle buttons ("Build, pressed").
130. Steep hill: drive the tractor straight into a steep hillside and hold W → it stops at the slope; hold W+A (or W+D) → it turns and drives off along the foot of the hill instead of steering going dead. Hold S at any time → it backs away.
131. Camera on hills: drive fast up and down hills and along a steep hillside, also with the camera swung to the uphill side → the camera never dips into the ground (no view inside the terrain), and the vehicle stays framed.
