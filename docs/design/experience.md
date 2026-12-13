# Build Party experience design

Status: v1, ready to build from. Owner: design lead.

This is the implementation spec for every screen and in-world interaction. It is meant to be followed literally: where a size, key, string or state is given, use it. Where something is left open it says "engineer's choice".

Companion files:

| What | Where |
|---|---|
| Design tokens (colour, type, space, motion, z-index, world palette) | `apps/web/src/styles/tokens.css` |
| Logo and icons, usage rules | `apps/web/public/brand/` and its `README.md` |
| Layout mockups (static HTML that uses the real tokens, plus PNG renders) | `docs/design/mockups/home.html`, `hud.html`, `*-desktop.png`, `*-phone.png` |
| Token contrast and colour-vision check | `node docs/design/tools/check-tokens.mjs` |

Contents: [0 Foundations](#0-foundations) · [1 Home](#1-home) · [2 Invite and join](#2-invite-and-join) · [3 In-world HUD](#3-in-world-hud) · [4 Prompt bar and targeting](#4-prompt-bar-and-targeting) · [5 Direct manipulation](#5-direct-manipulation) · [6 Play mode](#6-play-mode) · [7 Save, history, share, publish](#7-save-history-share-publish) · [8 Alternatives](#8-alternatives) · [9 Behind the world](#9-behind-the-world) · [10 World art direction](#10-world-art-direction) · [11 Motion and accessibility](#11-motion-and-accessibility)

---

## 0. Foundations

### 0.1 Principles

1. **The world is the interface.** The 3D view fills the screen at all times once you are in a world. UI floats over it in small glass groups at the edges, never in a frame around it. No persistent sidebars, no data tables, no card grids over the world. If a panel is open, the world is still visible and still live behind it.
2. **Point, then say.** Every build request is a target plus a sentence. The target is always visible both in the scene (highlight) and in the prompt bar (chip), so there is never doubt about what "here" means.
3. **Everyone can see who is doing what.** Each person has one colour and one shape. Their avatar, selections, markers, work areas, agent jobs and feed rows all carry it.
4. **Nothing changes the shared world without a preview or an undo.** Agent work arrives as a ghost with **Apply / Adjust / Cancel**. Direct edits are instantly undoable.
5. **Typing never moves you.** Input focus is a visible, explicit state (section 4.1).
6. **Quiet until needed.** The HUD shows names and status in one line each. Detail lives one click away (inspector, Progress tab, Behind the world).

### 0.2 Voice and copy rules

- Friendly, short, concrete. Talk like a friend who is good at games: "Your drawbridge is ready to look at", not "Job completed successfully".
- Second person. "You", "your agent", "Jonas's agent". The agent never speaks as "I am an AI"; it just reports: "Done. I put the bridge over the moat."
- Sentence case everywhere, including buttons, headings and menu items. The only title-case labels are these fixed product terms: **Create World**, **Start Empty**, **Apply / Adjust / Cancel**, **Fork World**, **Compare**, **Remix**, **Publish**, **Play**, **Build**, **Behind the world** (this one is sentence case by design).
- Buttons are verbs: "Share", "Join world", "Try again", "Keep both". Never "OK" or "Submit". Destructive buttons name the thing: "Delete tower".
- Errors say what happened, then what you can do. No codes in the main line (codes go in Behind the world). No blame, no "oops", no exclamation marks in errors.
- No emoji in UI strings. Celebration is done with motion, colour and sound.
- Numbers: "4 people", "2 building", "3 of 5 pieces". Times are relative under a day ("5 minutes ago"), dates after ("12 Dec").
- Strings in this document inside quotes or code style are final copy. `{curly}` parts are variables.

### 0.3 Roles

| Role | Can do | Badge copy | Role line on invite |
|---|---|---|---|
| Owner | Everything a builder can, plus: rename and delete the world, change roles, remove people, **Publish**, restore versions, host lock | Owner | "This is your world." |
| Builder | Walk, select, prompt their agent, edit objects, undo own actions, create named saves, start and end rounds (unless host lock is on), **Fork World** | Builder | "You can build here." |
| Player | Walk, play rounds, team chat, point at things (pointing marker), react. Cannot change the world | Player | "You can play here. Ask {owner} if you want to build." |
| Spectator | Free camera or follow a player, see chat, send reactions. No avatar, no collisions | Watching | "You're watching. Ask {owner} to let you in." |

Role badge style: `--text-2xs`, uppercase, `--tracking-caps`, `--radius-xs`, fill `--action-quiet`; Owner uses `--bp-gold-500` fill with `--text-inverse`. Controls a role cannot use are hidden, not disabled, except the Build/Play switch: for players the Build half is disabled with tooltip "Only builders can change this world."

### 0.4 Screen classes

Literal media conditions (custom properties cannot be used in `@media`):

| Class | Condition | Behaviour |
|---|---|---|
| compact | `(max-width: 599px)` | Phone portrait. Side panels become bottom sheets. One HUD row top, prompt bar bottom. |
| medium | `(min-width: 600px) and (max-width: 1023px)` | Tablet, small windows. Panels dock right at `--panel-width`, one at a time. |
| wide | `(min-width: 1024px)` | Desktop. Two panels may be open (one left, one right). |
| short | `(max-height: 519px)` | Landscape phone. HUD groups collapse to icon-only; prompt bar is one line; activity feed hidden behind its button. |
| touch | `(pointer: coarse)` | Touch controls shown in Play and for walking in Build. All targets at least `--target-min`. |

All HUD insets add `env(safe-area-inset-*)` to `--hud-inset`.

### 0.5 Component vocabulary

These names are used throughout.

- **Glass group**: container for HUD controls. `background: var(--surface-glass)`, `backdrop-filter: var(--glass-blur)`, 1px `--border-subtle`, `--radius-lg`, `--shadow-2` plus `--shadow-inset-highlight`, height 48px, padding `0 var(--space-2)`. Text-heavy HUD cards (prompt bar, job card, feed rows with two lines) use `--surface-glass-strong`.
- **Button, primary**: `--action-primary` fill, `--action-primary-text`, `--font-display` semibold, `--radius-md`, `--shadow-button-ledge` (a darker 3px bottom edge so it looks like a block). Pressed: translateY(1px), ledge shrinks to 1px. One primary button per view.
- **Button, secondary**: same with `--action-secondary`. Used for positive but not main actions (Play on gallery cards uses primary; "Join" in lists uses secondary).
- **Button, quiet**: `--action-quiet` fill, `--action-quiet-text`. Default for everything else.
- **Icon button**: 40 x 40 visual (`--control-md`), 44 x 44 hit area, `--radius-md`, always has `aria-label` and a tooltip after 500 ms hover or on keyboard focus.
- **Chip**: 30px tall, `--radius-sm` (deliberately squarer than buttons), 1.5px border in the owner's player colour, fill `--player-N-soft`.
- **Player swatch**: 22px rounded square filled `--player-N` with the player's shape glyph in `--player-N-on`. Used wherever a person is referenced without their avatar.
- **Sheet**: panel that slides from the right (medium, wide) or from the bottom (compact, max height 70vh, drag handle 36 x 4px, snap points 40% and 70%). `--surface-solid`, `--radius-xl` on the leading corners, `--shadow-3`. Does not dim the world. Closes with Escape, its close button, or swipe down (compact).
- **Dialog**: centred, max width 480px (560px for Publish), `--surface-solid`, `--radius-xl`, `--shadow-4`, over `--surface-scrim`. Traps focus. Used only when a decision is required before continuing.
- **Toast**: bottom centre above the prompt bar (top centre in compact), `--surface-glass-strong`, max 1 visible plus a "+2" counter, 5 s, pauses on hover or focus, has an action when relevant ("Undo").

Icons: a single 20px, 2px-stroke, round-cap line set (engineer's choice of open-licence set such as Lucide, ISC licence; keep stroke and caps consistent with the wordmark). Tool icons that have a low-poly counterpart in the world (flag marker, block, tree) are drawn filled and faceted instead, to tie the HUD to the world.

---

## 1. Home

Mockup: `mockups/home.html` (`home-desktop.png`, `home-phone.png`).

### 1.1 Layout

A single scrolling page on `--surface-page`. The top 760px has a backdrop: a slow, non-interactive low-poly sunset scene (the default island, rendered live when WebGL is ready; until then, and for reduced motion, a static image of the same view). The backdrop fades into `--surface-page` over its last 220px. All text placed directly over the backdrop sits either on a glass surface or above the darkest third of the sky; it never sits on the horizon band.

Order, top to bottom, centred in `--content-max-width` with `--space-6` side padding (`--space-4` compact):

1. **Header** (76px; 60px compact). Left: full logo `logo-dark.svg`, 44px tall (32px compact), linked to `/`, accessible name "Build Party home". Right: text links "Discover" and "Your worlds" (hidden in compact, moved into the account menu), then the account button (40px circle in the user's player colour with their initial; signed out: quiet button "Sign in").
2. **Hero** (max width 760px, centred, 72px above; 36px compact).
   - `h1` "What do you want to play?" in `--font-display` semibold, `--text-4xl`, `--leading-tight`, `--text-primary`.
   - **Prompt card**: `--surface-glass-strong`, `--radius-xl`, `--shadow-4`, padding `--space-5`.
     - Multiline text field, no visible border inside the card, `--text-xl` (`--text-lg` compact), min 3 rows, grows to 8 rows then scrolls. Placeholder: "Describe a game or a place. A castle siege, a snowy race, a quiet fishing island…". Accessible name "Describe your world". Autofocus on wide only (never on touch, to avoid opening the keyboard).
     - Action row: helper text left "Your friends can join while it builds." (hidden compact); right: **Start Empty** (quiet, with border) then **Create World** (primary, `--control-lg`, with `--shadow-glow-primary`). Compact: the two buttons share the row 50/50.
   - **Example prompts**: label "Or start from an idea. Tap one to edit it." (`--text-2xs` caps on a glass pill), then four rows, each a full-width glass button, min height 44px: icon, the prompt text, trailing hint "Use this" (hidden compact).
     1. "Make a low-poly medieval island with a castle on the hill, a village, a forest and a lake at sunset."
     2. "A snowy mountain race: sled down from the peak, first to the frozen lake wins."
     3. "Dragon keep-away: one player rides the dragon, everyone else hides the treasure chests."
     4. "Pirate cove with two ships, a rope bridge and a capture-the-flag round."
3. **Jump back in** (only if the user has worlds). `h2` plus link "All your worlds". Four world tiles in a row (2 columns medium; horizontal snap-scroll at 68% tile width compact).
4. **Discover public games**. `h2` plus link "See all". Grid of gallery cards (section 7.7): 4 columns wide, 2 medium, 2 compact.
5. **Footer**: one line, `--text-sm`, `--text-muted`: "Build Party" · "How it works" · "Safety" · "Privacy". The mono symbol at 24px, `aria-hidden`.

### 1.2 Behaviour

- **Example prompts are editable, not instant.** Clicking a row copies its text into the field (replacing the content; if the field has user text that is not one of the examples, ask inline under the field: "Replace what you wrote?" with "Replace" and "Keep mine"), moves focus to the end of the field, and marks that row `aria-pressed="true"` with trailing text "In the box". The user edits, then presses Create World. Nothing is created by clicking an example.
- **Create World**: enabled when the field has at least 3 non-space characters. Keyboard: Ctrl+Enter or Cmd+Enter in the field. Plain Enter inserts a new line. On press: button shows a spinner and "Creating…", the field becomes read-only, then navigate to `/w/{id}` as soon as the world id exists (target under 1 s). Generation continues in-world (section 2.6, building state); the user is already standing on the starter plot.
- **Start Empty**: always enabled. Creates a world with the starter plot only (a 64 m grass island at sunset) and enters it in Build mode with the prompt bar focused and placeholder "What should we build first?".
- **Signed out**: both buttons work. A guest identity is created; the join step (section 2) asks for a name. A later "Save your worlds" nudge in the in-game menu offers sign-in. Never block creation behind sign-in.
- **World tile** (Jump back in): thumbnail 16:10 (latest revision), title (`--font-display`, `--text-lg`, one line, ellipsis), "Edited {relative time}", up to three collaborator swatches and names ("Jonas, Priya +2", or "Just you"). If anyone is in the world now: badge on the thumbnail with a green dot, "{n} building" or "{n} playing". The whole tile is one link, name "{title}, edited {time}, {n} people here now". An overflow button (appears on hover or focus; always visible on touch) opens: "Rename", "Fork World", "Copy invite link", "Delete world".

### 1.3 States

| State | What shows |
|---|---|
| First visit, no worlds | "Jump back in" is omitted. Discover follows the hero directly. |
| Loading lists | Tiles render as skeletons: `--surface-raised` blocks with a faceted (diagonal split) shimmer; no shimmer under reduced motion. |
| Discover fails to load | In place of the grid: "We couldn't load public games." with quiet button "Try again". The hero still works. |
| Create fails | Button returns to normal. Inline message under the action row, `role="alert"`, `--status-danger` icon: "We couldn't start that world. Your prompt is still here." with "Try again". |
| Prompt rejected by safety check | Same position: "That one's outside what Build Party can make. Try describing the game differently." The field stays editable. |
| Offline | Banner under the header: "You're offline. You can read, but you can't create or join until you're back." Buttons disabled. |

---

## 2. Invite and join

Route `/w/{id}` (and `/join/{code}`) when the visitor has not joined this world in this session. Mockup reference: the card follows the same paper card rules as dialogs; the backdrop is the world itself.

### 2.1 Layout

The world is already loading behind: as soon as the first frame is available it is shown with a slow orbit camera (static under reduced motion) under `--surface-scrim-light`. Before that, the backdrop is the world's thumbnail, blurred 24px.

Centred **invitation card**: paper surface (`data-surface="paper"`), width 440px (compact: full width minus `--space-4`, anchored to the bottom as a sheet with `--radius-xl` top corners), `--radius-xl`, `--shadow-4`, padding `--space-6`.

Top to bottom:

1. Full logo `logo-light.svg`, 56px tall, centred, `alt="Build Party"`.
2. Line: "{owner} invited you to" (`--text-secondary`), then the world name as `h1` (`--font-display`, `--text-2xl`).
3. Presence row: swatches of people inside right now and "{n} here now" or "Nobody's here yet. You'll be first."
4. **Your name**: text input, label "Your name", max 20 characters, prefilled from the account or last used guest name. Validation on blur and on submit: empty → "Add a name so your friends know it's you."; taken in this world → "{name} is already here. Try {name}2?" with the suggestion as a one-click chip.
5. **Your colour**: label "Your colour". Eight swatches (40px, 44px hit area) in a 4 x 2 grid (8 x 1 on wide). Each swatch shows its shape glyph. `role="radiogroup"`; each option named "{Colour name}" plus ", taken by {name}" when taken. Taken colours are shown at 40% opacity with a small lock and cannot be picked. The first free colour is preselected.
6. **Your avatar**: live 3D preview, 160 x 160px, on `--paper-sunken`, slowly turning (drag to turn; static three-quarter view under reduced motion). Next to it (below it in compact) three rows of options (section 2.2). Button "Surprise me" (quiet) randomises shape, hat and face, never the colour.
7. **Role line** with badge, per section 0.3.
8. Primary button, full width, `--control-lg`: "Join world" (owner returning: "Enter world"; spectator: "Start watching"). Below it, `--text-xs`, `--text-muted`: "You'll walk with W A S D or the on-screen stick. You can change your look later in Settings."

Keyboard: focus starts in the name field. Enter in the name field submits if valid. Tab order follows the numbered list.

### 2.2 Avatar options

Small on purpose: every combination must read at 24px on screen and must be buildable from primitives.

| Option | Choices (first is default) | Control |
|---|---|---|
| Body shape | **Bean** (capsule), **Block** (rounded box), **Cone** (tapered, wide base), **Orb** (sphere on short legs) | 4 buttons with silhouette icons, `radiogroup` "Body shape" |
| Hat | **None**, **Party hat**, **Hard hat**, **Crown**, **Wizard hat**, **Bucket hat**, **Antlers**, **Headphones** | 8 buttons with icons, `radiogroup` "Hat" |
| Face | **Dots**, **Sleepy**, **Wide**, **Visor** | 4 buttons, `radiogroup` "Face" |
| Colour | the eight player colours | section 2.1 item 5 |

Hats use fixed neutral or accent colours (party hat gold `--bp-gold-500` with cream pom, hard hat `--player-2` yellow unless the player is Sun, then cream) so the body colour remains the only large area of player colour. Details of proportions in section 10.6.

### 2.3 Colour change consequences

Changing colour later (Settings → "Your look") recolours the avatar, selections and markers live. Feed history keeps the old colour on past rows.

### 2.4 Error and edge states

| Situation | Card content |
|---|---|
| Link invalid or world deleted | Logo, `h1` "This world isn't here any more", line "The link may be old, or the owner removed it.", primary "Go to Home". |
| Private world, not invited | `h1` "This world is private", line "Ask {owner} for an invite link.", primary "Go to Home". |
| World full (8 avatars) | Join button replaced by secondary "Start watching" and line "This world is full right now. You can watch until a spot opens." Auto-offers "A spot opened. Join now?" as a toast. |
| Round in progress, host lock on | Line above the button: "A round is running. You'll watch until it ends, then you're in." Button "Start watching". |
| Removed by owner | `h1` "You were removed from this world", primary "Go to Home". |

### 2.5 Loading screen

Shown after "Join world" until the world is interactive, and on direct entry for returning members. Full screen `--surface-page` with the blurred thumbnail at 30% opacity.

- Centre: `symbol.svg` at 96px. Animation: the two pieces start 10px apart along the seam direction and snap together (`--ease-snap`, `--duration-slow`), then the pennant pops up (`--duration-base`). This plays once; afterwards the island bobs 3px on a 3 s loop. Reduced motion: static symbol.
- Under it the world name (`--font-display`, `--text-2xl`) and a progress line: a 240 x 6px track (`--surface-sunken`, `--radius-pill`) with a fill in the joining player's colour, and a status string that changes with real stages:
  1. "Finding your friends…" (connecting to the room)
  2. "Unpacking the island…" (manifest and terrain)
  3. "Placing {n} things…" (assets, with count)
  4. "Lighting the sunset…" (shaders, first frame; uses the world's time of day: "Lighting the lanterns…" at night, "Waking the birds…" at dawn, "Turning on the sun…" by day)
- Progress is real (bytes and asset count), never a fake timer. `role="progressbar"` with `aria-valuenow`, and the status string in an `aria-live="polite"` region.
- After 12 s without progress: line "This is taking longer than usual." and quiet button "Try again". On failure: "We lost the connection to this world." with primary "Try again" and quiet "Go to Home".
- When ready: loading screen cross-fades out over `--duration-scene` while the camera eases from the orbit view to behind the avatar. Reduced motion: cut.

### 2.6 Arriving

- The avatar drops in at the spawn pad from 1.5 m with a squash on landing and a ring puff in the player's colour. Others see a feed row "{name} joined" and hear the join sound.
- First time only: the controls overlay (section 3.9) is open and a coach line sits above the prompt bar: "Point at something, then tell your agent what to build." It dismisses on first prompt or on its close button.
- If the world is still generating from the Home prompt: a wide job card is pinned top centre under the mode switch: "Building your world" with a staged progress bar ("Shaping the land", "Raising the castle", "Planting the forest", …, taken from the plan's step titles) and quiet button "Cancel". Pieces pop in as they land. Everyone can walk around meanwhile.

---

## 3. In-world HUD

Mockup: `mockups/hud.html` (`hud-desktop.png`, `hud-phone.png`).

### 3.1 Regions

The canvas fills the viewport (`position: fixed; inset: 0; z-index: var(--z-world)`). HUD groups are separate fixed elements; the space between them is empty and passes pointer events to the canvas (`pointer-events: none` on the HUD root, `auto` on each group).

```
+--------------------------------------------------------------------------------+
| [menu v  World name  * Saved]     [ Build | Play ]     [people] [Share] [m] [s] |
| [feed row]                                                                     |
| [feed row]                         (world)                                     |
| [feed row]                                                                     |
|                                                                        [tools] |
|                          [My agent | Team chat | Progress]             [tools] |
| [controls]            [ target chips                         ]         [tools] |
| [controls]            [ prompt field              (Build it) ]     [undo redo] |
+--------------------------------------------------------------------------------+
```

| Region | Position | Contents | z |
|---|---|---|---|
| Identity | top left | menu button, world name, saved status | `--z-hud` |
| Mode | top centre | Build / Play switch | `--z-hud` |
| Party | top right | participants, Share, mute, settings | `--z-hud` |
| Feed | under Identity, width 300px | up to 3 activity rows | `--z-hud` |
| Conversation | bottom centre, max `--prompt-max-width` | tabs + prompt bar (or chat, or progress) | `--z-hud` |
| Tools | bottom right | targeting tools, undo/redo (Build only) | `--z-hud` |
| Controls | bottom left | key hints (collapsible) | `--z-hud` |
| World labels | anchored to 3D points | names, markers, job cards, prompts | `--z-world-labels` |

The HUD never covers more than about 20% of the viewport in its resting state. Pressing **H** (walk context) hides all HUD except world labels; a small "Show HUD (H)" pill stays bottom left for 3 s and reappears on mouse move.

### 3.2 Identity group

- **Menu button**: `symbol.svg` at 32px plus a 12px chevron, inside a 40px-high button. `aria-label="Build Party menu"`, `aria-haspopup="menu"`; the image is decorative (`alt=""`). This is the only logo in the world view.
- Menu items (popover, `--surface-solid`, `--radius-lg`, 240px): "Home", "Rename world" (owner), "Save a named version…", "History", **Fork World**, **Publish** (owner), "Your look", "Controls", "Settings", **Behind the world**, "Leave world". Dividers after "Rename world", **Publish**, "Settings".
- **World name**: `--font-display` semibold `--text-lg`, max 22ch with ellipsis (9ch compact). Owner: click turns it into an inline text field (Enter saves, Escape cancels; this is a text field, so the typing rules of 4.1 apply).
- **Saved status**: an 8px dot plus one word. It is a button that opens History.

| State | Dot | Text | Notes |
|---|---|---|---|
| Saved | `--status-success`, solid | "Saved" | Tooltip "Saved {relative time}. Revision {n}." |
| Saving | `--status-working`, opacity pulse | "Saving…" | Shown only if a save takes longer than 400 ms, to avoid flicker |
| Unsaved changes held (offline) | `--status-warning`, ring | "Offline" | Tooltip "We'll save when you're back online." |
| Save failed | `--status-danger`, solid | "Not saved" | Clicking opens a popover: "We couldn't save the last change. Your world is safe up to revision {n}." with "Try again" |
| Viewing an old version | `--status-info`, ring | "Viewing {name or date}" | See 7.4 |

Compact: only the dot is shown; the text is in its accessible name ("World saved").

### 3.3 Mode switch

Segmented control in a pill glass group, two options with icons: **Build** (pencil-block) and **Play** (triangle). `role="radiogroup"`, `aria-label="Mode"`. Selected segment fill: `--mode-build` (teal) in Build, `--mode-play` (gold) in Play, text `--text-inverse`. Shortcut: **B** and **P** in walk context. Behaviour in section 6.1. In compact it moves to the bottom left, above the conversation region, 36px high.

### 3.4 Party group

- **Participants**: overlapping 34px circles (max 4 wide, 2 compact, then "+{n}"), each filled with the player colour and showing the initial in `--player-N-on`. A 12px badge bottom right shows the state: none (idle), violet pulse (their agent is working), gold triangle (in Play), eye (spectator). The stack is one button, `aria-label="{n} people here"`, opening the **People popover**:
  - One row per person: swatch with shape, name, "(you)", role badge, status line ("Agent is building a forest", "Walking around", "Watching"), and for the owner a menu: "Make builder", "Make player", "Make spectator", "Remove from world".
  - Row action "Go to {name}" (moves camera to them; "Follow" for spectators).
  - Footer: quiet button "Invite people" (same as Share).
- **Share** (primary; icon-only in compact, `aria-label="Share"`): opens the Share popover (section 7.6).
- **Mute**: icon button toggling all sound. `aria-pressed`, label "Mute sound" / "Unmute sound". Long-press or right-click opens two sliders: "Effects", "Ambience".
- **Settings**: icon button opening the Settings sheet (3.10).

In compact, Mute and Settings move into the menu.

### 3.5 Activity feed

Compact, glanceable log of **who or whose agent is doing what**. `role="log"`, `aria-label="Activity"`, `aria-live="polite"` (only state changes are announced, not percentages).

Row (glass-strong, `--radius-md`, 8 x 10px padding): player swatch · two lines (bold actor, then what) · right-aligned state. A 4px progress bar in the actor's colour sits under rows that have progress.

| Kind | Actor line | What line | State (right) |
|---|---|---|---|
| Agent job running | "{name}'s agent" / "Your agent" | "Planting a forest by the lake" (the job's short title, present participle) | "62%" or step "2 of 5" |
| Preview ready (yours) | "Your agent" | "Drawbridge preview is ready" | button "Review" |
| Preview ready (theirs) | "{name}'s agent" | "Forest preview, waiting for {name}" | none |
| Needs an answer | "Your agent" | "Has a question about the tower" | button "Answer" |
| Applied | "{name}'s agent" | "Added a drawbridge" | relative time |
| Failed | "Your agent" | "Couldn't finish the moat" | button "Retry" |
| Direct edit | "{name}" | "Moved "Market stall" to the village" | relative time |
| Presence | "{name}" | "joined" / "left" / "is now a builder" | relative time |
| System | "Build Party" | "Saved as "Before the dragon"" | relative time |

Rules: maximum 3 rows visible. Running jobs and rows that need the local user stay pinned; other rows leave after 6 s (fade and collapse, `--duration-base`). Hovering or focusing the feed pauses removal. Clicking a row flies the camera to the place it concerns (`--duration-scene`; instant under reduced motion) and, for the user's own jobs, opens the job card. A "See all" link under the last row switches the conversation region to the Progress tab. In compact and short classes the feed collapses into a single pill "{n} active" next to the mode switch; tapping it opens Progress.

### 3.6 Conversation region: three channels

Three tabs above the prompt bar, in a small glass pill. They are deliberately different in colour and wording so that nobody sends a private thought to the team.

| Tab | Who sees it | Input placeholder | Send button | Accent | Hint line under the field |
|---|---|---|---|---|---|
| **My agent** (default in Build) | Only you and your agent | "Tell your agent what to build…" | "Build it" (primary) | your player colour (chips, caret) | "Only you and your agent see this" |
| **Team chat** (default in Play) | Everyone in the world | "Say something to everyone…" | "Send" (secondary) | `--bp-teal-500` | "Everyone here sees this" |
| **Progress** | Everyone (read-only) | no input | none | none | none |

- Unread counts on Team chat (gold pill) and a violet dot on My agent when the agent replied while another tab was open.
- **My agent** transcript: opens upward from the bar as a 320px-high scroll area (glass-strong) when the tab is clicked while already selected, when the agent replies, or with **Up arrow** in an empty field. Your messages right-aligned on your `--player-N-soft`; agent replies left-aligned on `--surface-raised` with a small violet spark icon and the label "Your agent". Target chips used in a message are shown inside it and are clickable (re-select the target). Agent messages can carry inline cards: a clarification (4.5), a job status (4.8), alternatives (section 8). Collapses with Escape or by clicking the world.
- **Team chat**: same geometry. Each message: swatch, name in `--player-N-bright`, text. System lines centred in `--text-secondary` ("Round 2 started"). A message may quote a target: when a target is selected while typing in Team chat, the chip is attached and others can click it to look there. New messages while collapsed appear for 5 s as a single-line bubble above the tabs: "{name}: {text}". Messages also appear as a speech bubble over the sender's avatar for 4 s (max 60 characters, then "…").
- **Progress**: the full shared list of jobs in this session, newest first, grouped "Running", "Waiting for review", "Done", "Didn't finish". Each entry is the job row of section 4.8 with the owner's swatch. Other people's prompts are **not** shown, only the job title their agent chose. Footer link: "See how it's made in **Behind the world**".
- Sending a message in My agent that looks like team talk is not second-guessed. Instead, the visible privacy hint and the differently coloured send button carry the distinction.

Collapsing the prompt bar: a chevron at the right end of the tab pill (or **Ctrl+.**) collapses the region to a single 44px pill "Tell your agent…" with the unread badges; clicking it or pressing Enter expands and focuses. The collapsed state is remembered per user. In Play mode the region starts collapsed and shows "Say something…".

### 3.7 World labels

- **Name label**: pill above each avatar, 24px high, background `rgb(20 12 34 / 0.82)` (not glass, for legibility at any distance), 16px circular swatch with shape, name in `--text-primary` semibold `--text-sm`; the local player gets a trailing "you" in `--text-secondary`. Scales with distance between 100% (under 12 m) and 75% (40 m); beyond 40 m only the swatch dot remains; hidden when occluded for more than 0.5 s unless the person is pointing. Labels never overlap HUD groups: they slide along the group's edge.
- **Agent-at-work label**: attached to the top edge of a work area: "{name}'s agent: {job title}" on a `--player-N` fill with `--player-N-on` text.
- **Off-screen indicator**: when a pointing collaborator, a "needs you" job or the round objective is off screen, a 28px swatch with an arrow sits at the nearest screen edge.

### 3.8 Menu and logo

The compact mark appears only in the menu button (3.2). The full logo does not appear in the world view. The menu's first row shows the mark at 24px (`aria-hidden`) next to "Build Party" in `--font-display` as a non-interactive header.

### 3.9 Controls overlay

Bottom-left glass card listing the keys for the current mode. Open on first visit, then collapsed to a "?" icon button ("Controls", shortcut **?** or **F1**). Content is generated from the active bindings and the input device (keyboard, touch, gamepad).

| Build, keyboard | |
|---|---|
| W A S D or arrows | Move |
| Space | Jump |
| Shift | Run |
| Right mouse drag | Look around |
| Wheel | Zoom |
| Click | Select |
| 1 2 3 4 | Select, mark a spot, paint an area, group |
| Enter | Talk to your agent |
| T | Team chat |
| G R X | Move, rotate, scale the selection |
| Ctrl+Z, Ctrl+Shift+Z | Undo, redo |
| F | Fly camera on or off |
| H | Hide the HUD |

| Play, keyboard | |
|---|---|
| W A S D | Move |
| Space | Jump |
| Shift | Run |
| Mouse | Look (click the world to lock, Esc to release) |
| E | Interact, ride, pick up |
| Enter | Team chat |
| Tab (hold) | Scoreboard |

Touch version shows a small diagram instead: left thumb stick "Move", right side drag "Look", and the two buttons "Jump", "Use".

### 3.10 Settings sheet

Sheet, title "Settings". Sections and controls (each a labelled switch or slider, state saved per user):

- **Comfort**: "Reduce motion" (switch; default follows the OS; helper "Fewer camera moves, bounces and particles."), "Camera shake" (switch, forced off by Reduce motion), "Reduce transparency" (switch; solid HUD backgrounds), "Bigger labels" (switch; world labels and HUD text +15%).
- **Sound**: "Effects" slider, "Ambience" slider, "Mute when the tab is in the background" (switch, default on).
- **Controls**: "Look sensitivity" slider, "Invert look up and down" (switch), "Hold to run" vs "Tap to toggle run", "Left-handed touch layout" (switch).
- **Your look**: opens the avatar editor of section 2 as a sub-view.
- **Graphics**: "Quality" radio: "Auto", "Smooth" (lower detail, no shadows), "Pretty".

---

## 4. Prompt bar and targeting

### 4.1 Input contexts: typing never moves the avatar

There are exactly three input contexts. The current one is stored in one place (`inputContext`) and is visible to the user.

| Context | When | Game keys (W A S D, Space, E, 1 to 4, G R X, B, P, H, F) | Visible cue |
|---|---|---|---|
| **walk** | `document.activeElement` is the canvas and no dialog is open | Active | Canvas focus; in Build the crosshair cursor of the active tool |
| **type** | Focus is in any text input, textarea or contenteditable (prompt, chat, rename, name fields, search) | **All ignored.** They type characters. | Field has the focus ring and a caret in the user's colour; the hint "Esc back to walking" shows under the field; the avatar shows a small "…" bubble to others |
| **ui** | Focus is on any other HUD control, or a sheet/dialog is open | Ignored, except Escape and the control's own keys (arrows in a radiogroup, Space on a button) | Standard focus ring |

Implementation rules (all required):

1. Movement and tool key listeners are attached to the **canvas element**, not to `window` or `document`. The canvas has `tabindex="0"`, `role="application"`, `aria-label="World view"`. Because key events only reach the canvas when it is focused, typing cannot leak into movement.
2. Movement uses a pressed-keys set. The set is cleared on canvas `blur`, on `visibilitychange`, on pointer-lock change and when any dialog opens. A key held while focus moves away does not keep the avatar walking, and does not "resume" when focus returns.
3. Global shortcuts that must work from any context (Escape, Ctrl+Z when not in a text field, Ctrl+.) are handled on `document` and first check `inputContext`. In **type**, Ctrl+Z is the field's own text undo.
4. Entering **type** from **walk**: **Enter** focuses the field of the current tab; **T** focuses Team chat; **/** focuses My agent and inserts nothing. The key that opened the field is not inserted (handle on `keydown`, call `preventDefault`).
5. In the field: **Enter** sends (and keeps focus in the field for follow-ups); **Shift+Enter** inserts a line break; **Tab** moves to the send button (it does not get trapped). Never send while `event.isComposing` is true (IME).
6. **Escape ladder** in the prompt field, one step per press:
   1. An open popover (target chip menu, clarification list) closes.
   2. The transcript, if expanded, collapses.
   3. Focus returns to the canvas (**walk**). The draft text and target chips are kept. A toast-free cue: the field shows the draft greyed with "Draft kept. Enter to continue."
   Escape never clears text. To clear: select all and delete, or the "×" on chips.
7. **Escape ladder** in **walk**, Build mode: cancel an in-progress drag or paint stroke → cancel gizmo operation (object returns) → clear the selection and targets → nothing (Escape does not open the menu; the menu button does).
8. Clicking the world while in **type** focuses the canvas (**walk**) and performs the click's normal action (select). The draft is kept. Exception: while the prompt field is focused and a targeting tool is active, clicking the world adds a target chip and **returns focus to the field** (so "click the tower, keep typing" works). The avatar does not move in either case.
9. On touch devices the on-screen keyboard resizes the visual viewport. The conversation region is positioned with `visualViewport` so the field sits directly above the keyboard; the virtual stick and buttons are hidden while the keyboard is up.
10. Gamepad sticks follow the same rule: ignored unless the context is **walk**.

### 4.2 Pointer lock

| Mode | Default | Details |
|---|---|---|
| Build | **Never locked.** The cursor is free because pointing is the core action. | Look with right-mouse drag (cursor hidden during the drag only, via `setPointerCapture`, not pointer lock). Middle drag pans in fly camera. |
| Play, mouse | Locked after the user clicks the world (first click only locks, it does not also "use"). | While locked, a 6px cream dot with a dark ring is the reticle. |
| Play, touch or gamepad | Not applicable | Right-side drag looks. |

- **Releasing**: the browser releases on Escape. That first Escape does only that. We then show a pill at top centre (`--z-system`): "Click the world to look around again". No dialog, no pause.
- Opening Team chat with Enter calls `document.exitPointerLock()`, focuses the field (**type**). On send or Escape we return to **walk** and call `requestPointerLock()` again from that key event. If the browser refuses (it can, shortly after a user-initiated exit), show the pill instead. Never call `requestPointerLock` outside a user gesture.
- Any sheet, dialog, the scoreboard-with-cursor, results screen, or switching to Build exits pointer lock first.
- On `pointerlockchange` to unlocked, clear the pressed-keys set.
- Settings offers "Look without locking the mouse (hold right button)" for people who dislike pointer lock; it makes Play behave like Build.

### 4.3 Targeting tools

Toolbar bottom right (`role="toolbar"`, `aria-label="Targeting tools"`, vertical on wide, horizontal above the prompt in compact). One tool is active (`aria-pressed`), filled with the user's player colour. Builders only.

| Key | Tool | Gesture | Result in scene | Chip |
|---|---|---|---|---|
| 1 | **Select** | Click an object. Shift+click adds or removes. Double-click selects the whole assembly (e.g. the castle rather than one tower). Alt+click cycles through overlapping objects under the cursor. | Selection highlight (10.7) | object name: "East tower" |
| 2 | **Mark a spot** | Click the ground or any surface. Drag after pressing to set a facing direction (arrow). | Pennant marker with a ground ring, in your colour | place phrase: "Spot by the moat" |
| 3 | **Paint an area** | Drag on terrain to paint with a round brush (default radius 3 m; `[` and `]` or wheel+Alt change it from 1 to 12 m). Shift+drag erases. Release to finish; the painted cells are merged into one outline. | Translucent wash in your colour with a dotted outline, draped on the terrain | "Area behind the castle (140 m²)" |
| 4 | **Group** | Drag a screen rectangle; everything whose centre is inside and visible is selected. Hold Alt for a free lasso. | Each object highlighted plus one dashed bounding box | "5 trees" or "Tower, wall and 3 more" |

- Hover feedback with every tool: the object under the cursor gets the hover outline (10.7) and, after 400 ms, a tooltip with its name and who made it: "East tower · by Priya's agent".
- Touch: tap = click, long-press (400 ms) on an object = open its quick menu (section 5.2), two-finger drag = look, pinch = zoom. Paint uses one-finger drag while the Paint tool is active; walking then needs the stick.
- Keyboard-only targeting: **Tab** from the canvas moves into the HUD (11.3). **Ctrl+F** (or the "Find" icon in the tools group) opens "Find something in this world": a filterable list of named objects and places (`role="listbox"`); Enter selects the item and frames it. **.** (period) marks a spot at the avatar's feet. This makes every target type reachable without a pointer.
- Selecting something a player or spectator is not allowed to edit still works for pointing (4.6) but adds no chip.

### 4.4 Target chips

Chips sit in a row at the top of the prompt bar, above the text field (wrap to two rows, then "+{n} more").

- Anatomy: type icon (object, flag, area, group) · label · "×" remove button (`aria-label="Remove target {label}"`). 30px high, border and wash in the user's colour.
- **Labels are written by the server** (the room knows names and landmarks) and are short noun phrases, max 28 characters, sentence case:
  - Named object: its name: "East tower", "Market stall".
  - Unnamed object: type plus nearest landmark: "Pine by the lake".
  - Spot: preposition phrase to the nearest named thing: "Hill behind the lake", "Spot by the moat", "Beach, north side". If nothing is within 30 m: "Open ground, north-east".
  - Area: "Area behind the castle (140 m²)".
  - Group: "{n} {type}s" if uniform, otherwise "{first}, {second} and {n} more".
- While the label is being computed (normally under 200 ms) the chip shows "Here" with a subtle pulse.
- Hover or focus on a chip pulses its highlight in the scene twice. Click frames it with the camera. The chip menu (chevron or context menu) offers "Look at it", "Rename {object}" (objects only), "Remove".
- On send, the chips move into the message in the transcript and the bar clears. The scene selection stays for 2 s, then fades, unless the user pinned it (double-click the chip; a pin icon appears).
- A prompt with no chip is allowed: the agent uses the avatar's position and facing as an implicit "here" and says so in its reply ("I'll put it in front of you."). The implicit target is shown as a faint ring 3 m in front of the avatar while the field is focused and no chip exists.
- Words like "here", "this", "that", "these" in the text are underlined in the user's colour when at least one chip exists, as confirmation that they are bound to the chips, in order.

### 4.5 Ambiguity clarification

When the agent cannot resolve a reference it asks **one** short question, and shows its best guess instead of making the user describe it again.

- In scene: the best candidate gets the candidate highlight (10.7: white dashed outline, slow march) and a numbered tag "1". Up to two more candidates get tags "2", "3" with a thinner outline. The camera does not move unless the candidates are off screen, in which case it eases to frame them.
- In the My agent transcript and as a card docked above the prompt bar:
  - Question, max 60 characters, always naming the guess: "Did you mean the east tower?"
  - Buttons: "Yes, that one" (primary) · "The other one" (cycles the highlight to the next candidate and renames the question; only shown when there are 2 or more) · "Let me point" (activates Select; the next click answers).
  - The user can also just type an answer or press 1, 2, 3 while the card is focused.
- Examples of approved question forms: "Did you mean the east tower?", "Which lake: the big one or the pond?", "How tall? As tall as the tower?", "Replace the old bridge or keep both?". Never more than one question at a time, never a form.
- If unanswered for 60 s the job is parked as "Waiting for your answer" in the feed (pinned) and nothing is built. No timeout guess.
- Others see only: feed row "{name}'s agent has a question for {name}".

### 4.6 Seeing collaborators

| Thing | Appearance | Label |
|---|---|---|
| Their avatar | Body in their colour, shape glyph on the back | Name label (3.7) |
| Their selection | Same outline as yours but in their colour, 3px, no inner white line | none; on hover: "Selected by {name}" |
| Their pointing marker | While they hold the pointer over the world with Select or Mark (or press and hold on touch): a dotted ray from their avatar's hand to the hit point, a 0.5 m ring at the hit point | "{name} is pointing here" after 800 ms of dwell; marker fades 1.5 s after they stop |
| Their placed spot | Pennant marker in their colour, 70% opacity | "{name}'s spot" on hover |
| Their painted area / agent work area | Translucent wash (`--player-N-soft` equivalent: 22% opacity) with dotted outline; while their agent works in it, the outline marches and small blocks float up inside it | "{name}'s agent: {job title}" |
| Their ghost preview | Same ghost material as yours but tinted with their colour instead of violet, 50% of your ghosts' opacity; not interactive | "{name}'s preview" |
| Their typing | "…" bubble over the avatar | none |

**Work areas are soft locks.** While a job owns an area: your direct edits inside it are still allowed, but placing a new target inside shows a hint on the chip: "Jonas's agent is working here. Your change might collide." Starting a job that overlaps opens no dialog; conflicts are resolved at commit (5.6).

Pointing is available to every role including players: it is the "look at this" gesture. Spectators cannot point.

### 4.7 Pending jobs and ghost previews

After sending a prompt:

1. **Acknowledge (under 300 ms)**: the message appears in the transcript; a job row appears in the feed ("Your agent · Thinking about the drawbridge"); the target area gets the work-area wash.
2. **Plan**: the agent replies with one line ("I'll build a wooden drawbridge with chains across the moat, facing the village.") and the job moves to "Building".
3. **Ghost preview**: when geometry is ready it appears in place as a ghost (10.7): translucent violet, dashed silhouette, not collidable, visible to everyone (others see it in your colour at lower opacity). The **job card** attaches to it.

**Job card** (glass-strong, 268px, `--radius-lg`, anchored beside the ghost, clamps to the viewport; `role="group"`, `aria-label="Preview ready: {title}"`):

- Tag "Preview" (violet), title "Drawbridge", one line of description plus a cost fact ("412 triangles" or "3 pieces").
- Buttons, always in this order: **Apply** (primary) · **Adjust** (quiet) · **Cancel** (quiet).
  - **Apply**: commits. The ghost solidifies piece by piece with the snap sound (`--ease-snap`, staggered 60 ms, total under 800 ms; under reduced motion a 120 ms cross-fade). Toast: "Drawbridge added." with "Undo". Shortcut: Enter while the card is focused.
  - **Adjust**: turns the card into an adjust state: the ghost gets the move/rotate/scale gizmo (section 5.1), and the prompt bar is focused with the chip "Drawbridge preview" and placeholder "What should change? Wider, stone instead of wood, turn it around…". Two exits: "Use this placement" (keeps manual transform, returns to the three buttons) or sending text (job returns to "Building" and a new ghost replaces this one; the old one stays at 30% opacity until the new one arrives).
  - **Cancel**: discards the ghost (it breaks into a few blocks that fall and fade; reduced motion: fade). Toast: "Preview discarded." with "Undo" for 8 s.
- A preview that waits for more than 10 minutes shows "Still want this?" on the card; after 30 minutes it is parked (removed from the scene, kept under Progress → "Waiting for review" with "Show again").
- Several previews can coexist. The card is shown for the one nearest the screen centre; the others show a small "Preview" tag that expands on click.
- Builders can ask to auto-apply: a switch in the My agent transcript header, "Apply small changes without asking" (default off; "small" = under 50 pieces, no deletions). When on, results apply immediately with the "Undo" toast.
- Only the job's owner (and the world owner) sees the three buttons. Other builders see "{name}'s preview" and can walk through it.

### 4.8 Job status, cancel, retry, failed pieces

Job states, used identically in the feed, the Progress tab, the job card and Behind the world:

| State | Label | Colour token | Icon | Available actions |
|---|---|---|---|---|
| queued | "Waiting to start" | `--text-secondary` | hollow circle | Cancel |
| planning | "Thinking" | `--status-working` | pulsing spark | Cancel |
| needs-input | "Waiting for your answer" | `--status-warning` | question mark | Answer, Cancel |
| building | "Building · {percent}" or "{k} of {n} pieces" | `--status-working` | stacking blocks | Cancel |
| preview | "Ready to review" | `--bp-gold-500` | eye | **Apply**, **Adjust**, **Cancel** |
| applying | "Adding to the world" | `--status-working` | blocks | none |
| done | "Added" | `--status-success` | check | Undo (owner of the job, until superseded) |
| partial | "Added {k} of {n} pieces" | `--status-warning` | check with dot | Retry missing, Keep as is |
| failed | "Didn't finish" | `--status-danger` | cross in octagon | Retry, Edit prompt, Dismiss |
| cancelled | "Cancelled" | `--text-muted` | slashed circle | Run again |

Every state has an icon and a word; colour is never the only signal.

- **Cancel** while running stops at the next safe point, within about 2 s. Label changes to "Stopping…". Anything already applied stays and is listed ("Stopped. 2 pieces were already added.") with "Undo those".
- **Retry** reruns the same plan with the same targets. **Edit prompt** puts the original text and chips back into the prompt bar.
- **Failed pieces.** A job that builds several things can lose some. In the scene, each missing piece keeps a placeholder: a hatched outline box in `--status-danger` hue at its intended position, with a tag "Didn't build" and a small retry button. The job card lists pieces:

  ```
  Village · Added 4 of 6 pieces
  [ok] Bakery     [ok] Well     [ok] Smithy     [ok] Fence
  [!]  Windmill   Didn't build. The blades came out tangled.      [Retry]
  [!]  Market     Didn't build. It didn't fit between the houses.  [Retry] [Move it]
                                           [Retry missing]  [Keep as is]
  ```

  Reasons are one plain sentence written from the validation result (no error codes; those are in Behind the world). "Move it" starts Mark a spot to give the piece a new position, then retries. "Keep as is" removes the placeholders.
- **Failure copy** (first line in the transcript and the feed):
  - Generic: "That didn't work this time. Nothing in your world changed."
  - Validation: "I built it, but it didn't pass the safety check for the world (too heavy to run smoothly). Want a simpler version?" with "Make it simpler" and "Dismiss".
  - Worker lost: "My workshop dropped out for a moment. I'm picking up where I left off." (auto-retry, shown as building; see 9)
  - Conflict: see 5.6.
  - Rate or budget limit: "Your agent needs a breather. Try again in {n} seconds."

---

## 5. Direct manipulation

Builders can always edit by hand. Hand edits apply immediately (no preview step) and are undoable.

### 5.1 Gizmo

Appears on the selection when the Select tool is active and exactly one object, assembly or group is selected. Drawn in screen-constant size (about 120px across), always on top, never fogged.

| Mode | Key | Handles | Drag behaviour |
|---|---|---|---|
| **Move** (default) | G | Three arrows (X `--player-1` hue red-orange, Y up `--player-3` hue green, Z `--player-5` hue blue), three small plane squares, and a ground disc under the object | Arrow: along the axis. Plane square: in that plane. Ground disc or dragging the object's body: slides along the terrain and other surfaces, staying upright ("drop on surface") |
| **Rotate** | R | One horizontal ring (yaw) by default; two more rings appear when "Free rotate" is on in the inspector | Ring: rotate around the axis. A pie wedge and a degree readout show the angle |
| **Scale** | X (not S, which walks backward) | One uniform handle at the top corner; three axis cubes when "Stretch" is on | Uniform by default. Limits: 0.1x to 10x of original size; the handle turns `--status-warning` and stops at the limit |

- Axis colours are fixed for everyone and each handle carries a letter (X, Y, Z) so axes do not rely on colour.
- While dragging: the HUD fades to 40% opacity except the readout; a readout pill follows the cursor ("2.5 m", "45°", "1.5x"); the object casts a blob shadow to the ground and shows a thin drop line when lifted.
- Typing a number during a drag sets the value exactly (the readout becomes an input; this is the **type** context for its duration; Enter confirms, Escape cancels).
- Escape or right-click during a drag cancels and restores. Releasing commits and creates one undo step.
- Touch: one finger on a handle drags it; two-finger twist on the object rotates (yaw), pinch scales. A floating mini-toolbar above the object offers Move, Rotate, Scale, "More".
- Keyboard: with an object selected in **walk**, arrow keys are still movement. Hold **Alt**: Alt+arrows nudge by one snap step on the ground plane, Alt+PageUp/PageDown raise or lower, Alt+Q/E rotate by one angle step, Alt+plus/minus scale by 10%. Each nudge is announced ("East tower moved 0.5 m north").

### 5.2 Quick actions

A small glass bar floats above the selection (and is the long-press menu on touch). Icons with tooltips and shortcuts:

| Action | Key | Behaviour | Feedback |
|---|---|---|---|
| Duplicate | Ctrl+D | Copy appears offset 1 snap step to the right, already selected and in Move mode. Alt+drag on a move handle also duplicates. | Toast-free; feed row "{name} duplicated "Pine"" |
| Delete | Delete or Backspace | Immediate, no confirm, for up to 20 objects. More than 20 or an assembly someone else made: confirm dialog "Delete the castle and its 34 parts?" with "Delete castle" (danger) and "Keep it". | Object breaks into blocks and fades. Toast "Deleted East tower." with "Undo" for 8 s |
| Material | M | Popover with 12 swatches from the world palette (10.3): Stone, Wood, Dark wood, Roof red, Roof blue, Grass, Sand, Snow, Ice, Metal, Gold, Lava-glow, plus "Original". Hover previews live; click applies. A second row offers finish: "Matte" (default), "Shiny", "Glowing". | One undo step |
| Ask agent | Enter | Focuses the prompt bar with this object as a chip | |
| Inspector | I | Opens the inspector sheet (5.5) | |
| More | | "Rename", "Lock" (others can't move it; shows a small padlock), "Hide while building", "Select same kind", "Group" / "Ungroup", "Bring to me", "Copy link to this object" | |

### 5.3 Snapping

A snap control sits in the tools group: a magnet icon button (toggle, **N**) with a caret for options.

- **Grid**: 0.5 m (default), choices 0.25, 0.5, 1, 2 m, "Off". While moving with grid snap on, a faint dotted grid patch (6 x 6 cells) is drawn on the ground around the object, in cream at 25% opacity.
- **Angle**: 15° (default), 5°, 45°, 90°, "Off".
- **Surface**: on by default. Objects rest on terrain and on top of other objects; the contact face flashes once.
- **Edges**: on by default. When a bounding edge or centre comes within 0.3 m of another object's edge or centre, it snaps and a gold guide line with small end ticks appears between them; a soft tick sound plays (at most 8 per second).
- Hold **Ctrl** while dragging to temporarily invert snapping (off if on, on if off).

### 5.4 Undo and redo

- Buttons bottom right; **Ctrl+Z**, **Ctrl+Shift+Z** (also Ctrl+Y). Not active in **type** context.
- **Undo is per person.** It reverts your own most recent action: a hand edit, or an applied agent job (the whole job is one step). It never reverts someone else's work.
- Tooltip names the step: "Undo: move East tower", "Redo: add drawbridge".
- If your step can no longer be cleanly undone because someone changed the same object since, the button shows a warning dot and pressing it opens the conflict chooser (5.6) with "Your undo" versus "{name}'s later change".
- The stack holds 50 steps per person per session. Older changes are reachable through History (7.3).
- Empty stack: buttons are `aria-disabled` with tooltip "Nothing to undo".

### 5.5 Object inspector

Sheet on the right (`--panel-width`; bottom sheet in compact), title is the object name. Opens with **I**, from quick actions, or by double-clicking a chip. Stays open while selecting other objects (content swaps).

| Section | Content |
|---|---|
| Header | Editable **name** (text field, max 40 chars; placeholder "Name this"), type icon, small rotating thumbnail. Lock toggle. |
| Made by | "**Creator**: {swatch} Priya's agent, from "a tall tower with a red roof"" (the prompt is shown only to its author; others see "Priya's agent"). Provenance badge: "Local" or "Cloud" (see 9.3). "**Last edited by**: {swatch} Jonas, 2 minutes ago (moved)". |
| Transform | Position X Y Z (m), rotation (°), scale: numeric fields with steppers, snap-aware. "Reset size", "Drop to ground". Switches "Free rotate", "Stretch". |
| Look | Material swatches and finish (same as 5.2). "Cast shadow" switch. |
| Behaviours | List of behaviour chips attached to the object, each with an icon and a plain sentence: "Opens when a player comes close", "Rideable: 1 rider", "Gives 10 points when collected", "Moves back and forth, 4 m". Each row: on/off switch, "Edit" (opens a small form of that behaviour's parameters: sliders and pickers, never code), remove. Button "Add behaviour" opens a list of the SDK's catalogue grouped "Moves", "Reacts", "Scores", "Carries players". A field "Or describe it: "make it open when someone says the password"" sends to the agent with this object as the target. |
| History | Reverse-chronological list for this object, max 20 rows then "Show all in History": swatch, "{who} {did what}", relative time, and "Restore this state" on each row (creates a new step; nothing is destroyed). |
| Footer | "Duplicate", "Delete {name}" (danger, quiet style until hover). |

For a multi-selection the inspector shows "{n} things selected", shared fields (mixed values show "Mixed"), and "Group".

Players (non-builders) can open a read-only inspector by clicking an object in Build mode: name, creator, behaviours as sentences.

### 5.6 Conflict resolution

Conflicts happen when two changes touch the same object property in ways that cannot both hold (two materials, two positions from the same starting revision, edit versus delete). The room accepts the first and asks the second author to choose. Only the people involved see the chooser; nobody is blocked from walking or building elsewhere.

**Chooser: two versions.** A card anchored to the object (glass-strong, 320px; in compact a bottom sheet), `role="dialog"`, `aria-label="Choose a version of {object}"`, not modal for the world (Escape picks nothing and parks it):

```
Two changes to East tower's roof
+-------------------------+  +-------------------------+
| [#] Roof blue           |  | [#] Roof red            |
| (o) Jonas, just now     |  | (*) You, just now       |
|        [ Use this ]     |  |        [ Use this ]     |
+-------------------------+  +-------------------------+
            [ Keep both as a copy ]      Ask later
```

- Two option tiles side by side (stacked in compact). Each: a **colour swatch** 40px of the value itself (for materials and colours the literal colour; for transforms or shape changes a small rendered thumbnail of that version), the value in words, and the **author** with their player swatch and name. Hovering or focusing a tile previews that version on the object in the scene (a quick cross-fade); the other author's avatar is also highlighted.
- "Use this" on each tile (the tile itself is also clickable). Picking applies that version for everyone, creates one undo step for the picker, and tells the other author by toast: "{name} chose the red roof for East tower." with "See it".
- "Keep both as a copy": duplicates the object next to itself with the other version. Offered only when the object is not part of a fixed assembly.
- "Ask later": parks the conflict. The object keeps the first-accepted version and shows a small two-tone diamond badge; the feed pins "East tower has two versions" for both authors.
- If both authors have the chooser open, the first pick wins and the other's card updates to the result with "Jonas picked roof blue." and "OK, close" / "Change it back" (which is simply a new edit).
- More than two competing versions: tiles scroll horizontally; same rules.

**Deleted target: retarget offer.** When a job or prompt targets something that was deleted (or moved far away) meanwhile:

- Agent job in progress: the job pauses in state needs-input. Card: "East tower was deleted by Jonas while I was working." Buttons: "Use the nearest tower instead" (only if a similar object exists within 30 m; it gets the candidate highlight and the label "West tower, 12 m away"), "Pick a new target" (activates Select; next click retargets), "Bring it back" (restores the deleted object from history, then continues; shown if the user may undo it or is the owner), "Cancel job".
- Chip in the prompt bar whose target disappears before sending: the chip turns dashed and grey with a strike-through label and tooltip "This was deleted. Pick something else."; sending is blocked with the inline note "One of your targets is gone." until it is removed or replaced.
- Hand edit on an object that someone deletes mid-drag: the drag ends, the object fades out, toast "Jonas deleted that while you were moving it." with "Bring it back".

---

## 6. Play mode

Play mode runs the world's game rules. The world is the same world; nothing is copied.

### 6.1 Build to Play and back

- Anyone can switch **their own view** between Build and Play at any time using the mode switch (B / P). In Play view the building HUD (tools, undo, prompt bar's My agent tab default, gizmos, selections, work areas, ghosts) is hidden and behaviours run for that player (doors open, mounts work).
- A **round** is a shared event (6.2). Starting a round moves everybody into Play.
- **Transition, Build → Play** (`--duration-scene`): tools slide out to the right, the feed fades, the prompt bar collapses to the chat pill, the mode switch segment slides to **Play** and turns gold, a soft gold vignette sweeps once across the screen edges, the camera pulls in from the build distance (8 m) to the play distance (4.5 m), the play jingle sounds. Reduced motion: 120 ms cross-fade of HUD groups, no camera move, no vignette.
- **Play → Build**: reverse, teal instead of gold. If a round is running you get a confirm popover on the switch: "Leave the round? You'll stop scoring." with "Leave round" and "Keep playing" (unless host lock is on; then the Build segment is disabled with tooltip "{host} locked the round. Building is paused until it ends.").
- Players (role) see the Build segment disabled at all times (0.3).
- Worlds with no game rules: Play still works as "just walk around and use things". The round button reads "Start a round" and opens a hint: "This world has no rules yet. Ask your agent: "make this a race to the tower"."

### 6.2 Round start

**Round panel**: in Play view, builders and the owner see a gold button under the mode switch: "Start round". It opens a popover (`--surface-solid`, 320px):

- Game name and a one-line rule summary from the world's rules: "Race: first to the frozen lake wins."
- "Who's in": list of people with ready state (swatch, name, "Ready" check or "Not ready"). Each person toggles their own with the button "I'm ready" (or key **R** in Play).
- Options when the rules define them: "Round length" (2, 5, 10 minutes), "Teams" (Off, 2 teams: auto-split by join order; drag swatches between "Sun team" and "Moon team").
- **Host lock** (switch; owner and the person who starts the round): "Lock building during the round". Helper: "Nobody can switch to Build until the round ends." Default on for worlds with scoring.
- Primary "Start round" (starter becomes **host**, shown with a small pennant on their participant circle). Enabled with at least 1 ready player; if some are not ready the button reads "Start with {n} ready" and the rest become spectators for that round.

Non-hosts see, top centre: "{host} is setting up a round" with "I'm ready" / "Sit this one out".

On start, everyone is moved to their spawn (fade through gold for 200 ms; reduced motion: cut) and their view switches to Play.

### 6.3 Countdown

- Centre of screen, `--z-system`, no panel behind: numerals "3", "2", "1", then "Go" in `--font-display` bold, `--text-hero`, cream with `--text-shadow-world` and a 4px dusk outline. Each numeral scales from 1.4 to 1 with `--ease-snap` over 300 ms and fades in the last 200 ms of its second; a tick sound per number and a brighter chord on "Go".
- Movement is frozen until "Go" (avatars can look around). Above the numerals: the objective line (6.4).
- Reduced motion: numerals change without scaling. Screen readers: one `aria-live="assertive"` announcement, "Round starts in 3", then "Go".
- Late joiners during a round: they spectate with "A round is running. You're in the next one."

### 6.4 Objectives

- **Objective banner**: top centre (replaces the mode switch's position; the switch shrinks to an icon at top left of the banner), glass pill: icon, sentence, progress. Examples: "Reach the frozen lake", "Hide the chests: 2 of 3 hidden", "Tag everyone before the bell: 1 left".
- **Timer**: right end of the banner, `--font-mono`, "2:34". Under 10 s it turns `--status-warning`, pulses once per second and gets a tick sound; it also shows a clock icon so the urgency is not colour-only.
- **World markers**: the current goal has a gold beam and a diamond marker with distance ("84 m"); off screen it becomes an edge arrow (3.7). Collectibles bob and glint (static under reduced motion, with a gold outline instead).
- New objective or change: the banner flips (reduced motion: cross-fade), plus `aria-live="polite"`.
- Personal prompts (tagged, eliminated, carrying the flag) appear as a second, smaller pill under the banner: "You're it", "You have the flag. Bring it home."

### 6.5 Scoreboard

- **Mini scoreboard**: top right in Play (replaces Share/mute/settings, which move into the menu): up to 4 rows: rank, swatch with shape, name, score. The local player's row is always shown and outlined in their colour. Updates animate position changes (`--duration-base`; reduced motion: instant).
- **Full scoreboard**: hold **Tab** (keyboard), tap the mini scoreboard (touch). Centre panel, glass-strong, max 480px: all players, columns by rules ("Points", "Laps", "Time"), teams grouped with team totals. While held, the pointer stays locked. Because Tab is used here, in Play the canvas `keydown` handler calls `preventDefault` on Tab; keyboard users reach the HUD with **F6** instead (11.3), and this is stated in the controls overlay.
- Score change feedback: "+10" floats from the place it was earned to the mini scoreboard in the player's colour.

### 6.6 Results

When the round ends ("Time's up", or a win condition): a freeze of 600 ms with a horn, then the **results panel** rises from the bottom (paper surface, max 560px wide, `--radius-xl`, `role="dialog"`, focus moves to "Play again"). The world stays visible; the camera orbits the winner (static framing under reduced motion). Pointer lock is released.

- Headline in `--font-display` `--text-3xl`: "{name} wins" / "Sun team wins" / "It's a tie" / "Time's up". For the local player specifically: "You win" or "So close. {name} got there first."
- Podium strip: top three avatars rendered on three blocks of different heights in their colours, with names and scores; confetti in the eight player colours falls for 2 s (none under reduced motion; instead the winner's block gets a gold outline).
- Full ranking table below (rank, swatch, name, score, a highlight stat chosen by rules: "Fastest lap 0:42").
- Buttons: "Play again" (primary; this is **rematch**), "Back to building" (quiet; switches everyone who presses it to Build), "Change the rules" (quiet; goes to Build with the prompt bar prefilled "Change the game so that…").
- **Rematch**: pressing "Play again" marks you ready. The button becomes "Waiting for others… 2 of 4" with swatches filling in. When the host presses it, or when everyone is ready, a 3 s countdown starts with the same settings. The host also sees "Start now".
- If the host leaves, the next builder in join order becomes host; toast "You're the host now."
- **Return to build**: host's "End round for everyone" (in the round popover during a round) or everyone leaving results returns the world to its pre-round state: round-only changes (moved chests, opened doors, scores) are reset; the toast says "Round over. The world is back as you built it."

### 6.7 Host lock

- Indicator while on: a small padlock on the Build segment and in the banner tooltip: "Building is locked for this round."
- Jobs that were running when the lock began continue to "Ready to review" but cannot be applied until the round ends; their feed rows say "Waiting for the round to end".
- The owner can always unlock from the round popover ("Unlock building").

### 6.8 Ride and mount prompts

- When within 2.5 m of a rideable thing and looking roughly at it, a world-anchored prompt appears above it: a key cap plus words: "[E] Ride the dragon", "[E] Drive the cart", "[E] Sit" (touch: the Use button changes its icon to a saddle and its label to "Ride"). The rideable gets the hover outline.
- If occupied: "Priya is riding" with her swatch (no key). If it has a free passenger seat: "[E] Hop on behind Priya".
- Mounting: avatar hops on (300 ms), camera pulls back to the mount's distance (dragon 9 m, cart 6 m). A small mount bar appears bottom centre: mount name, "[E] Get off", and mount-specific keys ("[Space] Flap", "[Shift] Dive").
- Dismount places the avatar on the nearest free ground. If there is none (mid-air): "[E] Jump off" and the avatar falls with a glide.
- Build mode shows the same prompt with "(Play to ride)" in `--text-secondary` and does nothing.

### 6.9 Interaction prompts

One system for everything usable: doors, levers, chests, pickups, signs, buttons.

- Anatomy: glass pill anchored 0.4 m above the object: key cap (`[E]`, or a hand icon on touch, or the gamepad glyph) + verb phrase from the behaviour: "Open", "Pull the lever", "Pick up the key", "Read". Max 24 characters.
- Only the single best candidate shows a prompt (nearest to the reticle within 2.5 m and 35° of view). Others in range show a small cream dot.
- Hold interactions: "Hold [E] to light the beacon"; a ring fills around the key cap over the hold time.
- Blocked: prompt in `--text-secondary` with a reason: "Locked. Needs the brass key."
- Feedback on use: the object reacts within 100 ms (squash, sound), then the prompt hides for 500 ms.

### 6.10 Touch controls

Shown when `(pointer: coarse)` or after the first touch event; hidden again after keyboard or mouse input. `--z-touch-controls`. All are `aria-hidden` from screen readers when equivalent buttons exist in the HUD; the two action buttons are real buttons with names.

| Control | Position and size | Behaviour |
|---|---|---|
| **Virtual stick** | Left half, lower third. Floating: appears where the left thumb lands (inside a zone 45% wide, bottom 55% of the screen). Base 112px, knob 52px, glass-light with a cream ring. | Drag vector = move direction and speed. Past 85% radius = run. Releases to centre. Dead zone 12%. If "Left-handed touch layout" is on, mirror everything. |
| **Camera drag** | Anywhere on the right half that is not a button | One-finger drag looks (yaw and pitch), sensitivity from Settings. Two-finger pinch zooms in Build. |
| **Jump** | Bottom right, 24px from edges plus safe area; 64px circle (`--target-touch` minimum 56px) | Tap to jump; hold for higher jump when the rules allow. Icon: up chevron. Name "Jump". |
| **Use** | Left of and slightly above Jump, 56px | Appears enabled only when an interaction is available; icon and visible label change with the prompt ("Open", "Ride"). Name follows the label. |
| **Chat** | Top right pill | Opens Team chat (keyboard appears; stick hides). |
| Mount keys | Extra 56px buttons stacked above Jump when mounted | "Flap", "Dive" etc. |

- Buttons are `--surface-glass-light` with a 2px cream ring at 60% opacity, icon in cream; pressed state fills with the player's colour.
- In Build on touch: the stick and camera drag behave the same; Jump stays; Use is replaced by the tools row. Tapping the world selects; the stick zone does not select.
- Compact portrait: conversation pill sits between the stick zone and the buttons. Landscape (short): the pill moves to the top centre so thumbs are free.
- Haptics: 10 ms vibration on jump and on interaction where `navigator.vibrate` exists and Reduce motion is off.

---

## 7. Save, history, share, publish

### 7.1 Saving model in the UI

The world saves itself after every accepted change. There is no Save button. Users meet four ideas, and the UI always uses these words:

| Word | Meaning |
|---|---|
| **Revision** | Every committed change, numbered. Automatic. |
| **Named save** | A revision the user labelled, so it is easy to find and never pruned. |
| **Fork** | A new, independent world that starts as a copy of one revision of *your* world (or one you can build in). |
| **Remix** | A fork of *someone else's published* game. Credits the original. |

### 7.2 Saved indicator and named saves

- Indicator: section 3.2.
- **Named save**: menu → "Save a named version…" or Ctrl+S. A small popover under the identity group: text field "Name this moment" (placeholder suggests one from recent activity: "After the drawbridge"), primary "Save version". Toast: "Saved as "After the drawbridge"." Named saves appear with a gold pennant in History and in the feed.
- Automatic named saves: before any restore, before each round with host lock ("Before round 3"), and before a publish ("Published 12 Dec").

### 7.3 Version history

Sheet from the right, wider (`--panel-width-wide`); in compact a full-height sheet. Title "History". Opens from the saved indicator or the menu.

- Filter chips at the top: "All", "Named", "Mine", "Agents".
- A vertical timeline, newest first, grouped by day ("Today", "Yesterday", "12 Dec"). Each **version row**:
  - **Thumbnail** 96 x 60px, `--radius-xs` (auto-rendered from a fixed bird's-eye corner at commit time; a second thumbnail from the author's camera is used when available).
  - Title: the named save's name, or an automatic summary: "Added a drawbridge", "Moved 3 things", "Round 2 results reset".
  - **Authors**: swatches and names: "Maya's agent", "Jonas", or "Maya, Jonas +1" for merged groups.
  - Relative time and "Revision 42" in `--font-mono` `--text-xs`.
  - A gold pennant if named; a globe if this revision was published; a branch icon if a fork was taken here.
  - Consecutive small revisions by the same author within 2 minutes are collapsed into one row with a count ("6 small changes") that expands.
- Selecting a row (click, or arrow keys + Enter; the list is a `listbox`) reveals its actions inline: "Visit", **Compare**, "Restore", **Fork World**, "Name it" / "Rename".
- Empty state: "Nothing here yet. Every change you make shows up in History."
- Long history: virtualised list; "Load older" at the end.

### 7.4 Visit an earlier version

"Visit" loads that revision **for you only**, read-only, in place.

- A banner replaces the mode switch at top centre (glass-strong, `--status-info` left edge): "You're visiting "{name or summary}" from {date}. Nothing you do here changes the world." Buttons: "Restore this version", **Fork World**, "Back to now" (primary).
- The saved indicator reads "Viewing {name}". Tools, undo, and the My agent input are hidden; walking, flying and the inspector (read-only) work. Others see a clock badge on your participant circle and your avatar turns into a translucent "echo" in your colour with the label "{name} (visiting the past)".
- A scrubber sits above the banner on wide screens: small ticks for revisions, pennants for named saves; dragging moves through versions (thumbnails preview on hover; the world reloads on release).
- Escape or "Back to now" returns to the live world at the same avatar position if it is still valid ground, otherwise at spawn.

### 7.5 Restore, Fork World, Compare

- **Restore as a new revision.** Restore never deletes history. Confirm dialog: title "Restore "{name}"?", body "The world will look like it did then. Everything since stays in History, so you can come back.", if others are present: "This changes the world for everyone here ({n} people).", buttons "Restore version" (primary) and "Not now". Owner only; builders see "Ask {owner} to restore" (sends a request toast to the owner with "Restore" / "Not now"). After restore: everyone sees a 400 ms soft white flash (reduced motion: none) and a feed row "Maya restored "After the drawbridge"" with "Undo" for the restorer. The new revision's title is "Restored "After the drawbridge"".
- **Fork World.** Available from the menu (forks the current revision), from a version row, and from the visiting banner. Dialog: title "Fork World", field "Name" prefilled "{world name} (fork)", line "Starts as a copy of {this version}. Changes in one won't affect the other.", checkbox "Invite the people who are here now" (default off), buttons "Fork World" (primary) and "Cancel". On success: toast in the original "Fork created." with "Go there", and the forker is taken to the new world. The original's History shows a branch icon on that row.
- **Compare.** Picks two versions (the selected row versus "now" by default; a second row can be chosen with "Compare with…"). Opens **compare view**, full screen, for you only:
  - Default mode "Side by side": two synchronised views with one shared camera (moving one moves the other), each with a caption bar: name, date, authors. Divider draggable; in compact the modes below replace it.
  - Mode "Swipe": one view with a vertical handle; left of the handle is the older version.
  - Mode "Highlight changes": the newer version with overlays: added objects outlined `--status-success` with a plus tag, removed ones as red-outlined ghosts with a minus tag, changed ones outlined `--status-warning` with a tilde tag. Tags carry the symbols so the coding is not colour-only.
  - A change list on the right (collapsible): "Added (4)", "Removed (1)", "Changed (7)", each item clickable to frame it, with its author swatch.
  - Top bar: "Comparing {A} with {B}", mode buttons, "Restore {A}", **Fork World**, "Close".
  - The same view is used for comparing a fork or remix against its parent ("Compare with original").

### 7.6 Share and Publish

**Share popover** (from the Share button; 360px; bottom sheet in compact). Sharing means inviting people into *this* live world.

- Title "Invite friends".
- Link field (read-only, `--font-mono`) with button "Copy link" → changes to "Copied" with a check for 2 s; `aria-live` announcement "Invite link copied".
- "People who join can": radio "Build" (default), "Play", "Watch". Changing it changes the link.
- On devices with the Web Share API: button "Share…" opening the system sheet with title "Build Party", text "Come build {world name} with me".
- QR code toggle "Show code" (for the friend sitting next to you).
- List "In this world" with roles (same as the People popover).
- Footer link: "Want everyone to find it? **Publish**" (owner only).
- The share preview image is `og-image.png` until a world thumbnail exists, then the thumbnail with the logo lockup in the corner.

**Publish dialog** (owner; menu → **Publish**). 560px. Publishing releases a *snapshot* (the current revision) as a game others can play; later building does not change the published game until "Update published game" is pressed.

1. Preview card as it will appear in the gallery (7.7), with "Change thumbnail" (pick from 4 auto shots or "Use my current view").
2. "Title" (max 40), "What's it about?" (max 140, placeholder "A one-line pitch. What do you do in this game?"), "Players" (auto from rules: "2 to 8").
3. **Who can play** (`radiogroup`, three tiles with icon, title, helper):
   - "Private": "Only people you invite."
   - "Link-only": "Anyone with the link. Not listed in Discover."
   - "Public": "Listed in Discover. Anyone can find and play it."
4. **Remixing** (separate switch, independent of visibility; disabled with explanation when Private): "Let others **Remix** this" with helper "They get their own copy to change. Yours stays as it is, and they credit you." Default off.
5. Checks list (automatic, each with a state icon and word): "Has a title", "Plays without errors (quick test)", "Loads in under 10 seconds on a phone", "Content check". A failing check blocks Public with a plain reason and a "Fix" link where possible; Private and Link-only are never blocked.
6. Buttons: **Publish** (primary; reads "Update published game" after the first time), "Cancel". After publishing: the dialog shows "It's live." with the link, "Copy link", "See it in Discover" (public only), and "Unpublish" as a quiet danger link.

Published state indicator: a globe (public), link (link-only) or padlock (private) icon next to the world name, tooltip "Public game. Published from revision 42. You've made changes since." with "Update".

### 7.7 Gallery cards

Used in Discover, on Home and on creator pages. A card is an `article`.

- **Thumbnail** 16:10, `--radius-lg` top corners; on hover (wide) or when centred (touch), a 3 s silent orbit preview plays (not under reduced motion or data saver).
- Badge on the thumbnail, bottom left: green dot + "{n} playing" when live players exist.
- **Title** (`--font-display` `--text-lg`, one line), then "by {creator}" (link to their page) and, if it is a remix, "remixed from {parent title}" (link).
- **Player count**: icon + "2 to 8 players". Remix count: "remixed {n} times" when over 0.
- Buttons: **Play** (primary, small) and **Remix** (quiet, small; hidden when remixing is off). The thumbnail and title also link to Play.
- **Play** on a public game: opens the join step (section 2) in the role Player, into a fresh or joinable session; a "Play with friends" link is offered in the Share popover there.
- **Remix**: dialog "Remix "{title}"": "You'll get your own copy to change. {creator} is credited.", name field prefilled "{title} remix", primary **Remix**. Then you enter your copy in Build as owner.
- Card accessible name: "{title} by {creator}. {n} playing now. {players}." Buttons are separate stops named "Play {title}", "Remix {title}".
- States: skeleton while loading; "No longer available" card (greyed thumbnail) when unpublished.

### 7.8 Lineage tree

Where a world came from and what grew out of it. Opened from History ("Family tree" tab), from a gallery card's "remixed from" line, and from Behind the world (9.2).

- Layout: a horizontal tree, left (oldest) to right. Each node is a mini card (120 x 96px): thumbnail, title, creator swatch and name. Connectors are 2px rounded elbows in `--border-strong`; fork edges are solid, remix edges are dashed and labelled "Remix".
- The current world's node has a gold outline and the label "You are here". Ancestors are always shown in full back to the root; siblings and descendants collapse to "+{n} more" nodes that expand.
- Private or deleted ancestors appear as a locked node "Private world" without thumbnail (the chain is never broken).
- Each node: click opens a popover with date, revision forked from, "Open" (if allowed), **Compare** with this world, **Remix** (if allowed).
- Compact: the tree becomes a vertical indented list with the same nodes and connectors.
- Accessibility: `role="tree"` with `treeitem`s; arrow keys move, Enter opens the popover; each item is named "{title} by {creator}, {relation}" where relation is "original", "parent", "this world", "remix", "fork".

---

## 8. Alternatives

When a prompt asks for options ("give me three castles", "show me a few bridges"), or when the user presses "Show me options" on a job card's Adjust state, the agent builds 2 to 4 variants and presents them for choosing. Default is three.

### 8.1 Presenting

- While building: one feed row "Your agent · Building 3 castles to choose from · 1 of 3 ready". Variants appear as they finish.
- **Tray**: a card docked above the prompt bar (glass-strong, max `--prompt-max-width`; in compact a bottom sheet at 40%): title "Pick a castle", then one tile per variant in a row.
  - Tile: **thumbnail** 4:3 (rendered from the same three-quarter angle and the same lighting for all, on the actual site), label "A", "B", "C" plus a two or three word name by the agent ("Tall and thin", "Wide with a moat", "Ruined"), and one fact ("1,240 triangles").
  - Loading tile: faceted skeleton with "Building…". Failed tile: "This one didn't work out" with "Try another".
  - `role="radiogroup"`, `aria-label="Castle options"`; arrow keys move, Enter chooses.
- In the world: by default only the focused variant is shown **in place** as a ghost at the target; focusing another tile (hover, arrow keys, or keys **1 2 3**) swaps the ghost with a 200 ms cross-fade. This is the quick compare.

### 8.2 Walk through isolated previews

Button on the tray: "Walk through them". This opens the **showroom**: for you only, the world fades behind a dusk fog wall at 25 m and the variants are placed side by side on plinths (or at full size in a row, spaced by their width plus 6 m) on a neutral cream ground under the world's current lighting. Each has a floating letter sign and its name.

- You walk (or fly) between them as usual; collisions work, behaviours do not run. The one you stand closest to becomes the focused tile.
- A top-centre banner: "Showroom: 3 castles. Only you see this." with "Back to the world".
- Button on each sign and on the tray: "See it in place" (leaves the showroom with that variant as the in-place ghost).
- Collaborators see your avatar as an echo with the label "{name} is choosing a castle"; a builder can press "Join {name}'s showroom" on that label to walk it together (both see each other normally inside).
- Reduced motion: the transition is a 120 ms fade; no fog animation.

### 8.3 Choosing

- Tray buttons, in this order: **Apply** (primary; label "Apply A" naming the focused variant) · **Adjust** (prompt prefilled with that variant as the target chip: "Castle A") · **Cancel** ("Discard all"; asks nothing, toast with "Undo").
- "Mix them": a quiet link that focuses the prompt with all variants as chips and placeholder "Take the towers from A and the gate from C…".
- After **Apply**, the chosen variant solidifies in place. Toast: "Castle A added. B and C are saved for later." with "Undo".

### 8.4 Keeping the others

- Unchosen variants go to the user's **Shelf**: a drawer opened from the tools group (icon: stacked blocks, label "Shelf", badge with count). It lists kept pieces as tiles (thumbnail, name, "from "three castles", today").
- From the shelf a piece can be dragged into the world (it becomes a ghost with **Apply / Adjust / Cancel**), given to a collaborator ("Send to Jonas"), or removed. Shelf items are per user per world and are kept for 30 days; a named save pins them.
- A switch on the tray, "Keep the others" (default on), controls whether unchosen variants go to the shelf.
- Swapping later: selecting an applied object that came from an alternatives set shows "Swap" in its quick actions, which reopens the tray with its siblings.

---

## 9. Behind the world

A collapsible panel that shows how the world is being made: for the curious and for debugging. It is honest and readable, never a raw log dump, and it is the only place where technical words and ids appear.

### 9.1 Access and frame

- Opens from the menu (**Behind the world**), from the Progress tab's footer link, from "Details" on any failed job, or with **Ctrl+`**.
- Wide: docks on the right at `--panel-width-wide`, `--surface-solid` (opaque, for reading), `--shadow-3`. The world stays live and resizes its safe area, it is not covered by a scrim. Medium: overlays at the same width. Compact: full-height sheet.
- **Collapsible in two ways**: (1) the whole panel collapses to a 36px vertical rail on the right edge showing three status dots (room, sandbox, saves) and the label "Behind the world" rotated; click or Enter expands. (2) Each section is a disclosure (`button[aria-expanded]`), state remembered per user.
- Header: title "Behind the world", a **provenance badge** for the whole session (9.3), a "Copy report" button (copies a plain-text summary for bug reports; never includes other people's private prompts), collapse and close buttons.
- Typography: section titles `--font-display` `--text-md`; values `--font-mono` `--text-sm`; ids are truncated in the middle ("rev_8f2c…a91") with a copy button on hover or focus.
- Visible to builders and owners. Players and spectators see only sections World and Lineage.

### 9.2 Sections

| # | Section | Shows | Details |
|---|---|---|---|
| 1 | **World** | **World revision**: "Revision 42" and its id; manifest size ("184 objects, 2.1 MB"); head commit time; saved state (same vocabulary as 3.2) | A sparkline of revisions over the last hour. Link "Open History". |
| 2 | **Builders** | **Active builders**: one row per connected person: swatch, name, role, connection quality (3 bars + "42 ms"), what they hold ("Selecting East tower", "Agent job running"), and their agent's state | Row for the local user is first. Disconnected-but-reserved people show "Reconnecting… 12 s". |
| 3 | **Agent tasks** | Every job in the session as an expandable row: owner swatch, title, state (4.8 vocabulary), **provider**, started time, duration | Expanded: the step list (9.4), proposals with their reads and writes as plain sentences ("Reads: terrain near the moat. Writes: 3 new objects."), validation result, and "Retry" / "Cancel" where allowed. Other people's prompt text is replaced by "Private prompt". |
| 4 | **Sandbox** | **Sandbox state**: one card per worker sandbox: name, state pill, uptime, current job, CPU and memory as two small bars | States: "Starting", "Ready", "Running", "Checkpointing", "Recovering", "Stopped". Each with icon and word (11.5). |
| 5 | **Providers** | **Provider** in use for each role: "Planning: Claude (cloud)", "Geometry: procedural (local)", "Text-to-3D: Meshy (cloud)" or "not configured", "Storage: Archil (cloud)" or "local disk" | Each line carries its provenance badge. In local mode a single info line at the top: "Running in local mode. Agents use recorded answers and built-in shapes." |
| 6 | **Artifacts** | **Artifact thumbnails**: grid of 72px tiles for files produced this session (meshes, textures, behaviour graphs, manifests): thumbnail or type icon, name, size, badge | Click opens a preview popover: larger turntable thumbnail, triangle count, file path on the world disk, "made by job {id}", "used by {n} objects", "Show in world". |
| 7 | **Branches** | **Branch ancestry**: a compact vertical version of the lineage tree (7.8) at the storage level: checkpoints as dots on a line, branches as forks, the head marked "Now"; alternatives' showroom branches appear as short stubs | Hovering a dot shows revision, author, time. Link "Open family tree". |
| 8 | **Checkpoints** | **Checkpoint results**: table of recent checkpoints: time, revision, result pill ("Saved", "Skipped: nothing changed", "Failed: disk busy, retried"), duration, size | Failed rows expand to a plain explanation and "Try again now". |
| 9 | **Recovery** | **Worker recovery**: timeline of incidents: "14:02 Worker lost contact during "Forest". Restored from checkpoint 41 in 3.2 s. Job resumed at step 3 of 5." | Empty state: "No hiccups this session." While recovering, this section auto-expands and shows a progress line. |
| 10 | **Timings** | **Timings** for the last job and session averages: a horizontal stacked bar "Plan 1.2 s · Build 6.8 s · Check 0.4 s · Save 0.3 s", plus frame time ("16 ms, 60 fps"), room tick, and upload/download rates | Bars use a single hue ramp (violet light to dark) with direct text labels; no colour-only legend. Slow parts (over budget) get a warning icon and the word "slow". |
| 11 | **Validation** | **Validation failures**: list of rejected proposals or assets: time, job, rule in words ("Too many triangles: 48,200, limit 20,000", "Would overlap the spawn pad", "Behaviour used more steps than allowed"), and what happened next ("Agent retried with a simpler mesh", "Dropped") | Each has "Show where" (frames the location and shows the hatched placeholder) and, for the job owner, "Retry piece". Empty state: "Everything passed." |

Section order is fixed. Sections with a problem show a warning or danger dot on their header and float a one-line summary into the collapsed rail's tooltip.

### 9.3 Local and cloud provenance badges

Small pill badges, `--text-2xs` caps, with an icon and a word, used in this panel, on inspector "Made by" lines, and on artifacts.

| Badge | Icon | Colour token | Meaning | Tooltip |
|---|---|---|---|---|
| "Local" | laptop | `--badge-local` | Made or stored on this machine or the self-hosted server | "Made on this computer. Nothing was sent to a cloud service." |
| "Cloud" | cloud | `--badge-cloud` | Made by or stored with a remote provider | "Made with {provider}." |
| "Fixture" | puzzle piece | `--badge-fixture` | Recorded sample output used in local mode instead of a live model | "A recorded example, used because no AI provider is set up." |
| "Mixed" | half-and-half circle | both | An assembly with parts of different origin | "Some parts are local, some are from {provider}." |

Badges are outlined pills (1px border and text in the badge colour on `--surface-raised`); the icon differs per badge so they are distinguishable without colour. When the whole app runs in local mode, a persistent "Local mode" badge also sits in the menu header.

### 9.4 Job step list

Inside an expanded agent task: a vertical stepper. Each step: state icon, name in plain words, duration, and an optional detail line.

```
[done]    Understand the request          0.4 s
[done]    Plan: 1 bridge, 2 chains        0.8 s   cloud
[run ]    Build geometry (2 of 3)         4.1 s   local sandbox "worker-2"
[wait]    Check it fits and runs
[wait]    Save revision
```

Failed step: danger icon, the plain reason, a disclosure "Technical details" (error code, ids, last log lines in `--font-mono`, with "Copy").

---

## 10. World art direction

Tokens for everything in this section are in `tokens.css` under `--world-*`. The renderer reads them once at start and when the time of day changes.

### 10.1 Look in one paragraph

A toy-like diorama at golden hour. Everything is built from few, large, flat-shaded facets with crisp edges. Colour comes from vertex colours and light, not from textures. Light is warm and low, shadows are violet, distance dissolves into a peach haze. Shapes are chunky and slightly exaggerated (thick towers, fat tree crowns, big heads) so they read from far away and at phone size. Nothing is photoreal, nothing is glossy except water, ice and treasure.

### 10.2 Time of day

Sunset is the default for new worlds. The four rigs (values are also in `tokens.css`):

| | Dawn | Day | **Sunset (default)** | Night |
|---|---|---|---|---|
| Sky zenith | `#3B4C8C` | `#2F7FD8` | `#2A1B4E` | `#0E0B24` |
| Sky middle | `#E8A0A8` | `#7CC0F0` | `#B2476E` | `#1E1B4A` |
| Sky horizon | `#FFD9A8` | `#D8F0F8` | `#FFB05C` | `#3A2E6A` |
| Sun or moon disc | `#FFF0D0` | `#FFFBEA` | `#FFE7A8` | `#E8EEFF` |
| Key light colour | `#FFC89A` | `#FFF4DC` | `#FF9E5E` | `#A8B8FF` |
| Key light intensity | 0.95 | 1.3 | 1.15 | 0.55 |
| Key elevation / azimuth | 12° / 80° | 55° / 160° | 9° / 255° | 40° / 200° |
| Ambient sky / ground | `#8FA0D8` / `#D8A890` | `#A8D0F0` / `#C8D0A0` | `#7A5CA8` / `#C4705A` | `#2E3470` / `#2A2440` |
| Ambient intensity | 0.70 | 0.75 | 0.62 | 0.85 |
| Shadow tint / strength | `#5A5A9A` / 0.45 | `#3E5A9A` / 0.50 | `#4A2E6E` / 0.55 | `#0E0B24` / 0.40 |
| Fog colour | `#F2C4B8` | `#CFE8F4` | `#E98A6C` | `#241E4A` |
| Fog start / end (m) | 40 / 260 | 80 / 420 | 35 / 240 | 25 / 180 |
| Water shallow / deep | `#6CC8C0` / `#33508C` | `#38C0C8` / `#1F5FA8` | `#2FA8A8` / `#3A2E78` | `#1E4A78` / `#0E1238` |
| Foam / glint | `#FFF4E8` / `#FFE0C0` | `#FFFFFF` / `#FFFFFF` | `#FFE9D0` / `#FFC98A` | `#C8D4FF` / `#A8B8FF` |

Changing the time of day (by prompt or in world settings) blends all values over 4 s (instant under reduced motion). Night adds warm point lights at windows, lanterns and campfires (`#FFC24B`, range 6 m, max 16 lights, nearest first) and stars as 1px to 3px cream diamonds.

### 10.3 Terrain, water, sky, fog

**Terrain** (fixed albedos; identity does not change with the time of day):

| Surface | Token | Hex | Rule |
|---|---|---|---|
| Grass | `--world-grass` / `--world-grass-shade` | `#86C25A` / `#4E9A4A` | Default land. Facets vary between the two by slope and a low-frequency noise, in 3 discrete steps, never a smooth blend |
| Dry grass | `--world-grass-dry` | `#C9C05A` | Hill tops and paths' edges |
| Sand | `--world-sand` | `#F0D08A` | Within 1.2 m of water level |
| Dirt / path | `--world-dirt` | `#B07A4E` | Paths, village ground |
| Rock / cliff | `--world-rock`, `--world-rock-shade`, `--world-cliff` | `#9A8A9E`, `#6C5C78`, `#B58A72` | Slopes steeper than 40°. Purple-grey so it sits inside the sunset palette |
| Snow | `--world-snow` | `#F6F4FF` | Above the snow line or snowy worlds; never pure white |
| Ice | `--world-ice` | `#BFE9F5` | Frozen water |

- Terrain mesh: irregular triangles of 2 to 4 m, flat-shaded (per-face normals), vertex colours. Height changes are terraced slightly (quantised to 0.25 m with jitter) to give faceted hillsides. Island edges drop as rock cliffs into the water; under the island the mesh tapers like the logo's rock.
- **Water**: one flat plane with vertex-animated low-poly waves (amplitude 0.08 m, wavelength 6 m, period 4 s; amplitude 0 under reduced motion). Colour blends shallow to deep by depth over 3 m. Opacity 0.82. A 0.4 m foam band where water meets land, drawn as a hard-edged strip in `--world-water-foam` that breathes in width (static under reduced motion). The sun reflection is a column of 5 to 7 flat, horizontal glint bars in `--world-water-glint` under the sun's azimuth, exactly like the share image. No screen-space reflections, no refraction.
- **Sky**: a three-stop vertical gradient dome (zenith, middle at 12° elevation, horizon), a flat sun disc 6° across with a soft halo three times its radius, and 5 to 9 clouds as flat stretched low-poly lozenges in a tint 15% lighter than the sky behind them, drifting at 0.5 m/s. No skybox texture.
- **Fog**: linear, from fog start to fog end, in the fog colour, plus a height term: fog density doubles below 4 m above water so the far shoreline sits in haze. Distant layers therefore step from full colour to peach silhouettes: this is the "atmospheric depth" and it must be kept even on the "Smooth" quality level.

### 10.4 Lighting rig

- One directional key light (the sun) with the rig's colour, intensity, elevation and azimuth. Low sunset elevation gives long shadows: orient new worlds so that the main landmark is side-lit, not back-lit, from the spawn pad.
- Hemisphere ambient (sky colour from above, ground colour from below) at the rig's intensity. No ambient occlusion pass; instead, bake a simple vertex darkening (multiply by 0.85) into concave corners and the base of objects at generation time.
- Shadows: one cascaded shadow map (2 cascades, 1024px on "Smooth" off, on "Pretty" 2048px), hard-edged with a 1-texel soften. Shadow colour is the rig's shadow tint multiplied in at shadow strength: shadows are violet, never black or grey. Beyond the shadow distance (60 m) and on "Smooth", every object and avatar gets a blob shadow (soft ellipse, same tint).
- Rim: avatars and selected objects get a thin warm rim (fresnel, sun colour, 0.25) so they separate from terrain at dusk.
- Tone: ACES-like filmic curve, exposure 1.0, slight saturation boost 1.08. No bloom except on emissive "Glowing" materials and the sun disc (threshold high, radius small). No depth of field, no motion blur, no film grain.

### 10.5 Material style and silhouettes

**Materials**

- **Flat shading, vertex colours, no textures** for everything generated. One shared unlit-plus-lambert material covers most of the world, which also keeps draw calls low.
- **Gradients are allowed in exactly two forms**: (1) a vertical two-stop vertex-colour gradient on tall objects (base 12% darker than the top) to ground them; (2) the sky dome. No gradient maps, no noise textures.
- Each object uses at most 5 colours from the world palette plus one accent. Adjacent facets of the same surface may differ by up to 6% lightness so facets read; never by hue.
- Finishes: "Matte" (default, roughness 1), "Shiny" (roughness 0.35, flat-shaded specular: water, ice, metal, treasure), "Glowing" (emissive, intensity 1.5: lanterns, lava, magic).
- No outlines on world geometry (outlines are reserved for the selection language, 10.7).
- Budgets per generated object: props under 500 triangles, buildings under 3,000, a landmark (castle, dragon) under 12,000.

**Silhouette rules.** Test: fill the object black on white at 64px; it must still be recognisable.

| Subject | Rules |
|---|---|
| **Castle** | Built from 3 to 7 large volumes. Towers are thick (height at most 3.5 x width), slightly tapered, with cone or pyramid roofs in `--world-roof` (red) or `--world-roof-alt` (blue). Battlements are big: 3 to 5 merlons per wall face, each at least 0.8 m. One tower is clearly the tallest and carries a pennant. Walls `--world-stone` with `--world-stone-shade` on the shadow side. Windows are few, tall, arched, and glow gold at sunset and night. The gate is a dark arch at least a third of the wall height. Never symmetrical in all axes: offset one tower. |
| **Trees** | Three families, each recognisable in black: **pine** (2 or 3 stacked cones, each wider than the trunk by 4x), **round** (a faceted icosphere crown, 12 to 20 faces, slightly squashed), **diamond** (an octahedron crown, the autumn tree, in `--world-leaf-autumn`). Trunks are short and thick (a quarter to a third of total height), `--world-wood-dark`. Crowns have a lit side `--world-leaf-light` and a shade side `--world-leaf`. Heights 3 to 7 m, randomised ±20%, with a slight lean. Blossom variant: round crown in `--world-leaf-blossom`. Forests mix two families at most. |
| **Dragon** | Reads by four parts: wedge head with two horns, long S-curved neck, bat wings made of 3 flat panels each, and a tail ending in a diamond. Wingspan at least 1.6 x body length. Body colour is saturated and unlike terrain (default `--world-roof` red with a cream belly and gold horns); never green on grass. Eyes are two flat cream diamonds. The saddle is visible and in a contrasting colour when rideable. Idle: slow wing fold and breathing (none under reduced motion). |
| **Chests** | A chunky box 0.9 x 0.6 x 0.6 m with a half-cylinder lid of 6 facets. Wood `--world-wood` with two thick `--world-treasure` gold bands and a large square lock. Treasure chests glint (a 4-point flat star flashes every 3 s; static gold outline under reduced motion) and open with the lid snapping back and a short burst of gold diamonds. Locked chests show a padlock twice the normal lock size. |
| **Vehicles** | Toy proportions: body short and tall, wheels oversized (diameter about half the body height) with 8-sided rims, one dominant body colour from the roof colours or the driver's player colour, a visible seat or saddle point, and one exaggerated identifying feature (cart: a hay bale; boat: a single triangular sail; sled: curled runners; kart: a big spoiler). Boats sit high on the water. The front must be readable from above (a pointed or lighter front, darker rear). |

General: exaggerate the top third of any object (roofs, crowns, heads), keep bases wide, avoid thin parts under 0.15 m (railings become solid low walls; chains become 4 or 5 fat links).

### 10.6 Avatars

Avatars must be legible at 24px on screen, distinguishable from each other and from the world, and cheap (under 600 triangles).

- **Proportions**: total height 1.6 m. Body 1.05 m tall and 0.75 m wide, with the face on the upper front of the body (no separate neck); the "head" is the top 40% of the body. Two stubby feet (0.15 m), two mitten hands that float slightly off the body (no arms), so pointing is a hand moving out plus the pointing ray. The four body shapes (Bean, Block, Cone, Orb) share these bounds and the same collision capsule (radius 0.38 m, height 1.6 m).
- **How player colour is applied**: the whole body, hands and feet are the player's solid colour (`--player-N`), with the shade side facet 15% darker. This is the largest colour area on the avatar and is never patterned. The **face plate** is a cream rounded rectangle (`#FFF0DC`) with eyes in `--bp-ink`; it gives contrast on every body colour and shows which way the avatar faces. The player's **shape glyph** is embossed in `--player-N-on` on the back (0.3 m), so players are identifiable from behind and without colour.
- **Hats** sit on top and add 0.2 to 0.5 m; they use neutral or gold colours (2.2) and never the body colour of another player slot.
- **Outline and separation**: a 2px screen-space outline in `--bp-dusk-900` at 60% opacity around each avatar, plus the warm rim light, so that Mint or Sun on bright sand and Cocoa or Lagoon in shadow stay readable. The local player's avatar has no outline but shows a thin ring on the ground in their colour.
- **Name label**: section 3.7. Always above the hat, 0.25 m gap, billboarded, with the swatch and shape.
- **Animation**: idle bob (2 cm, 2 s), walk waddle (body tilts ±6°, feet alternate), run lean (12° forward), jump squash and stretch (±15%), land puff, wave (hand), point (hand extends, ray), typing ("…" bubble), agent working (a small violet spark orbits the head), sitting and riding poses. Under reduced motion: no idle bob, no squash and stretch, walk uses foot alternation only.
- **States**: echo (visiting the past or showroom): body at 45% opacity with a dotted outline. Spectators have no body; in follow mode a small eye icon appears on the followed player's label for the follower only. Disconnected (reserved 30 s): body desaturated, "zzz" above, label "{name} (reconnecting)".
- **Emotes** (number keys 5 to 8 in Play, or the reactions button): wave, cheer, laugh, thumbs up. Shown as animation plus a flat icon above the head for 2 s.

### 10.7 Selection, hover, ghost: the in-scene visual language

All overlays are drawn after the scene, unaffected by fog and tone mapping, in the UI palette. Each state differs by **line pattern and behaviour**, not only by colour.

| State | Outline | Fill | Motion | Extra |
|---|---|---|---|---|
| **Hover** | 2px solid white (`--selection-hover`) at 90% | none | fades in 80 ms | cursor changes; tooltip after 400 ms |
| **Selected by you** | 4px solid in your player colour with a 1px inner cream line | none | on select: outline scales from 106% to 100% (`--ease-snap`, 220 ms) | corner brackets on the bounding box; gizmo when applicable |
| **Selected by someone else** | 3px solid in their colour, no inner line | none | none | their swatch pinned to the top corner of the bounds |
| **Group** | each member as selected, plus one dashed (8 on, 6 off) box around all | none | none | count tag |
| **Candidate** (clarification) | 3px white dashed (6 on, 6 off) | none | dashes march at 12px/s; static with a doubled outline under reduced motion | numbered tag "1" "2" "3" |
| **Ghost preview** (pending job) | 3px dashed (10 on, 7 off) in `--selection-ghost` violet for yours, the owner's colour for others' | the mesh itself at 42% opacity, flat `--selection-ghost` tinted, no shadow, with slow diagonal scan lines | scan lines drift upward 20px/s; breathing opacity 38 to 46% over 2 s; both off under reduced motion | job card; not collidable |
| **Work area** | 3px dotted (2 on, 9 off, round caps) in the owner's colour, draped on terrain | owner's colour at 22% | dots march while the agent works; small cubes rise and fade inside | agent-at-work label |
| **Ground marker** | pennant on a pole in the owner's colour, 1.2 m tall | ring on the ground, 0.6 m radius, 25% fill | drops in with one bounce | optional direction arrow |
| **Pointing** | dotted ray (3 on, 9 off) from hand to hit point; ring at the hit | none | ring pulses once per second (static under reduced motion) | label after 800 ms |
| **Conflict** | 3px solid `--selection-conflict` alternating in 12px segments with the two authors' colours | none | none | two-tone diamond badge |
| **Locked** | 2px solid `--selection-locked` | none | none | padlock badge |
| **Failed piece placeholder** | 3px solid `--status-danger` box | diagonal hatching at 30% | none | "Didn't build" tag with retry |
| **Changed / added / removed** (Compare) | success, warning, danger outlines | removed: ghost | none | plus, tilde, minus tags |

Outlines are screen-space constant width, drawn through occluders at 35% opacity (so a selection behind a wall is still found) and at full opacity where visible.

### 10.8 VFX

All particles are flat-shaded low-poly shapes (diamonds, cubes, flat quads), never soft sprites. Particle counts scale by quality and by `--motion-scale` (0 under reduced motion, where each effect has the static alternative listed).

| Effect | Spec | Reduced motion |
|---|---|---|
| **Snow** (weather) | White diamonds 3 to 6 cm, 250 within 25 m of the camera ("Smooth": 80), falling 1.2 m/s with a slow sideways drift, fading in the last 0.5 m. Snow settles as a cream vertex tint on upward faces over 30 s. Sky desaturates 20%, fog end drops to 120 m. | No particles. Settled-snow tint and fog change only. |
| **Ice** | Frozen water uses `--world-ice`, "Shiny", with 3 to 5 long white crack lines per 10 m² as thin inset facets. Walking on it: small skid shards (3 diamonds) and lower friction if the rules say so. Freezing an object: it gains a pale blue vertex tint and 4 to 6 icicle cones on downward edges; a ring of 8 crystal shards pops outward (300 ms). | Tint and icicles appear with a 120 ms fade; no shards. |
| **Water** | Waves and foam as in 10.3. Entering water: a ring of 6 flat foam quads expands to 1 m and fades (500 ms) plus 5 droplet cubes. Swimming: a V wake of 2 foam strips. Waterfalls: 3 to 5 scrolling vertical strips in shallow-water colour with a foam pile at the base. | Flat water, static foam band, a single static ring on entry for 300 ms. |
| Build "snap" | On Apply: each piece scales 0.9 to 1 with overshoot; 6 small cubes in the builder's colour pop from the base and fall. | Cross-fade. |
| Delete | Object splits into 5 to 8 chunks that fall 0.5 m and fade (400 ms). | Fade 120 ms. |
| Join / leave | Ring puff in the player's colour at the feet; on leave the avatar folds into a cube that pops. | Fade. |
| Pickup / score | 5 gold diamonds arc to the HUD scoreboard. | "+10" text only. |
| Fire, lantern | 3 stacked flickering cones (`--world-lava`, `--bp-gold-500`, cream); light flicker ±8%. | Static cones, steady light. |
| Confetti (results) | 80 flat quads in the 8 player colours, 2 s. | None; gold outline on the winner. |
| Agent at work | Small cubes rising inside the work area, 1 every 300 ms. | Dotted outline only, with the label. |

No screen shake by default except a 4px, 150 ms shake on big landings and explosions, behind the "Camera shake" setting and off under reduced motion. No full-screen flashes brighter than a 20% white overlay, and never more than 3 flashes per second.

### 10.9 UI sound direction

Synthesised with WebAudio, no samples. Character: **wooden, round and warm**, like tapping toy blocks and a kalimba. Short envelopes, soft attacks (2 to 8 ms), no harsh highs (low-pass everything at 6 kHz), nothing longer than 1.2 s except ambience. One key for all pitched sounds: **C major pentatonic** (C D E G A), so overlapping sounds from four players never clash. Each player's actions are panned slightly by their position relative to the listener and pitched by their slot (slot 1 = C4, then D4, E4, G4, A4, C5, D5, E5), which gives each person an audible identity.

Master bus: gentle compressor, peak limit at -3 dBFS, UI sounds at -14 LUFS short-term, ambience 10 dB lower. Global rate limit: at most 6 UI sounds per second; identical sounds within 60 ms are merged. Sound never carries information alone: every sound has a visual counterpart.

| Sound | When | Recipe and character |
|---|---|---|
| **Tap** | Any button press | Sine at 660 Hz dropping to 440 Hz over 40 ms, plus a 5 ms noise click through a 2 kHz band-pass. A soft wooden tick. |
| **Toggle on / off** | Switches, mode-less toggles | Two taps a fourth apart, rising for on (G4 to C5), falling for off. 90 ms total. |
| **Select** | Selecting an object | Triangle wave at the player's slot pitch, 70 ms, quick decay: a block being picked. |
| **Mark** | Placing a spot or finishing an area | A short "thup": sine 180 Hz to 90 Hz in 80 ms plus the slot pitch one octave up, very quiet. A flag pushed into soil. |
| **Send** | Sending a prompt or chat message | Upward two-note glide, slot pitch to the fifth above, sine with a touch of FM (ratio 2, index 0.5), 140 ms. A paper plane. |
| **Agent thinking** | Job enters planning (once, not looped) | Three very quiet kalimba plucks (FM bell, ratio 3.5, fast decay) on E5, G5, A5, 80 ms apart. |
| **Preview ready** | Ghost appears | Two-note rising kalimba, G4 to C5, with a soft noise "shimmer" (band-passed at 5 kHz, 200 ms, low volume). Inviting, not urgent. |
| **Snap / Apply** | Applying a job, snapping pieces, edge snap (quiet variant) | The signature sound. Wooden click (noise burst 8 ms through a 1.2 kHz resonant band-pass, Q 8) layered with a sine thump at 140 Hz (60 ms) and the slot pitch (triangle, 120 ms). For multi-piece applies it repeats per piece, walking up the pentatonic scale, max 6 notes. |
| **Cancel / discard** | Cancelling a preview or job | Falling two-note, C5 to G4, sine, 120 ms, slightly detuned down at the end. Soft, not negative. |
| **Delete** | Deleting an object | Three quick descending wooden clicks (pitch 1.2 kHz, 900 Hz, 600 Hz), 30 ms apart: blocks tumbling. |
| **Undo / redo** | | The Snap click reversed in envelope (slow 60 ms attack, abrupt stop) for undo; the normal quiet Snap for redo. |
| **Error / didn't work** | Job failed, action blocked | Two low marimba notes, E3 then C3 (sine with a second harmonic at 20%), 180 ms each. Gentle and brief. Never a buzzer. |
| **Needs you** | Clarification question, conflict chooser | A single questioning rise: A4 gliding to C5 over 200 ms, kalimba timbre, played twice with 150 ms gap. |
| **Join / leave** | A person enters or leaves | Join: slot pitch then its octave (a little "hello"), 200 ms. Leave: octave then slot pitch, quieter. |
| **Chat message** | Incoming team chat while collapsed | A single muted pluck at the sender's slot pitch, 60 ms, low volume. |
| **Mode: Play** | Switching to Play | Rising arpeggio C4 E4 G4 C5, kalimba, 70 ms apart, with a soft low sine swell (C3, 400 ms). |
| **Mode: Build** | Switching to Build | The same arpeggio descending and softer, ending on a wooden click. |
| **Countdown tick / Go** | 3, 2, 1 / Go | Tick: woodblock at G4 (noise through an 800 Hz band-pass, Q 12), 50 ms. Go: C major open chord (C4 G4 C5 E5), triangle waves, 600 ms decay. |
| **Score** | Points earned | One pentatonic note per event, rising with a combo (up to A5), FM bell, 150 ms. |
| **Win / results** | Round ends | Win: 5-note fanfare C4 E4 G4 A4 C5 with a held final note, 1.2 s. Others hear a 3-note resolving figure. |
| **Jump / land / step** | Movement (Play and Build) | Jump: sine sweep 220 to 440 Hz, 90 ms. Land: 100 Hz thump, 50 ms, plus a tiny click. Steps: filtered noise ticks, pitch by surface (grass 500 Hz, stone 1.5 kHz, wood 900 Hz, snow 300 Hz with longer decay, water a short sine blip), at most 4 per second, -24 dB. |
| **Ambience** | Always, low | Generated: wind as slowly filtered pink noise (0.1 Hz sweep, 200 to 800 Hz); water proximity adds lapping (amplitude-modulated noise, 0.3 Hz); night adds sparse cricket chirps (4.5 kHz sine bursts); sunset adds occasional two-note bird calls. Fades with distance to water and time of day. |

Mute and volume are in 3.4 and 3.10. Sounds are suspended until the first user gesture (browser autoplay policy) and when the tab is hidden (setting on by default).

---

## 11. Motion and accessibility

Target: WCAG 2.1 AA for all DOM UI, and best practical effort inside the 3D view (where the HUD offers an equivalent for every in-scene cue).

### 11.1 Motion system

Durations and easings come from tokens only.

| Kind | Duration | Easing | Notes |
|---|---|---|---|
| Hover, press, toggle | `--duration-fast` | `--ease-out` | Press moves the button 1px down |
| Popover, menu, chip, toast in | `--duration-base` | `--ease-out` | Fade + 6px rise (`--motion-distance-sm`) + scale from 0.98 |
| Popover out | `--duration-fast` | `--ease-in` | Fade only |
| Sheet, panel in / out | `--duration-slow` | `--ease-out` / `--ease-in` | Slide 40px (`--motion-distance-lg`) + fade; the world's safe area animates with it |
| Dialog in | `--duration-base` | `--ease-out` | Scale 0.96 to 1 + fade; scrim fades |
| Snap moments (Apply, select, logo, countdown numerals) | `--duration-base` to `--duration-slow` | `--ease-snap` | The only place overshoot is used. One per interaction |
| Build ↔ Play, camera fly-to, version load, showroom | `--duration-scene` | `--ease-in-out` | Camera moves never exceed 640 ms and never roll |
| Progress and "working" indicators | loops of 1.2 to 2 s | `--ease-in-out` | Marked `data-motion="essential"` |
| List reorder (scoreboard, feed) | `--duration-base` | `--ease-out` | FLIP technique |

Rules: animate only `transform` and `opacity` in the DOM. Nothing in the HUD moves on its own while the user is not interacting, except progress indicators and incoming rows. No parallax on the HUD. Staggered entrances are capped at 4 items and 40 ms per item. HUD groups enter once, on arrival, by fading and rising 16px in the order identity, mode, party, conversation, tools (40 ms apart).

### 11.2 Reduced motion

Triggered by `prefers-reduced-motion: reduce` or by Settings → "Reduce motion" (which sets `data-reduced-motion="true"` on `<html>`; "false" forces motion on regardless of the OS). `tokens.css` implements the token side. The 3D side reads `--motion-scale` (0 or 1).

| Normal | Reduced alternative |
|---|---|
| Slides, rises, scales, overshoot in the HUD | Opacity cross-fade of at most 120 ms |
| Camera fly-to (feed click, find, compare, results orbit) | Instant cut with a 120 ms fade through the scene's fog colour |
| Build ↔ Play vignette and camera dolly | HUD cross-fade only; mode colour and label change |
| Loading logo snap and island bob | Static logo; the progress bar still fills |
| Home backdrop orbit, gallery hover previews | Static image |
| Marching dashes, breathing ghosts, pulsing rings | Static pattern; ghosts at a fixed 42% opacity; candidate uses a doubled outline |
| Avatar idle bob, squash and stretch, waddle tilt | Feet alternate only |
| Water waves, foam breathing, cloud drift | Still water with static foam and glint bars; clouds fixed |
| Snow, confetti, build cubes, sparks | Off, with the static alternatives of 10.8 |
| Camera shake, hit-stop, flashes | Off |
| Countdown numeral scaling | Numerals swap without scaling |
| Looping progress shimmer and spinners | An opacity pulse (0.6 to 1 over 1.6 s) or a determinate bar; these keep running because they convey state |
| Auto-advancing or auto-rotating previews (avatar preview, podium) | Fixed three-quarter view; user can still drag to rotate |
| Haptics | Off |

Independent of the setting: nothing flashes more than 3 times per second; any motion that starts automatically and lasts over 5 s (ambience aside) can be stopped via the same setting.

### 11.3 Keyboard: focus order for the HUD

The DOM order of the in-world page is the focus order. It is fixed and does not follow visual position on small screens.

1. **Skip links** (visible on focus): "Skip to the world", "Skip to your agent".
2. **Identity**: menu button → world name (owner: editable) → saved status.
3. **Mode**: Build / Play radiogroup (one tab stop; arrows switch).
4. **Round** (Play only): objective banner (read-only, focusable for screen readers via the live region, not a tab stop) → round button.
5. **Party**: participants button → Share → mute → settings (Play: mini scoreboard button first).
6. **Activity feed**: the log is one tab stop; inside, arrow keys move between rows and Enter activates a row's action.
7. **World view** (the canvas, `tabindex="0"`). Reaching it puts the user in **walk** context: this is where movement keys apply. A visible inset focus ring shows it.
8. **World-anchored controls**, in DOM order directly after the canvas: the job card(s) (**Apply**, **Adjust**, **Cancel**), clarification card, conflict chooser, interaction prompt button (Play). They are real DOM elements positioned over the scene, so they are reachable without a pointer.
9. **Tools** (Build): targeting toolbar (one tab stop, arrows inside, roving tabindex) → snap → Shelf → undo → redo.
10. **Conversation**: tablist (one stop, arrows switch tabs) → target chips (each chip one stop; Delete or Backspace removes it) → text field → send button → collapse button.
11. **Controls help** button.
12. Open **sheet** (inspector, History, Settings, Behind the world), if any: it is placed last in the DOM, receives focus when opened, and returns focus to its opener when closed. Sheets do not trap focus (the world stays usable); dialogs do.

Additional rules:

- **Tab from the canvas** leaves the world (it is never trapped). In **Play**, Tab is the scoreboard key, so there **F6** / **Shift+F6** cycle between regions (identity, world, conversation) from anywhere, and Escape (after pointer lock is released) keeps focus on the canvas. F6 works in Build too.
- Single-key shortcuts (listed in 3.9) exist only as accelerators: every one of them has a visible, focusable button equivalent.
- Every popover, menu and sheet closes with Escape and returns focus to its opener.
- Focus is never moved without a user action, with three exceptions: a dialog opening, the results panel (focus to "Play again"), and a clarification card when the prompt field had focus (focus moves to "Yes, that one").
- All shortcuts are single keys only in **walk** context, where no text entry is possible, and can be remapped or turned off in Settings → Controls (WCAG 2.1.4).
- Drag operations have keyboard equivalents: gizmo nudges (5.1), paint area ("Mark area around me: 3 m" in the tool's options, plus Find to pick existing areas), group select (Find with multi-select), compare divider (arrow keys on the handle), scrubber (arrow keys).
- Focus ring: the two-tone ring from tokens (`--focus-ring`) on every focusable element, including world-anchored cards. Minimum 3:1 against any background because of its dark inner band.

### 11.4 Screen-reader names

General: every icon button has an `aria-label` in sentence case matching its tooltip; toggles use `aria-pressed`; the name does not change with state except where noted. Decorative images and repeated logos are hidden (see the brand README).

| Element | Role | Accessible name / announcement |
|---|---|---|
| Canvas | `application` | "World view". `aria-describedby` points to a hidden summary that is kept current: "Sunset Keep. Build mode. You are near the castle gate. 3 other people here. Press Enter to talk to your agent. Press F6 for controls." |
| Menu button | `button`, `aria-haspopup="menu"` | "Build Party menu" |
| World name | `heading` level 1 (owner: button "Rename world, Sunset Keep") | "Sunset Keep" |
| Saved status | `button` + `status` | "World saved", "Saving", "Not saved. Open details" (changes announced politely) |
| Mode switch | `radiogroup` "Mode" | radios "Build", "Play"; on change announce "Play mode" / "Build mode" |
| Participants | `button` | "4 people here. Open list" |
| Person row | `listitem` | "Jonas, builder, mint square, agent is building a forest" (colour name and shape are both spoken) |
| Share | `button` | "Share" |
| Mute | `button`, `aria-pressed` | "Mute sound" |
| Settings | `button` | "Settings" |
| Feed | `log` | "Activity". New rows are announced: "Jonas's agent: planting a forest by the lake." Progress percentages are not announced; completion is. |
| Tabs | `tablist` "Conversation" | "My agent, private", "Team chat, 2 unread", "Progress" |
| Prompt field | `textbox`, multiline | "Message your agent. Only you see this." / "Message everyone" |
| Target chip | `button` (+ nested remove) | "Target: East tower. Press Delete to remove." |
| Send | `button` | "Build it" / "Send" |
| Tools | `toolbar` "Targeting tools" | "Select", "Mark a spot", "Paint an area", "Select a group" with `aria-pressed`; `aria-keyshortcuts` set |
| Undo / redo | `button` | "Undo: move East tower" / "Nothing to undo" (`aria-disabled`) |
| Job card | `group` | "Preview ready: Drawbridge". Buttons "Apply", "Adjust", "Cancel". Announced assertively once: "Your drawbridge preview is ready. Apply, Adjust or Cancel." |
| Job row | `listitem` | "Drawbridge, your agent, building, 62 percent" |
| Clarification | `alertdialog` (non-modal) | Label is the question itself: "Did you mean the east tower?" |
| Conflict chooser | `dialog` | "Choose a version of East tower's roof". Options: "Roof blue, by Jonas", "Roof red, by you" |
| Selection changes | live region, polite | "Selected East tower, made by Priya's agent." "2 things selected." "Selection cleared." |
| Collaborator pointing | live region, polite, rate-limited to one per 10 s | "Priya is pointing at the castle gate." |
| Objective banner | `status` | "Objective: reach the frozen lake. 2 minutes 34 seconds left." (time announced at 60, 30, 10 s) |
| Countdown | `alert` | "Round starts in 3." then "Go." |
| Scoreboard | `table` with caption | "Scoreboard"; rows "1st, Maya, 40 points" |
| Interaction prompt | `button` | "Open the gate (E)" |
| Touch buttons | `button` | "Jump", "Use: open the gate" |
| Virtual stick | hidden (`aria-hidden`) | movement is not operable by screen-reader gestures; see below |
| Gallery card | `article` | "Cannonball Cove by Rosa. 12 playing now. 2 to 8 players." |
| Version row | `option` | "After the drawbridge, named save, by Maya's agent, 5 minutes ago, revision 42" |
| Publish visibility | `radiogroup` "Who can play" | "Private, only people you invite" etc. |
| Behind the world rail | `button`, `aria-expanded` | "Behind the world. All systems normal." / "…1 problem" |
| Provenance badge | text | "Local", "Cloud", "Fixture" are real text; the tooltip is the `title`-equivalent description |

Honest limit: free 3D movement cannot be made fully operable through a screen reader. What we guarantee instead: a blind or low-vision collaborator can join, read and write in both chats, hear the activity log, prompt their agent using named targets through Find ("Find something in this world") and the chip system, review and **Apply / Adjust / Cancel** results, use History, **Publish**, and follow rounds through announcements. The canvas summary and the Find list are the non-visual map of the world.

Live-region budget: at most one polite announcement per 3 s from the world (queued, latest wins within a category) so the feed does not flood speech.

### 11.5 Colour, contrast and non-colour cues

- Text contrast: all token pairings listed in `check-tokens.mjs` pass 4.5:1 (205 pairings at the time of writing), including text on HUD glass over a pure white scene (primary 8.1:1, secondary 5.1:1). `--text-muted` is for solid surfaces only. Status colours on regular glass are icons and dots only (3:1); as text they need `--surface-glass-strong` or solid surfaces.
- Filled buttons use dark ink text. White text on coral, teal or gold is not allowed (it fails AA).
- **Player colours**: every pair keeps an OKLab distance of 11 or more under simulated protanopia, deuteranopia and tritanopia (closest: Sky/Bubblegum for protanopia, Sky/Grape for deuteranopia, Mint/Sky for tritanopia). Because that is still weaker than full colour vision, identity is always triple-coded: **colour + shape glyph + name**. The `-bright` and `-deep` text variants are not distinguishable from each other by colour and must sit next to the swatch or the name.
- States are never colour-only: job states have icon and word; saved status has dot and word; compare overlays carry plus, tilde and minus tags; selection states differ by line pattern (10.7); gizmo axes carry letters; the timer's urgency adds an icon and sound.
- Text over the scene without a surface (countdown, floating "+10") uses cream with `--text-shadow-world` and a dusk outline, and is at least `--text-xl` bold.
- "Bigger labels" raises HUD and world label text by 15%. The layout must survive 200% browser zoom at 1280px wide (it then behaves as the compact class) and text spacing overrides (WCAG 1.4.12): no fixed heights on text containers except single-line pills, which grow.
- `prefers-contrast: more` and "Reduce transparency" make all glass opaque (handled in tokens). `forced-colors`: the HUD falls back to system colours; outlines replace shadows; player identity relies on shape and name.

### 11.6 Target sizes

| Target | Minimum hit area | Visual size |
|---|---|---|
| Any control with a coarse pointer | 44 x 44px (`--target-min`) | may be smaller, centred in the hit area |
| Icon buttons (fine pointer) | 40 x 40px | 40px |
| Small in-card buttons (**Apply / Adjust / Cancel** in job cards, gallery **Play** / **Remix**) | 32px high on fine pointers; 44px high on coarse pointers (card grows) | |
| Chip remove "×" | 24 x 24px fine (WCAG 2.5.8 minimum), 44 x 44px coarse (the chip grows to 44px high) | 20px glyph |
| Colour and avatar option swatches | 44 x 44px | 40px |
| In-game touch buttons: Jump | 64 x 64px | 64px |
| In-game touch buttons: Use, mount keys | 56 x 56px (`--target-touch`) | 56px |
| Virtual stick | zone 45% x 55% of the screen | base 112px, knob 52px |
| Gizmo handles | 44px hit sphere on touch, 24px on mouse | 12 to 16px drawn |
| World-anchored prompts and tags that are interactive | 44px high on touch | 28 to 32px |
| Spacing between adjacent targets | at least 8px (4px inside segmented controls, where the segments themselves are 44px wide or more) | |

Other input rules: nothing requires a path-based or multi-finger gesture without a single-pointer alternative (pinch has zoom buttons in the tools group on touch; two-finger rotate has the rotate handle; paint has "Mark area around me"). Actions fire on pointer up, so sliding off a button cancels (except Jump and the stick, which act on down by necessity). Drag-and-drop from the Shelf has a "Place in front of me" button. No interaction depends on hover alone: every tooltip's content is reachable by focus or long-press.

---

## Appendix A. Copy deck (quick reference)

| Where | String |
|---|---|
| Home heading | "What do you want to play?" |
| Home placeholder | "Describe a game or a place. A castle siege, a snowy race, a quiet fishing island…" |
| Home buttons | **Create World** · **Start Empty** |
| Tagline (share image, meta description lead) | "Build worlds together" |
| Join button | "Join world" |
| My agent placeholder | "Tell your agent what to build…" |
| My agent privacy hint | "Only you and your agent see this" |
| Team chat placeholder | "Say something to everyone…" |
| Field exit hint | "Esc back to walking" |
| Preview card | "Preview" · **Apply** · **Adjust** · **Cancel** |
| Applied toast | "{thing} added." · "Undo" |
| Clarification | "Did you mean {the guess}?" · "Yes, that one" · "The other one" · "Let me point" |
| Deleted target | "{thing} was deleted by {name} while I was working." |
| Generic failure | "That didn't work this time. Nothing in your world changed." |
| Saved states | "Saved" · "Saving…" · "Offline" · "Not saved" |
| Mode switch | **Build** · **Play** |
| Round | "Start round" · "I'm ready" · "Lock building during the round" |
| Results | "{name} wins" · "Play again" · "Back to building" |
| History actions | "Visit" · **Compare** · "Restore" · **Fork World** |
| Visiting banner | "You're visiting "{name}" from {date}. Nothing you do here changes the world." · "Back to now" |
| Publish options | "Private" · "Link-only" · "Public" · "Let others **Remix** this" |
| Gallery | **Play** · **Remix** |
| Panel | **Behind the world** |
| Reconnect banner | "Reconnecting… your spot is saved." → "You're back." |
| Pointer lock hint | "Click the world to look around again" |

## Appendix B. Open questions for product

1. Maximum avatars per world is assumed to be 8 (one per colour). More people would join as spectators.
2. Shelf retention (30 days) and parked-preview timing (30 minutes) are proposals.
3. Whether players (non-builders) may start rounds is set to "no" here.
4. The icon set is not chosen; Lucide (ISC) is suggested.
