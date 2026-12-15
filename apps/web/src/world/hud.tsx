/**
 * In-world HUD (spec 3, 4, 5): identity/menu, mode switch, party, activity feed, conversation
 * region with target chips, tool rail, undo/redo, controls overlay, settings, inspector, find,
 * touch controls, hover tooltip, gizmo readout, box-select rectangle and the pointer-lock pill.
 * Talks to the engine only through the WorldView API and its events.
 */
import { type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type ClientProposal, type Entity, createId, worldBounds } from "@buildparty/protocol";
import type { WorldView, HoverInfo, Tool } from "../engine/worldView";
import type { Role } from "@buildparty/protocol";
import type { Vec3 } from "../engine/sources";
import type { WorldSession } from "./session";
import type { PublicConfig } from "../lib/api";
import { provenanceOf } from "../lib/provenance";
import { createStore } from "../lib/store";
import { ConflictCards, ConnectionBanner, NetSharePanel } from "./netPanels";
import { avatarOf, slotOfColour } from "../net/look";
import type { ChatLine, Participant } from "../net/session";
import type { Target } from "../engine/targets";
import type { GizmoMode } from "../engine/gizmo";
import { DEFAULT_ALBEDOS } from "../engine/palette";
import { type Store, useStore } from "../lib/store";
import { navigate } from "../lib/router";
import { announce } from "../lib/announcer";
import { focusManager, useInputContext } from "../lib/focus";
import { type LocalPerson, personStore } from "../lib/identity";
import { effectiveReducedMotion, settingsStore, updateSettings } from "../lib/settings";
import { Badge, Button, Dialog, IconButton, Segmented, Sheet, Slider, Swatch, Switch, cx, toast } from "../ui/primitives";
import { Icon } from "../ui/icons";
import { useRailPopover } from "../ui/railPopover";
import { HistoryPanel, type HistoryRow, PublishDialog, SharePanel, BehindTheWorld, type BehindData } from "../components/panels";
import { AvatarPreviewCanvas, OptionGroup } from "../routes/JoinCard";
import { BODY_OPTIONS, FACE_OPTIONS, HAT_OPTIONS, randomLook } from "../lib/identity";
import { type HudState, type Message, feedVisible, promptEscape, savedLine } from "./hudStore";
// agent UI (apps/web/src/agent)
import { AgentClarify, AgentFeedRows, AgentNotices, AgentProgress, AgentTranscript, AgentWorldLayer, useAgent, useAgentFeed, useAgentPrompt, useAgentState, useJobAnnouncements } from "../agent/ui";
import { LiveBehind } from "../agent/behind";
import { TerrainBrush } from "../agent/terrainBrush";
import { PlayLayer } from "../play/PlayLayer"; // gameplay HUD (src/play)
import { gameplayOf } from "../play/client";
import { SoundSettings } from "../audio/SoundSettings"; // gameplay audio (src/audio)
import { BranchingLayer, branchingMenu } from "../branching/BranchingLayer"; // milestone 6 (src/branching)
import { NetHistoryPanel } from "../history/HistoryPanel"; // milestone 6 (src/history)
import { NetPublishDialog } from "../publish/PublishDialog"; // milestone 6 (src/publish)
import { AutoCover } from "../publish/AutoCover"; // release covers (src/publish): quiet automatic cover for owners
import { type AgentApiError, referenceImageCopy } from "../agent/api";
import type { ReferenceImage } from "../agent/types";
import { DetailedModelsSetting } from "../agent/DetailedModelsSetting";
import type { LineageNodeDto } from "@buildparty/protocol";
import { type EntityChange, behaviourInfo, entityChanges } from "./inspectorInfo";
import { DeleteWorldDialog, RenameWorldDialog, TransferOwnershipDialog, useWorldTitle } from "../gallery/WorldManage";

export interface WorldCtx {
  view: WorldView;
  session: WorldSession;
  store: Store<HudState>;
  person: LocalPerson;
  worldName: string;
  names: Map<string, string>;
  /** Server provenance labels (shared worlds). */
  config: PublicConfig | null;
}

const EDIT_ROLES: readonly Role[] = ["owner", "builder"];
/** Panels that dock as a side sheet (the centre column moves out of their way, review P1-05). */
const SHEET_PANELS: readonly NonNullable<HudState["panel"]>[] = ["settings", "inspector", "find", "look", "history", "behind"];

/** The live role: the room's (it can change mid-session) or the sandbox person's. */
function useRole(ctx: WorldCtx): Role {
  const st = useMemo(() => ctx.session.net?.role ?? createStore<Role>(ctx.person.role), [ctx]);
  return useStore(st);
}

/** Display name for a user id: room participants first, then names seen this session. */
function nameOf(ctx: WorldCtx, userId: string): string {
  if (ctx.session.net) return ctx.session.net.personOf(userId).name;
  return ctx.names.get(userId) ?? (userId === "usr_sandbox_seed" ? "Sandbox fixture" : "Someone");
}

type SetHud = (fn: (s: HudState) => HudState) => void;

const MATERIALS: { name: string; hex: string }[] = [
  { name: "Stone", hex: DEFAULT_ALBEDOS.stone },
  { name: "Wood", hex: DEFAULT_ALBEDOS.wood },
  { name: "Dark wood", hex: DEFAULT_ALBEDOS.woodDark },
  { name: "Roof red", hex: DEFAULT_ALBEDOS.roof },
  { name: "Roof blue", hex: DEFAULT_ALBEDOS.roofAlt },
  { name: "Grass", hex: DEFAULT_ALBEDOS.grass },
  { name: "Sand", hex: DEFAULT_ALBEDOS.sand },
  { name: "Snow", hex: DEFAULT_ALBEDOS.snow },
  { name: "Ice", hex: DEFAULT_ALBEDOS.ice },
  { name: "Metal", hex: DEFAULT_ALBEDOS.metal },
  { name: "Gold", hex: DEFAULT_ALBEDOS.treasure },
  { name: "Lava-glow", hex: DEFAULT_ALBEDOS.lava },
];

const TOOLS: { tool: Tool; label: string; key: string; icon: (p: { size?: number }) => ReactNode }[] = [
  { tool: "select", label: "Select", key: "1", icon: Icon.Cursor },
  { tool: "mark", label: "Mark a spot", key: "2", icon: Icon.Flag },
  { tool: "paint", label: "Paint an area", key: "3", icon: Icon.Brush },
  { tool: "group", label: "Group", key: "4", icon: Icon.Group },
];

function playerStyle(slot: number): CSSProperties {
  return { "--pc": `var(--player-${slot})`, "--pc-soft": `var(--player-${slot}-soft)`, "--pc-on": `var(--player-${slot}-on)` } as CSSProperties;
}

function entityCentre(ctx: WorldCtx, id: string): Vec3 | null {
  try {
    const b = worldBounds(ctx.session.world.worldState, id);
    return [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
  } catch {
    return null;
  }
}

function proposalFor(ctx: WorldCtx, changes: ClientProposal["changes"], label: string): ClientProposal {
  const c = ctx.session.world.context();
  return { schemaVersion: 1, operationId: createId("operation"), worldId: c.worldId, branchId: c.branchId, baseRevision: c.baseRevision, label, reads: [], changes } as ClientProposal;
}

// ============================================================================================ root

/** Keys forwarded to the world when focus is on <body> (movement and interact; never Tab / Enter). */
const WORLD_KEYS = new Set(["KeyW", "KeyA", "KeyS", "KeyD", "KeyE", "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);
/** The subset forwarded from a focused HUD button (keys a button has no use for). */
const BUTTON_PASS_KEYS = new Set(["KeyW", "KeyA", "KeyS", "KeyD", "KeyE"]);
const TABBABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Hud({ ctx }: { ctx: WorldCtx }) {
  const { view, store } = ctx;
  const hud = useStore(store);
  const role = useRole(ctx);
  const set: SetHud = (fn) => store.set(fn);
  const inputCtx = useInputContext();
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const [hover, setHover] = useState<HoverInfo | null>(null);
  const [gizmo, setGizmo] = useState<{ readout: string | null; x: number; y: number; active: boolean; atLimit: boolean; mode: GizmoMode }>({ readout: null, x: 0, y: 0, active: false, atLimit: false, mode: "move" });
  const [box, setBox] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [lasso, setLasso] = useState<readonly [number, number][] | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<{ count: number; title: string; confirmLabel: string } | null>(null);
  const [lastContext, setLastContext] = useState<unknown>(null);
  const returnToField = useRef(0);
  // agent UI: jobs, feed rows and announcements for shared worlds
  const agent = useAgent(ctx);
  const agentRows = useAgentFeed(agent, (tab) => set((s) => ({ ...s, tab, promptCollapsed: false, transcriptOpen: true })));
  useJobAnnouncements(agent);

  const openPrompt = (tab: "agent" | "team") => {
    set((s) => ({ ...s, tab, promptCollapsed: false, draftKept: false, coach: false }));
    requestAnimationFrame(() => promptRef.current?.focus());
  };

  useEffect(() => {
    const ev = view.events;
    const offs = [
      ev.on("command", ({ cmd, handled }) => {
        if (handled) return;
        switch (cmd) {
          case "prompt.open":
            openPrompt(store.get().mode === "play" ? "team" : store.get().tab === "team" ? "team" : "agent");
            break;
          case "prompt.slash":
            openPrompt("agent");
            break;
          case "chat.open":
            openPrompt("team");
            break;
          case "mode.build":
          case "mode.play":
            setMode(cmd === "mode.build" ? "build" : "play");
            break;
          case "hud.toggle":
            set((s) => ({ ...s, hudHidden: !s.hudHidden }));
            break;
          case "help":
            set((s) => ({ ...s, controlsOpen: !s.controlsOpen }));
            break;
          case "inspector":
            if (store.get().selection.length) set((s) => ({ ...s, panel: "inspector" }));
            else announce("Select something first, then press I.");
            break;
          case "find":
            set((s) => ({ ...s, panel: "find" }));
            break;
          case "scoreboard":
            announce("No round is running.");
            break;
          default:
            break;
        }
      }),
      ev.on("hover", (h) => setHover(h.kind === "entity" || h.kind === "instance" ? h : null)),
      ev.on("gizmo", (g) => setGizmo(g)),
      ev.on("boxSelect", (b) => {
        setBox(b.lasso ? null : b.rect);
        setLasso(b.lasso ?? null);
      }),
      ev.on("deleteConfirm", (d) => setConfirmDelete(d)),
      ev.on("targets", () => {
        if (returnToField.current && performance.now() - returnToField.current < 800) {
          returnToField.current = 0;
          requestAnimationFrame(() => promptRef.current?.focus());
        }
      }),
    ];
    // Rule 8: while the prompt field is focused, clicking the world with a tool adds a chip and returns focus.
    const canvas = document.querySelector<HTMLCanvasElement>("[data-testid=world-canvas]");
    const onDown = () => {
      returnToField.current = document.activeElement === promptRef.current && store.get().mode === "build" ? performance.now() : 0;
    };
    canvas?.addEventListener("pointerdown", onDown, true);
    // Global shortcuts (rule 3): handled on document, check the input context first.
    const onKey = (e: KeyboardEvent) => {
      const c = focusManager().context;
      // Nothing focused (a closed popover or removed button left focus on <body>), or a plain HUD
      // button kept focus after a click (W/A/S/D/E mean nothing to a button): walking / E keys go to
      // the world instead of vanishing. Fields, menus and dialogs keep their keys; a focused button
      // keeps Space / Enter / arrows.
      const a = document.activeElement;
      const onBody = a === document.body;
      const onButton = a instanceof HTMLButtonElement && !a.closest('[role="menu"], [role="dialog"], [aria-modal="true"], .sheet') && BUTTON_PASS_KEYS.has(e.code);
      if (canvas && (onBody || onButton) && !focusManager().dialogOpen && !e.ctrlKey && !e.metaKey && !e.altKey && WORLD_KEYS.has(e.code)) {
        e.preventDefault();
        canvas.focus({ preventScroll: true });
        canvas.dispatchEvent(new KeyboardEvent("keydown", { code: e.code, key: e.key, repeat: e.repeat, shiftKey: e.shiftKey, bubbles: true, cancelable: true }));
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === ".") {
        e.preventDefault();
        set((s) => ({ ...s, promptCollapsed: !s.promptCollapsed }));
        return;
      }
      if (c === "ui" && (e.ctrlKey || e.metaKey) && (e.key === "z" || e.key === "Z" || e.key === "y")) {
        e.preventDefault();
        void (e.key === "y" || e.shiftKey ? view.redo() : view.undo());
        return;
      }
      if (e.key === "F6") {
        e.preventDefault();
        const first = document.querySelector<HTMLElement>(".hud [data-hud-start]");
        if (document.activeElement === canvas) first?.focus();
        else canvas?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    const onTouch = () => set((s) => (s.touch ? s : { ...s, touch: true }));
    window.addEventListener("touchstart", onTouch, { passive: true });
    return () => {
      offs.forEach((o) => o());
      canvas?.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("touchstart", onTouch);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  const setMode = (mode: "build" | "play") => {
    view.setMode(mode);
    if (mode === "build" && document.pointerLockElement) document.exitPointerLock();
    set((s) => ({ ...s, mode, tab: mode === "play" ? "team" : "agent", promptCollapsed: mode === "play", lockPill: false }));
    announce(mode === "play" ? "Play mode. Click the world to look around." : "Build mode.");
  };

  // Skip links and the canvas's place in the Tab order (experience.md 11.3).
  // A skip link must never stay focused (and so visible over the top bar) after it has done its job.
  const blurSkipLink = () => {
    const a = document.activeElement;
    if (a instanceof HTMLElement && a.classList.contains("skip-link")) a.blur();
  };
  const focusWorld = () => {
    const canvas = document.querySelector<HTMLElement>("[data-testid=world-canvas]");
    if (canvas) canvas.focus({ preventScroll: true });
    blurSkipLink();
  };
  const focusPrompt = () => {
    blurSkipLink();
    set((s) => ({ ...s, promptCollapsed: false, tab: s.tab === "progress" ? (s.mode === "play" ? "team" : "agent") : s.tab }));
    requestAnimationFrame(() => requestAnimationFrame(() => promptRef.current?.focus()));
  };
  // Play pointer lock (mouse-look without a button): anything that needs the mouse releases it.
  // Focus moving off the canvas (Tab, a panel, the prompt, a dialog's autofocus) and a modal or the
  // round results appearing all exit pointer lock; Esc is the browser's own release.
  useEffect(() => {
    const release = () => {
      if (document.pointerLockElement) document.exitPointerLock();
    };
    const onFocusIn = (e: FocusEvent) => {
      if (!document.pointerLockElement) return;
      const canvas = document.querySelector("[data-testid=world-canvas]");
      if (e.target !== canvas) release();
    };
    document.addEventListener("focusin", onFocusIn);
    const MODAL = '[aria-modal="true"], [role="alertdialog"], [data-testid="results"], .sheet';
    let had = !!document.querySelector(MODAL);
    const mo = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => {
      const has = !!document.querySelector(MODAL);
      if (has && !had) release();
      had = has;
    });
    mo?.observe(document.body, { childList: true, subtree: true });
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      mo?.disconnect();
    };
  }, []);
  useEffect(() => {
    if ((hud.panel || !hud.promptCollapsed) && document.pointerLockElement) document.exitPointerLock();
  }, [hud.panel, hud.promptCollapsed]);
  // One-time hint the first time the mouse is captured.
  const [escHint, setEscHint] = useState(false);
  useEffect(() => {
    if (!hud.pointerLocked || settingsStore.get().lockHintSeen) return;
    setEscHint(true);
    updateSettings({ lockHintSeen: true });
    const t = setTimeout(() => setEscHint(false), 5000);
    return () => clearTimeout(t);
  }, [hud.pointerLocked]);
  useEffect(() => {
    if (!hud.pointerLocked) setEscHint(false);
  }, [hud.pointerLocked]);

  // Any pointer press drops focus from a skip link, so a mouse user never sees one or has one in the way.
  useEffect(() => {
    const onDown = () => blurSkipLink();
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, []);
  useEffect(() => {
    const canvas = document.querySelector<HTMLElement>("[data-testid=world-canvas]");
    if (!canvas) return;
    canvas.tabIndex = -1;
    const onTab = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey) return;
      const stop = document.querySelector<HTMLElement>(".hud [data-world-stop]");
      if (!stop) return;
      const all = [...document.querySelectorAll<HTMLElement>(TABBABLE)].filter((el) => el === stop || el.getClientRects().length > 0);
      const i = all.indexOf(stop);
      const next = e.shiftKey ? all.slice(0, i).reverse()[0] : all[i + 1];
      if (!next) return;
      e.preventDefault();
      next.focus();
    };
    canvas.addEventListener("keydown", onTab);
    return () => {
      canvas.removeEventListener("keydown", onTab);
      canvas.tabIndex = 0;
    };
  }, []);

  // Hover tooltip after 400 ms.
  const [tip, setTip] = useState<HoverInfo | null>(null);
  useEffect(() => {
    setTip(null);
    if (!hover?.label) return;
    const t = setTimeout(() => setTip(hover), 400);
    return () => clearTimeout(t);
  }, [hover?.id, hover?.label]);

  // Compact layouts stack the mode switch, tools and touch buttons above the conversation, whose
  // height changes with chips and tabs: publish it as --conv-h.
  const hudRef = useRef<HTMLDivElement>(null);
  const convObserved = useRef<{ el: Element | null; ro: ResizeObserver | null }>({ el: null, ro: null });
  useLayoutEffect(() => {
    const root = hudRef.current;
    const el = root?.querySelector(".hud-conv") ?? null;
    const o = convObserved.current;
    if (el === o.el) return;
    o.ro?.disconnect();
    o.el = el;
    o.ro = null;
    if (!root || !el || typeof ResizeObserver === "undefined") return;
    const apply = () => {
      const h = `${Math.ceil(el.getBoundingClientRect().height)}px`;
      root.style.setProperty("--conv-h", h);
      // The toast lives outside the HUD: it reads the conversation height from the root (review P1-06).
      document.documentElement.style.setProperty("--hud-conv-height", h);
    };
    apply();
    o.ro = new ResizeObserver(apply);
    o.ro.observe(el);
  });
  useEffect(() => () => convObserved.current.ro?.disconnect(), []);
  // Toasts sit below the round banner in Play (review P1-06).
  useEffect(() => {
    document.documentElement.dataset["hudMode"] = hud.mode;
    return () => {
      delete document.documentElement.dataset["hudMode"];
      document.documentElement.style.removeProperty("--hud-conv-height");
    };
  }, [hud.mode]);
  // Name labels that fall under the conversation would show through it (review P2-16).
  useEffect(() => {
    let n = 0;
    return view.events.on("frame", () => {
      if (++n % 3) return;
      const conv = hudRef.current?.querySelector(".hud-conv:not(.hud-conv--collapsed)");
      const boxes = conv ? [...conv.children].map((c) => c.getBoundingClientRect()).filter((r) => r.width > 0) : [];
      document.querySelectorAll<HTMLElement>(".bp-label").forEach((l) => {
        const r = l.getBoundingClientRect();
        const under = boxes.some((b) => r.right > b.left && r.left < b.right && r.bottom > b.top && r.top < b.bottom);
        const v = under ? "hidden" : "";
        if (l.style.visibility !== v) l.style.visibility = v;
      });
    });
  }, [view]);

  if (hud.hudHidden)
    return (
      <div className="hud hud--hidden">
        <span className="sr-only world-tab-stop" tabIndex={0} data-world-stop onFocus={focusWorld} />
        <Button size="sm" className="hud-show" onClick={() => set((s) => ({ ...s, hudHidden: false }))}>
          Show HUD (H)
        </Button>
      </div>
    );

  return (
    <div ref={hudRef} className={cx("hud", gizmo.active && "is-dragging", hud.panel && SHEET_PANELS.includes(hud.panel) && "has-sheet")} style={hud.panel && SHEET_PANELS.includes(hud.panel) ? ({ "--sheet-open-width": hud.panel === "history" || hud.panel === "behind" ? "440px" : "360px" } as CSSProperties) : undefined} data-testid="hud" data-context={inputCtx} data-mode={hud.mode}>
      {/* 11.3 focus order: skip links, identity, mode, party, feed, world view, world-anchored cards, tools, conversation, help, sheet. */}
      <div className="skip-links" data-testid="skip-links">
        <button type="button" className="skip-link" onClick={focusWorld} data-testid="skip-to-game">
          Skip to game
        </button>
        <button type="button" className="skip-link" onClick={focusPrompt} data-testid="skip-to-prompt">
          Skip to prompt
        </button>
      </div>
      <IdentityGroup ctx={ctx} hud={hud} set={set} />
      <div className="hud-top-centre">
        <ModeSwitch mode={hud.mode} onChange={setMode} canBuild={EDIT_ROLES.includes(role)} />
        {hud.lockPill && (
          <div className="lock-pill" role="status" data-testid="lock-pill">
            Click the world to look around again
          </div>
        )}
        {escHint && hud.mode === "play" && hud.pointerLocked && (
          <div className="lock-pill" role="status" data-testid="esc-hint">
            Move the mouse to look around · Esc to release the mouse
          </div>
        )}
      </div>
      <PartyGroup ctx={ctx} set={set} mode={hud.mode} sheetOpen={!!hud.panel} />
      {hud.mode === "build" && <Feed hud={hud} set={set} agentRows={<AgentFeedRows rows={agentRows.slice(0, 3)} />} />}
      {/* The canvas sits first in the page (WorldScreen); this stop puts it here in the Tab order. */}
      <span className="sr-only world-tab-stop" tabIndex={0} data-world-stop onFocus={focusWorld} data-testid="world-tab-stop" />
      {agent && <AgentWorldLayer ctx={ctx} agent={agent} />}
      {hud.mode === "build" && <ToolRail ctx={ctx} hud={hud} gizmoMode={gizmo.mode} set={set} />}
      <Conversation ctx={ctx} hud={hud} set={set} promptRef={promptRef} onSent={setLastContext} />
      <ControlsOverlay hud={hud} set={set} />
      {hud.mode === "play" && hud.pointerLocked && <div className="reticle" aria-hidden="true" />}
      {hud.flying && (
        <div className="fly-pill" role="status">
          {hud.touch ? "Flying · hold Fly up or Fly down" : "Flying · Space up, C down, H hover, F to land"}
        </div>
      )}
      {(hud.touch || matchMedia("(pointer: coarse)").matches) && <TouchControls ctx={ctx} hud={hud} />}
      <PlayLayer ctx={ctx} /> {/* gameplay HUD (src/play) */}
      <BranchingLayer ctx={ctx} /> {/* milestone 6: saves, fork, import, alternatives (src/branching) */}
      {tip && !gizmo.active && (
        <div className="world-tip" style={{ left: tip.x + 14, top: tip.y + 18 }} role="tooltip" data-testid="hover-tip">
          {tip.label}
          {tip.author ? ` · by ${tip.author}` : ""}
        </div>
      )}
      {gizmo.active && gizmo.readout && (
        <div className={cx("gizmo-readout", gizmo.atLimit && "is-limit")} style={{ left: gizmo.x + 16, top: gizmo.y - 34 }} data-testid="gizmo-readout">
          {gizmo.readout}
        </div>
      )}
      {lasso && lasso.length > 1 && (
        <svg className="lasso-select" data-testid="lasso-select" aria-hidden="true" style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none", overflow: "visible" }}>
          <polygon points={lasso.map((q) => `${q[0]},${q[1]}`).join(" ")} fill="rgb(255 255 255 / 0.12)" stroke="#FFFFFF" strokeWidth={1.5} strokeDasharray="6 4" />
        </svg>
      )}
      {confirmDelete && (
        <Dialog title={confirmDelete.title} onClose={() => setConfirmDelete(null)} testId="delete-confirm">
          <p className="dialog__text">
            {confirmDelete.count} things will be removed. You can undo this.
          </p>
          <div className="dialog__actions">
            <Button variant="secondary" data-autofocus data-testid="delete-keep" onClick={() => setConfirmDelete(null)}>
              Keep it
            </Button>
            <Button
              variant="danger"
              data-testid="delete-confirm-yes"
              onClick={() => {
                setConfirmDelete(null);
                void view.deleteSelection(true);
              }}
            >
              {confirmDelete.confirmLabel}
            </Button>
          </div>
        </Dialog>
      )}
      {box && <div className="box-select" style={{ left: Math.min(box.x0, box.x1), top: Math.min(box.y0, box.y1), width: Math.abs(box.x1 - box.x0), height: Math.abs(box.y1 - box.y0) }} aria-hidden="true" />}
      {hud.panel === "settings" && <SettingsSheet ctx={ctx} onClose={() => set((s) => ({ ...s, panel: null }))} />}
      {hud.panel === "inspector" && <Inspector ctx={ctx} hud={hud} onClose={() => set((s) => ({ ...s, panel: null }))} />}
      {hud.panel === "find" && <FindSheet ctx={ctx} onClose={() => set((s) => ({ ...s, panel: null }))} />}
      {hud.panel === "look" && <LookSheet ctx={ctx} onClose={() => set((s) => ({ ...s, panel: null }))} />}
      {ctx.session.net && <ConnectionBanner session={ctx.session.net} />}
      {ctx.session.net && <ConflictCards session={ctx.session.net} />}
      {ctx.session.net && <AutoCover ctx={ctx} />}
      {hud.panel === "share" && ctx.session.net && <NetSharePanel session={ctx.session.net} worldName={ctx.worldName} onClose={() => set((s) => ({ ...s, panel: null }))} />}
      {hud.panel === "share" && !ctx.session.net && (
        <SharePanel
          worldName={ctx.worldName}
          local
          links={{ builder: null, player: null, spectator: null }}
          people={[{ id: ctx.person.id, name: ctx.person.name || "You", slot: ctx.person.look.colourSlot, role: ctx.person.role, you: true, status: "Building" }]}
          isOwner={ctx.person.role === "owner"}
          onClose={() => set((s) => ({ ...s, panel: null }))}
          onPublish={() => set((s) => ({ ...s, panel: "publish" }))}
        />
      )}
      {hud.panel === "publish" && ctx.session.net && <NetPublishDialog ctx={ctx} onClose={() => set((s) => ({ ...s, panel: null }))} />}
      {hud.panel === "publish" && !ctx.session.net && (
        <PublishDialog
          initialTitle={ctx.worldName}
          local={!ctx.session.net}
          published={false}
          checks={[
            { label: "Has a title", state: "pass" },
            { label: "Plays without errors (quick test)", state: "fail", reason: "Needs the server to run the test." },
            { label: "Loads in under 10 seconds on a phone", state: "fail", reason: "Needs the server to measure." },
            { label: "Content check", state: "fail", reason: "Needs the server." },
          ]}
          onClose={() => set((s) => ({ ...s, panel: null }))}
          onPublish={async () => {
            throw new Error(ctx.session.net ? "Publishing isn't connected to this screen yet. Nothing was published." : "Publishing needs the Build Party server. Nothing was published.");
          }}
        />
      )}
      {hud.panel === "history" && (ctx.session.net ? <NetHistoryPanel ctx={ctx} onClose={() => set((s) => ({ ...s, panel: null }))} /> : <WorldHistory ctx={ctx} onClose={() => set((s) => ({ ...s, panel: null }))} />)}
      {hud.panel === "behind" && <WorldBehind ctx={ctx} lastContext={lastContext} onClose={() => set((s) => ({ ...s, panel: null }))} />}
    </div>
  );
}

// ======================================================================================= identity

function IdentityGroup({ ctx, hud, set }: { ctx: WorldCtx; hud: HudState; set: SetHud }) {
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (!hud.menuOpen) return;
    menu.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const away = (e: PointerEvent) => {
      if (!menu.current?.contains(e.target as Node) && e.target !== btn.current) set((s) => ({ ...s, menuOpen: false }));
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [hud.menuOpen, set]);
  const close = () => {
    set((s) => ({ ...s, menuOpen: false }));
    btn.current?.focus();
  };
  const item = (label: string, run: () => void, extra?: ReactNode) => (
    <button
      type="button"
      role="menuitem"
      className="menu__item"
      tabIndex={-1}
      onClick={() => {
        set((s) => ({ ...s, menuOpen: false }));
        run();
      }}
    >
      {label}
      {extra}
    </button>
  );
  const needsServer = (what: string) => () => toast(ctx.session.net ? `${what} isn't connected to this screen yet. Every change is already saved as a version in History.` : `${what} needs the Build Party server. The sandbox keeps everything in this tab.`);
  const role = useRole(ctx);
  const worldTitle = useWorldTitle(ctx.session.net?.worldId ?? null, ctx.worldName);
  const panel = (p: HudState["panel"]) => () => set((s) => ({ ...s, panel: p }));
  return (
    <div className="hud-group hud-identity glass">
      <button
        ref={btn}
        type="button"
        className="menu-btn"
        aria-label="Build Party menu"
        aria-haspopup="menu"
        aria-expanded={hud.menuOpen}
        onClick={() => set((s) => ({ ...s, menuOpen: !s.menuOpen }))}
        data-hud-start
        data-testid="menu-button"
      >
        <img src="/brand/symbol.svg" alt="" width={32} height={32} />
        <Icon.Chevron size={12} />
      </button>
      <span className="world-name" title={worldTitle}>
        {worldTitle}
      </span>
      <ProvenanceBadge ctx={ctx} />
      <CompactProvenance ctx={ctx} onOpen={panel("behind")} />
      {ctx.session.net ? (
        <NetSaved ctx={ctx} onOpen={panel("history")} />
      ) : (
        <button type="button" className="saved" onClick={panel("history")} aria-label="World saved. Open history" title={savedLine(hud.saved, now)} data-testid="saved-status" data-state="saved">
          <span className="saved__dot" aria-hidden="true" />
          <span className="saved__text">Saved</span>
        </button>
      )}
      {hud.menuOpen && (
        <div
          ref={menu}
          className="menu"
          role="menu"
          aria-label="Build Party menu"
          onKeyDown={(e) => {
            const items = [...(menu.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
            const i = items.indexOf(document.activeElement as HTMLElement);
            if (e.key === "ArrowDown") {
              e.preventDefault();
              items[(i + 1) % items.length]?.focus();
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              items[(i - 1 + items.length) % items.length]?.focus();
            } else if (e.key === "Escape" || e.key === "Tab") {
              e.preventDefault();
              close();
            }
          }}
          data-testid="menu"
        >
          <div className="menu__head">
            <img src="/brand/symbol.svg" alt="" width={24} height={24} />
            <span className="menu__brand">Build Party</span>
            <span className="menu__badges">{ctx.session.net ? <ProvenanceBadge ctx={ctx} /> : <Badge kind="local">Local mode</Badge>}</span>
          </div>
          {item("Home", () => navigate("/"))}
          <hr />
          {item("Save a named version…", branchingMenu(ctx).save ?? needsServer("Named saves"))}
          {item("History", panel("history"))}
          {item("Fork World", branchingMenu(ctx).fork ?? needsServer("Fork World"))}
          {branchingMenu(ctx).import && item("Bring to my world…", branchingMenu(ctx).import!)}
          {role === "owner" && item("Publish", panel("publish"))}
          {hud.mode === "play" && item("Share", panel("share"))}
          {hud.mode === "play" && item(settingsStore.get().muted ? "Unmute sound" : "Mute sound", () => updateSettings({ muted: !settingsStore.get().muted }))}
          <hr />
          {item("Your look", panel("look"))}
          {item("Controls", () => set((s) => ({ ...s, controlsOpen: true })))}
          {item("Settings", panel("settings"))}
          <hr />
          {item("Behind the world", panel("behind"))}
          {item("Leave world", () => navigate("/"))}
        </div>
      )}
    </div>
  );
}

/**
 * Honest provenance from the server's public config modes: LOCAL (local dev disk, not Archil) or
 * Cloud storage, plus FIXTURE AI (scripted rules, no model) and "No AI" when the agent can't run.
 */
function ProvenanceBadge({ ctx }: { ctx: WorldCtx }) {
  if (!ctx.session.net) return <Badge kind="local">Local</Badge>;
  const p = provenanceOf(ctx.config);
  const title = p ? [`Storage: ${p.storageLabel}`, `Agent: ${p.aiLabel}${p.aiConfigured ? "" : " (not set up)"}`, p.assetsLabel ? `Assets: ${p.assetsLabel}` : null].filter(Boolean).join(" · ") : "Provenance not reported";
  return (
    // Short labels keep the identity group clear of the centred mode switch; the title carries detail.
    <span className="provenance" title={title} aria-label={title} role="note" data-testid="provenance" data-storage={p ? (p.localStorage ? "local" : "live") : undefined} data-ai={p ? (!p.aiConfigured ? "none" : p.fixtureAi ? "fixture" : "live") : undefined}>
      {p && <Badge kind={p.localStorage ? "local" : "cloud"}>{p.localStorage ? "Local" : "Cloud"}</Badge>}
      {p?.fixtureAi && <Badge kind="fixture">Fixture AI</Badge>}
      {p && !p.aiConfigured && <Badge kind="info">No AI</Badge>}
    </span>
  );
}

/**
 * Phone layout (<= 599 px): one compact badge group after the world name that opens Behind the
 * world, so local and fixture modes stay labelled (review P1-04). Hidden on wider screens by CSS.
 */
function CompactProvenance({ ctx, onOpen }: { ctx: WorldCtx; onOpen: () => void }) {
  const p = provenanceOf(ctx.config);
  if (ctx.session.net && p && !p.localStorage && !p.fixtureAi && p.aiConfigured) return null;
  const detail = !ctx.session.net ? "Local sandbox" : p ? [p.localStorage ? p.storageLabel : null, p.fixtureAi ? p.aiLabel : null, !p.aiConfigured ? "AI isn't set up on this server" : null].filter(Boolean).join(", ") : "Provenance not reported";
  const local = !ctx.session.net || !!p?.localStorage;
  return (
    <button type="button" className="provenance-compact" onClick={onOpen} aria-label={`${local ? "LOCAL" : "Cloud"}${p?.fixtureAi ? " and FIXTURE" : ""}: ${detail}. Open Behind the world`} title={detail} data-testid="provenance-compact">
      {local && <Badge kind="local">Local</Badge>}
      {ctx.session.net && p?.fixtureAi && <Badge kind="fixture">Fixture</Badge>}
      {ctx.session.net && p && !p.aiConfigured && <Badge kind="info">No AI</Badge>}
    </button>
  );
}

/** Saved status from real acks: Saving… while proposals are in flight, Offline while disconnected. */
function NetSaved({ ctx, onOpen }: { ctx: WorldCtx; onOpen: () => void }) {
  const net = ctx.session.net!;
  const saved = useStore(net.world.saved);
  const status = useStore(net.status);
  const offline = status.status !== "live";
  const state = offline ? "offline" : saved.pending > 0 ? "saving" : "saved";
  const text = state === "offline" ? (status.status === "offline" ? "Offline" : "Reconnecting…") : state === "saving" ? "Saving…" : "Saved";
  const title = state === "saved" ? `Saved on the server · version ${saved.revision}${saved.lastAckMs !== null ? ` · last edit confirmed in ${saved.lastAckMs} ms` : ""}` : state === "saving" ? "Waiting for the server to confirm your change" : "Changes can't be saved until you're back online";
  return (
    <button type="button" className={cx("saved", `saved--${state}`)} onClick={onOpen} aria-label={`${text}. Open history`} title={title} data-testid="saved-status" data-state={state}>
      <span className="saved__dot" aria-hidden="true" />
      <span className="saved__text">{text}</span>
    </button>
  );
}

function ModeSwitch({ mode, onChange, canBuild }: { mode: "build" | "play"; onChange: (m: "build" | "play") => void; canBuild: boolean }) {
  // A mouse / touch switch hands the keyboard back to the world. Otherwise focus stays on the
  // clicked button: the "[E] Drive the tractor" prompt shows but E and WASD go to the button.
  // Two plain toggle buttons (Enter / Space activate), not a radiogroup: arrow keys on a focused
  // switch used to flip the mode while the player was trying to move. Keyboard users keep focus.
  const byPointer = useRef(false);
  const change = (m: "build" | "play") => {
    onChange(m);
    if (!byPointer.current) return;
    byPointer.current = false;
    document.querySelector<HTMLElement>("[data-testid=world-canvas]")?.focus({ preventScroll: true });
  };
  return (
    <div
      className="hud-group hud-mode glass"
      data-mode={mode}
      onPointerDownCapture={() => {
        byPointer.current = true;
      }}
      onKeyDownCapture={() => {
        byPointer.current = false;
      }}
    >
      <div role="group" aria-label="Mode" className="segmented" data-testid="mode-switch">
        {(
          [
            { value: "build", label: "Build", disabled: !canBuild },
            { value: "play", label: "Play", disabled: false },
          ] as const
        ).map((o) => (
          <button key={o.value} type="button" aria-pressed={o.value === mode} disabled={o.disabled} className={cx("segmented__opt", o.value === mode && "is-on")} onClick={() => o.value !== mode && change(o.value)}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function PartyGroup({ ctx, set, mode, sheetOpen }: { ctx: WorldCtx; set: SetHud; mode: "build" | "play"; sheetOpen: boolean }) {
  const settings = useStore(settingsStore);
  const [people, setPeople] = useState<{ id: string; name: string; slot: number; demo: boolean; pos: Vec3 | null }[]>([]);
  const [open, setOpenRaw] = useState(false);
  const countBtn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  // Review P1-13: Escape, an outside press or any dialog / sheet opening closes it; focus returns to the count.
  const setOpen = (v: boolean | ((o: boolean) => boolean)) => setOpenRaw(v);
  const closePop = (refocus: boolean) => {
    setOpenRaw(false);
    if (refocus) countBtn.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!pop.current?.contains(e.target as Node) && !countBtn.current?.contains(e.target as Node)) closePop(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closePop(true);
      }
    };
    // A dialog (scrim) or sheet appearing anywhere closes the popover.
    const mo = new MutationObserver(() => {
      if (document.querySelector(".scrim, .sheet, .btw-dock")) closePop(false);
    });
    mo.observe(document.body, { childList: true, subtree: true });
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", esc, true);
    return () => {
      mo.disconnect();
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", esc, true);
    };
  }, [open]);
  useEffect(() => {
    if (sheetOpen) setOpenRaw(false);
  }, [sheetOpen]);
  const net = ctx.session.net;
  useEffect(() => {
    const read = () => {
      const remotes = ctx.session.players.remotes(performance.now());
      if (net) {
        const pos = new Map(remotes.map((r) => [r.id, r.position] as const));
        setPeople(net.people.get().map((p) => ({ id: p.you ? ctx.person.id : p.sessionId, name: p.connected ? p.name : `${p.name} (reconnecting)`, slot: p.slot, demo: false, pos: p.you ? null : (pos.get(p.sessionId) ?? null) })));
        return;
      }
      setPeople([{ id: ctx.person.id, name: ctx.person.name || "You", slot: ctx.person.look.colourSlot, demo: false, pos: null }, ...remotes.map((r) => ({ id: r.id, name: r.name, slot: r.look.colourSlot, demo: true, pos: r.position }))]);
    };
    read();
    const t = setInterval(read, net ? 500 : 1500);
    return () => clearInterval(t);
  }, [ctx, net]);
  return (
    <div className="hud-group hud-party glass">
      <button ref={countBtn} type="button" className="people-stack" aria-label={`${people.length} ${people.length === 1 ? "person" : "people"} here`} onClick={() => setOpen((o) => !o)} aria-expanded={open} data-testid="people-count" data-count={people.length}>
        {people.slice(0, 4).map((p) => (
          <span key={p.id} className="people-stack__circle" style={{ background: `var(--player-${p.slot})`, color: `var(--player-${p.slot}-on)` }} aria-hidden="true">
            {p.name.slice(0, 1).toUpperCase()}
          </span>
        ))}
        {people.length > 4 && <span className="people-stack__more">+{people.length - 4}</span>}
      </button>
      {open && (
        <div ref={pop} className="popover people-pop" role="dialog" aria-label="People here">
          {net ? (
            <p className="people-pop__caption">Everyone in this world right now.</p>
          ) : (
            <p className="note">
              <Badge kind="local">Local</Badge> Single-player sandbox. The others are demo bots running in this tab, not people.
            </p>
          )}
          <ul className="people" data-testid="people-list">
            {people.map((p) => (
              <li key={p.id} className="people__row">
                <Swatch slot={p.slot} />
                <span className="people__name">
                  {p.name}
                  {p.id === ctx.person.id && <span className="muted"> (you)</span>}
                </span>
                {p.pos && (
                  <Button
                    size="sm"
                    onClick={() => {
                      ctx.view.camera.frame(p.pos!);
                      setOpen(false);
                    }}
                  >
                    Go to {p.name.split(" ")[0]}
                  </Button>
                )}
              </li>
            ))}
          </ul>
          <Button
            size="sm"
            onClick={() => {
              setOpen(false);
              set((s) => ({ ...s, panel: "share" }));
            }}
          >
            Invite people
          </Button>
        </div>
      )}
      {/* Review P1-17: in Play only the people count stays here; Share, sound and settings are in the menu. */}
      {mode === "build" && (
      <>
      <Button variant="primary" size="sm" className="share-btn" onClick={() => set((s) => ({ ...s, panel: "share" }))} aria-label="Share" data-testid="share">
        <Icon.Share size={18} />
        <span className="share-btn__text">Share</span>
      </Button>
      <IconButton label={settings.muted ? "Unmute sound" : "Mute sound"} pressed={settings.muted} onClick={() => updateSettings({ muted: !settings.muted })} className="hide-compact">
        {settings.muted ? <Icon.Mute /> : <Icon.Volume />}
      </IconButton>
      <IconButton label="Settings" onClick={() => set((s) => ({ ...s, panel: "settings" }))} className="hide-compact" data-testid="open-settings">
        <Icon.Settings />
      </IconButton>
      </>
      )}
    </div>
  );
}

// ========================================================================================== feed

function Feed({ hud, set, agentRows }: { hud: HudState; set: SetHud; agentRows?: ReactNode }) {
  const rows = feedVisible(hud.feed);
  return (
    <div
      className="hud-feed"
      role="log"
      aria-label="Activity"
      aria-live="polite"
      onPointerEnter={() => set((s) => ({ ...s, feedPaused: true }))}
      onPointerLeave={() => set((s) => ({ ...s, feedPaused: false }))}
      onFocus={() => set((s) => ({ ...s, feedPaused: true }))}
      onBlur={() => set((s) => ({ ...s, feedPaused: false }))}
      data-testid="feed"
    >
      {/* agent UI: job rows update often, so they are not live-announced (announcements go via the announcer) */}
      {agentRows && <div className="feed-agent" aria-live="off">{agentRows}</div>}
      {rows.map((r) => (
        <div key={r.id} className="feed-row glass-strong">
          <Swatch slot={r.slot} />
          <div className="feed-row__text">
            <strong>{r.actor}</strong>
            <span>{r.what}</span>
          </div>
          <span className="feed-row__state">just now</span>
        </div>
      ))}
      {rows.length > 0 && (
        <button type="button" className="linkish feed-all" onClick={() => set((s) => ({ ...s, tab: "progress", promptCollapsed: false }))}>
          See all
        </button>
      )}
    </div>
  );
}

// ================================================================================== conversation

const TARGET_ICON: Record<Target["kind"], (p: { size?: number }) => ReactNode> = { object: Icon.Block, spot: Icon.Flag, area: Icon.Brush, group: Icon.Group };

function Chips({ ctx, targets, slot }: { ctx: WorldCtx; targets: readonly Target[]; slot: number }) {
  if (!targets.length) return null;
  const shown = targets.slice(0, 6);
  return (
    <ul className="chips" aria-label="Targets" style={playerStyle(slot)}>
      {shown.map((t) => {
        const I = TARGET_ICON[t.kind];
        return (
          <li key={t.id} className="chip" data-testid="target-chip">
            <button
              type="button"
              className="chip__body"
              onClick={() => {
                const p = t.kind === "spot" ? t.point : t.kind === "object" ? (entityCentre(ctx, t.entityId) ?? t.point) : null;
                if (p) ctx.view.camera.frame(p);
              }}
            >
              <I size={14} />
              <span className="chip__label">{t.label}</span>
            </button>
            <button type="button" className="chip__x" aria-label={`Remove target ${t.label}`} onClick={() => ctx.view.removeTarget(t.id)}>
              <Icon.X size={12} />
            </button>
          </li>
        );
      })}
      {targets.length > shown.length && <li className="chip chip--more">+{targets.length - shown.length} more</li>}
    </ul>
  );
}

function Conversation({ ctx, hud, set, promptRef, onSent }: { ctx: WorldCtx; hud: HudState; set: SetHud; promptRef: RefObject<HTMLTextAreaElement | null>; onSent: (c: unknown) => void }) {
  const inputCtx = useInputContext();
  const slot = ctx.person.look.colourSlot;
  const typing = inputCtx === "type" && document.activeElement === promptRef.current;
  const tab = hud.mode === "play" && hud.tab === "agent" ? "team" : hud.tab;
  const draft = tab === "progress" ? "" : hud.drafts[tab];
  const net = ctx.session.net;
  const chatStore = useMemo(() => net?.chat ?? createStore<ChatLine[]>([]), [net]);
  const chat = useStore(chatStore);
  const teamMessages: readonly Message[] = net ? chat.map((c) => ({ id: c.id, from: "person", name: c.name, slot: c.slot, text: c.text, at: c.at })) : hud.teamMessages;
  const messages = tab === "agent" ? hud.agentMessages : teamMessages;
  // agent UI: real jobs for shared worlds (the sandbox keeps its local placeholder below)
  const agent = useAgent(ctx);
  const agentPrompt = useAgentPrompt(agent);
  const agentHasJobs = useAgentHasJobs(agent);
  const recall = useRef(-1);
  const agentBlocked = tab === "agent" && !!agent && !!agentPrompt.disabled;
  const transcriptRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    transcriptRef.current?.scrollTo({ top: 1e6 });
  }, [messages.length, hud.transcriptOpen]);

  // agent UI: submit a real job with the selection frozen now (spec 4.4), plus the attached reference picture.
  const submitAgent = (text: string) => {
    if (!agent || agentBlocked) return;
    recall.current = -1;
    void agent.submit(text, hud.targets, refImage ? { referenceImage: refImage.hash } : {});
    setRefImage(null);
    set((s) => ({ ...s, drafts: { ...s.drafts, agent: "" }, transcriptOpen: true, coach: false }));
    setTimeout(() => ctx.view.clearTargets(), 2000);
  };
  const [refImage, setRefImage] = useState<ReferenceImage | null>(null);
  const [refBusy, setRefBusy] = useState(false);
  const refInput = useRef<HTMLInputElement>(null);
  const attach = async (file: File | undefined) => {
    if (!file || !agent) return;
    setRefBusy(true);
    try {
      const r = await agent.uploadReferenceImage(file);
      setRefImage(r);
      announce("Reference picture attached to your next request.");
    } catch (e) {
      toast(referenceImageCopy(e as AgentApiError));
    } finally {
      setRefBusy(false);
      if (refInput.current) refInput.current.value = "";
    }
  };
  const forked = useForkedWorld(ctx);
  const showRetheme = tab === "agent" && !!agent && forked && !draft.trim() && !agentBlocked;

  const send = () => {
    if (tab === "progress") return;
    const text = draft.trim();
    if (!text) return;
    const now = Date.now();
    const mine: Message = { id: createId("operation"), from: "me", text, at: now, chips: tab === "agent" ? hud.targets.map((t) => t.label) : undefined };
    if (tab === "agent" && agent) {
      submitAgent(text);
      return;
    }
    if (tab === "agent") {
      const frozen = ctx.view.captureSelectionContext();
      onSent(frozen);
      const n = hud.targets.length;
      const reply: Message = {
        id: createId("operation"),
        from: "sandbox",
        text: net
          ? `Agent jobs aren't connected to this screen yet, so nothing was built. Your request${n ? ` and ${n} target${n === 1 ? "" : "s"}` : ""} were captured as a frozen selection (see Behind the world).`
          : `The sandbox has no agent yet, so nothing was built. Your request${n ? ` and ${n} target${n === 1 ? "" : "s"}` : ""} were captured as a frozen selection (see Behind the world).`,
        at: now + 1,
      };
      set((s) => ({ ...s, agentMessages: [...s.agentMessages, mine, reply], drafts: { ...s.drafts, agent: "" }, transcriptOpen: true, coach: false }));
      setTimeout(() => ctx.view.clearTargets(), 2000);
    } else if (net) {
      if (!net.sendChat(text)) {
        toast("You're offline. Your message wasn't sent.");
        return;
      }
      set((s) => ({ ...s, drafts: { ...s.drafts, team: "" }, transcriptOpen: true }));
    } else {
      const first = hud.teamMessages.length === 0;
      const sys: Message = { id: createId("operation"), from: "system", text: "Only you are in this sandbox. The demo bots can't read chat.", at: now + 1 };
      set((s) => ({ ...s, teamMessages: [...s.teamMessages, { ...mine, from: "person", name: ctx.person.name || "You", slot }, ...(first ? [sys] : [])], drafts: { ...s.drafts, team: "" }, transcriptOpen: true }));
    }
    announce(tab === "agent" ? (net ? "Captured. No agent is connected to this screen." : "Sent to the sandbox. No agent is connected.") : "Message sent.");
  };

  const onKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    } else if (e.key === "Escape") {
      e.preventDefault();
      const step = promptEscape(hud, false);
      if (step === "collapseTranscript") set((s) => ({ ...s, transcriptOpen: false }));
      else {
        set((s) => ({ ...s, draftKept: !!draft.trim() }));
        document.querySelector<HTMLCanvasElement>("[data-testid=world-canvas]")?.focus();
      }
    } else if (tab === "agent" && agent && (e.key === "ArrowUp" || e.key === "ArrowDown") && agentPrompt.history.length && (!draft || recall.current >= 0)) {
      // agent UI: recall earlier prompts (Up older, Down newer)
      e.preventDefault();
      const h = agentPrompt.history;
      const i = e.key === "ArrowUp" ? (recall.current < 0 ? h.length - 1 : Math.max(0, recall.current - 1)) : recall.current + 1;
      recall.current = i >= h.length ? -1 : i;
      set((s) => ({ ...s, transcriptOpen: true, drafts: { ...s.drafts, agent: recall.current < 0 ? "" : h[recall.current]! } }));
    } else if (e.key === "ArrowUp" && !draft) {
      set((s) => ({ ...s, transcriptOpen: true }));
    }
  };

  if (hud.promptCollapsed)
    return (
      <div className="hud-conv hud-conv--collapsed">
        <button type="button" className="conv-pill glass" onClick={() => set((s) => ({ ...s, promptCollapsed: false }))} data-testid="prompt-pill">
          {hud.mode === "play" ? "Say something…" : "Tell your agent…"}
          {hud.teamUnread > 0 && <span className="unread">{hud.teamUnread}</span>}
        </button>
      </div>
    );

  const firstBuild = ctx.session.world.worldState.revision <= 1 && !agentHasJobs;
  const placeholder = tab === "agent" && agentBlocked && agent && !agent.aiConfigured() ? "AI isn't set up on this server" : tab === "agent" && agentPrompt.adjusting ? "What should change? Wider, stone instead of wood, turn it around…" : tab === "agent" ? (firstBuild && !hud.targets.length ? "What should we build first?" : "Tell your agent what to build…") : "Say something to everyone…";
  return (
    <section className="hud-conv" aria-label="Conversation" style={playerStyle(slot)}>
      {hud.coach && tab === "agent" && (
        <div className="coach glass-strong">
          Point at something, then tell your agent what to build.
          <IconButton label="Dismiss tip" onClick={() => set((s) => ({ ...s, coach: false }))}>
            <Icon.X size={16} />
          </IconButton>
        </div>
      )}
      {hud.mode === "build" && agent && <AgentClarify agent={agent} />}
      <div className="conv-tabs glass" role="tablist" aria-label="Conversation">
        {(hud.mode === "build" ? (["agent", "team", "progress"] as const) : (["team", "progress"] as const)).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            className={cx("conv-tab", tab === t && "is-on", `conv-tab--${t}`)}
            onClick={() => set((s) => ({ ...s, tab: t, transcriptOpen: s.tab === t ? !s.transcriptOpen : s.transcriptOpen, teamUnread: t === "team" ? 0 : s.teamUnread }))}
            data-testid={`tab-${t}`}
          >
            {t === "agent" ? "My agent" : t === "team" ? "Team chat" : "Progress"}
          </button>
        ))}
        <IconButton label="Collapse" shortcut="Ctrl+." tipSide="top" onClick={() => set((s) => ({ ...s, promptCollapsed: true }))}>
          <Icon.Chevron size={16} />
        </IconButton>
      </div>
      {tab === "progress" && agent ? (
        <AgentProgress agent={agent} onBehind={() => set((s) => ({ ...s, panel: "behind" }))} />
      ) : tab === "progress" ? (
        <div className="conv-progress glass-strong" role="tabpanel" aria-label="Progress">
          <p>{net ? "No agent jobs on this screen yet." : "No agent jobs yet. The sandbox has no agent connected, so nothing runs here."}</p>
          <button type="button" className="linkish" onClick={() => set((s) => ({ ...s, panel: "behind" }))}>
            See how it's made in Behind the world
          </button>
        </div>
      ) : (
        <div className={cx("prompt glass-strong", tab === "team" && "prompt--team")} role="tabpanel">
          {tab === "agent" && agent && hud.transcriptOpen && <AgentTranscript agent={agent} slot={slot} />}
          {tab === "agent" && agent && <AgentNotices agent={agent} />}
          {!(tab === "agent" && agent) && hud.transcriptOpen && messages.length > 0 && (
            <div ref={transcriptRef} className="transcript" aria-label={tab === "agent" ? "My agent transcript" : "Team chat"} data-testid="transcript">
              {messages.map((m) => (
                <div key={m.id} className={cx("msg", `msg--${m.from}`)}>
                  {m.from === "sandbox" && (
                    <span className="msg__who">
                      {net ? (
                        <>
                          <Icon.Spark size={14} /> Build Party
                        </>
                      ) : (
                        <>
                          <Icon.Spark size={14} /> Local sandbox <Badge kind="local">Local</Badge>
                        </>
                      )}
                    </span>
                  )}
                  {m.from === "person" && (
                    <span className="msg__who" style={{ color: `var(--player-${m.slot}-bright)` }}>
                      <Swatch slot={m.slot ?? 1} size={16} /> {m.name}
                    </span>
                  )}
                  {m.chips && m.chips.length > 0 && (
                    <span className="msg__chips">
                      {m.chips.map((c) => (
                        <span key={c} className="chip chip--static">
                          {c}
                        </span>
                      ))}
                    </span>
                  )}
                  <span className="msg__text">{m.text}</span>
                </div>
              ))}
            </div>
          )}
          {tab === "agent" && <Chips ctx={ctx} targets={hud.targets} slot={slot} />}
          {showRetheme && (
            // A fork is the natural place to try an alternate version: these send as ordinary prompts.
            <ul className="chips prompt__suggest" aria-label="Ideas for this fork" data-testid="retheme-suggestions">
              {RETHEME_IDEAS.map((idea) => (
                <li key={idea} className="chip">
                  <button type="button" className="chip__body" onClick={() => submitAgent(idea)} data-testid="retheme-suggestion">
                    <Icon.Spark size={14} />
                    <span className="chip__label">{idea}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {tab === "agent" && refImage && (
            <ul className="chips" aria-label="Reference picture">
              <li className="chip" data-testid="reference-chip">
                <span className="chip__body">
                  <Icon.Image size={14} />
                  <span className="chip__label">
                    Reference picture{refImage.width && refImage.height ? ` ${refImage.width}×${refImage.height}` : ""}
                  </span>
                </span>
                <button type="button" className="chip__x" aria-label="Remove reference picture" onClick={() => setRefImage(null)}>
                  <Icon.X size={12} />
                </button>
              </li>
            </ul>
          )}
          <div className="prompt__row">
            <textarea
              ref={promptRef}
              className={cx("prompt__field", hud.draftKept && !typing && "is-kept")}
              rows={1}
              aria-label={tab === "agent" ? "Tell your agent what to build" : "Say something to everyone"}
              placeholder={placeholder}
              value={draft}
              onChange={(e) => set((s) => ({ ...s, drafts: { ...s.drafts, [tab]: e.target.value }, draftKept: false }))}
              onKeyDown={onKey}
              onFocus={() => set((s) => ({ ...s, draftKept: false }))}
              disabled={agentBlocked}
              data-testid="prompt-field"
            />
            {tab === "agent" && agent?.referenceImagesEnabled() && (
              <>
                <input ref={refInput} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => void attach(e.target.files?.[0])} data-testid="reference-input" />
                <IconButton label={refImage ? "Replace the reference picture" : "Attach a reference picture (PNG, JPEG or WebP, up to 4 MB)"} tipSide="top" disabled={refBusy || agentBlocked} onClick={() => refInput.current?.click()} data-testid="reference-attach">
                  <Icon.Image />
                </IconButton>
              </>
            )}
            <Button variant={tab === "agent" ? "primary" : "secondary"} onClick={send} disabled={!draft.trim() || agentBlocked} data-testid="send">
              {tab === "agent" ? "Build it" : "Send"}
            </Button>
          </div>
          <p className="prompt__hint">
            {hud.draftKept && !typing ? "Draft kept. Enter to continue." : typing ? "Esc back to walking" : tab === "agent" ? "Only you and your agent see this" : "Everyone here sees this"}
          </p>
        </div>
      )}
    </section>
  );
}

/** Prompt ideas offered in a forked world (re-theme is an agent capability; these are ordinary prompts). */
const RETHEME_IDEAS = ["Make this world sci-fi", "Underwater version"] as const;

/** True when this shared world is a fork or remix of another (from the server's lineage). */
function useForkedWorld(ctx: WorldCtx): boolean {
  const [forked, setForked] = useState(false);
  const net = ctx.session.net;
  useEffect(() => {
    if (!net) return;
    let live = true;
    void import("../branching/api")
      .then(({ branchingApi }) => branchingApi.worldLineage(net.worldId))
      .then((l) => {
        const find = (n: LineageNodeDto): LineageNodeDto | null => (n.current ? n : n.children.reduce<LineageNodeDto | null>((hit, c) => hit ?? find(c), null));
        const me = find(l.root);
        if (live) setForked(!!me && me.kind !== "origin");
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [net]);
  return forked;
}

/** Whether this player has asked their agent for anything in this world yet. */
function useAgentHasJobs(agent: ReturnType<typeof useAgent>): boolean {
  const s = useAgentState(agent ?? NO_AGENT) as { jobs?: Record<string, { mine: boolean }> };
  return Object.values(s.jobs ?? {}).some((j) => j.mine);
}
const NO_AGENT = { store: createStore({ jobs: {} }) } as never;

// ===================================================================================== tool rail

function ToolRail({ ctx, hud, gizmoMode, set }: { ctx: WorldCtx; hud: HudState; gizmoMode: GizmoMode; set: SetHud }) {
  const { view } = ctx;
  const [snap, setSnap] = useState(view.snap().grid !== null);
  const [colours, setColours] = useState(false);
  const swatchPop = useRailPopover(colours, () => setColours(false), { grow: "down" });
  const role = useRole(ctx);
  const canEdit = EDIT_ROLES.includes(role);
  if (!canEdit) return null;
  const sel = hud.selection.length;
  return (
    <div className="hud-tools">
      {sel > 0 && (
        <div className="quick glass" role="toolbar" aria-label="Selection actions" data-testid="quick-actions">
          <IconButton label="Move" shortcut="G" pressed={gizmoMode === "move"} tipSide="left" onClick={() => view.setGizmoMode("move")}>
            <Icon.Move />
          </IconButton>
          <IconButton label="Rotate" shortcut="R" pressed={gizmoMode === "rotate"} tipSide="left" onClick={() => view.setGizmoMode("rotate")}>
            <Icon.Rotate />
          </IconButton>
          <IconButton label="Scale" shortcut="X" pressed={gizmoMode === "scale"} tipSide="left" onClick={() => view.setGizmoMode("scale")}>
            <Icon.Scale />
          </IconButton>
          <IconButton label="Duplicate" shortcut="Ctrl+D" tipSide="left" onClick={() => void view.duplicateSelection()} data-testid="duplicate">
            <Icon.Copy />
          </IconButton>
          <IconButton label="Delete" shortcut="Delete" tipSide="left" onClick={() => void view.deleteSelection()} data-testid="delete">
            <Icon.Trash />
          </IconButton>
          <span className="pop-anchor" ref={swatchPop.anchorRef}>
            <IconButton label="Material" shortcut="M" tipSide="left" pressed={colours} onClick={() => setColours((c) => !c)} data-testid="material">
              <Icon.Palette />
            </IconButton>
            {colours && (
              <div ref={swatchPop.popRef} style={swatchPop.style} className="popover swatch-pop" role="dialog" aria-label="Material">
                {MATERIALS.map((m) => (
                  <button
                    key={m.name}
                    type="button"
                    className="mat-swatch"
                    style={{ background: m.hex }}
                    aria-label={m.name}
                    title={m.name}
                    onClick={() => {
                      void view.recolourSelection(m.hex);
                      setColours(false);
                    }}
                  />
                ))}
              </div>
            )}
          </span>
          <IconButton label="Inspector" shortcut="I" tipSide="left" onClick={() => set((s) => ({ ...s, panel: "inspector" }))} data-testid="open-inspector">
            <Icon.Eye />
          </IconButton>
        </div>
      )}
      <div className="tools glass" role="toolbar" aria-label="Targeting tools" style={playerStyle(ctx.person.look.colourSlot)}>
        {TOOLS.map((t) => (
          <IconButton key={t.tool} label={t.label} shortcut={t.key} pressed={hud.tool === t.tool} tipSide="left" onClick={() => view.setTool(t.tool)} data-testid={`tool-${t.tool}`}>
            {t.icon({ size: 20 })}
          </IconButton>
        ))}
        <IconButton
          label={snap ? "Snapping on" : "Snapping off"}
          shortcut="N"
          pressed={snap}
          tipSide="left"
          onClick={() => {
            const on = !snap;
            view.setSnap(on ? { grid: 0.5, angle: 15 } : { grid: null, angle: null });
            setSnap(on);
          }}
        >
          <Icon.Magnet size={24} />
        </IconButton>
        <IconButton label="Find something in this world" shortcut="Ctrl+F" tipSide="left" onClick={() => set((s) => ({ ...s, panel: "find" }))}>
          <Icon.Find />
        </IconButton>
        {ctx.session.net && <TerrainBrush ctx={ctx} /> /* agent UI: terrain brush (shared worlds) */}
      </div>
      <div className="undo glass">
        <IconButton label={hud.undo.canUndo ? `Undo: ${hud.undo.undoLabel ?? "last change"}` : "Nothing to undo"} shortcut="Ctrl+Z" tipSide="left" aria-disabled={!hud.undo.canUndo} onClick={() => hud.undo.canUndo && void view.undo()} data-testid="undo">
          <Icon.Undo />
        </IconButton>
        <IconButton label={hud.undo.canRedo ? `Redo: ${hud.undo.redoLabel ?? "last change"}` : "Nothing to redo"} shortcut="Ctrl+Shift+Z" tipSide="left" aria-disabled={!hud.undo.canRedo} onClick={() => hud.undo.canRedo && void view.redo()} data-testid="redo">
          <Icon.Redo />
        </IconButton>
      </div>
    </div>
  );
}

// ====================================================================================== controls

const BUILD_KEYS: [string, string][] = [
  ["W A S D or arrows", "Move"],
  ["Space", "Jump"],
  ["Shift", "Run"],
  ["Right mouse drag", "Look around"],
  ["Wheel", "Zoom"],
  ["Click", "Select"],
  ["1 2 3 4", "Select, mark a spot, paint an area, group"],
  ["Enter", "Talk to your agent"],
  ["T", "Team chat"],
  ["G R X", "Move, rotate, scale the selection"],
  ["Ctrl+Z, Ctrl+Shift+Z", "Undo, redo"],
  ["F", "Fly camera on or off"],
  ["H", "Hide the HUD"],
];
const PLAY_KEYS: [string, string][] = [
  ["W A S D", "Move"],
  ["Space", "Jump"],
  ["Shift", "Run"],
  ["Mouse", "Look (click the world to lock, Esc to release)"],
  ["E", "Interact, ride, pick up"],
  ["Enter", "Team chat"],
  ["Tab (hold)", "Scoreboard. F6 reaches the HUD."],
];

function ControlsOverlay({ hud, set }: { hud: HudState; set: SetHud }) {
  const touch = hud.touch;
  const close = () => {
    set((s) => ({ ...s, controlsOpen: false }));
    updateSettings({ controlsSeen: true });
  };
  if (!hud.controlsOpen)
    return (
      <div className="hud-controls">
        <IconButton label="Controls" shortcut="F1" tipSide="right" onClick={() => set((s) => ({ ...s, controlsOpen: true }))} className="glass-btn" data-testid="controls-button">
          <Icon.Help />
        </IconButton>
      </div>
    );
  return (
    <section className="hud-controls controls-card glass" aria-label="Controls" data-testid="controls">
      <header className="controls-card__head">
        <h2>{hud.mode === "build" ? "Build controls" : "Play controls"}</h2>
        <IconButton label="Close controls" tipSide="top" onClick={close}>
          <Icon.X size={16} />
        </IconButton>
      </header>
      {touch ? (
        <ul className="touch-legend">
          <li>Left thumb stick: Move</li>
          <li>Right side drag: Look</li>
          <li>Jump and Use buttons</li>
          <li>Flying: hold Fly up or Fly down</li>
        </ul>
      ) : (
        <table className="keys">
          <tbody>
            {(hud.mode === "build" ? BUILD_KEYS : PLAY_KEYS).map(([k, v]) => (
              <tr key={k}>
                <th scope="row">
                  <kbd>{k}</kbd>
                </th>
                <td>{v}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

// ====================================================================================== settings

const TIMES: { value: string; label: string; hour: number }[] = [
  { value: "dawn", label: "Dawn", hour: 6.5 },
  { value: "day", label: "Day", hour: 12 },
  { value: "sunset", label: "Sunset", hour: 18.5 },
  { value: "night", label: "Night", hour: 22.5 },
];

function SettingsSheet({ ctx, onClose }: { ctx: WorldCtx; onClose: () => void }) {
  const s = useStore(settingsStore);
  const agent = useAgent(ctx);
  const env = ctx.session.world.worldState.environment;
  const [weather, setWeather] = useState(env.weather.kind);
  const [time, setTime] = useState(TIMES.reduce((best, t) => (Math.abs(t.hour - env.timeOfDay) < Math.abs(best.hour - env.timeOfDay) ? t : best), TIMES[2]!).value);
  return (
    <Sheet title="Settings" onClose={onClose} testId="settings">
      <h3 className="subhead">World</h3>
      {ctx.session.net ? (
        <p className="note">Shared world: everyone here sees these changes. They're normal undoable edits.</p>
      ) : (
        <p className="note">
          <Badge kind="local">Local</Badge> Sandbox only. These are undoable world edits; in a shared world your agent changes them.
        </p>
      )}
      <span className="field-row__label">Weather</span>
      <Segmented
        label="Weather"
        value={weather}
        testId="weather"
        onChange={(k) => {
          setWeather(k);
          void ctx.session.setWeather(k, k === "clear" ? 0 : 0.8).then((r) => !r.ok && r.kind !== "nothing" && toast(r.message));
          announce(k === "clear" ? "Clear skies" : k === "snow" ? "Snow. The lake freezes." : k === "rain" ? "Rain" : "Fog");
        }}
        options={[
          { value: "clear", label: "Clear" },
          { value: "rain", label: "Rain" },
          { value: "snow", label: "Snow" },
          { value: "fog", label: "Fog" },
        ]}
      />
      <span className="field-row__label">Time of day</span>
      <Segmented
        label="Time of day"
        value={time}
        testId="time-of-day"
        onChange={(v) => {
          setTime(v);
          void ctx.session.setTimeOfDay(TIMES.find((t) => t.value === v)!.hour).then((r) => !r.ok && r.kind !== "nothing" && toast(r.message));
        }}
        options={TIMES}
      />
      <DetailedModelsSetting agent={agent} userId={ctx.person.id} />
      <h3 className="subhead">Comfort</h3>
      <Switch label="Reduce motion" helper="Fewer camera moves, bounces and particles." checked={effectiveReducedMotion(s)} onChange={(v) => updateSettings({ reducedMotion: v })} testId="reduce-motion" />
      <Switch label="Reduce transparency" helper="Solid HUD backgrounds." checked={s.reduceTransparency} onChange={(v) => updateSettings({ reduceTransparency: v })} testId="reduce-transparency" />
      <Switch label="Bigger labels" checked={s.biggerLabels} onChange={(v) => updateSettings({ biggerLabels: v })} />
      <h3 className="subhead">Sound</h3>
      <Switch label="Mute" checked={s.muted} onChange={(v) => updateSettings({ muted: v })} />
      <Slider label="Effects" value={s.effects} min={0} max={1} step={0.05} onChange={(v) => updateSettings({ effects: v })} format={(v) => `${Math.round(v * 100)}%`} />
      <Slider label="Ambience" value={s.ambience} min={0} max={1} step={0.05} onChange={(v) => updateSettings({ ambience: v })} format={(v) => `${Math.round(v * 100)}%`} />
      <SoundSettings /> {/* gameplay audio (src/audio) */}
      <h3 className="subhead">Controls</h3>
      <Slider label="Look sensitivity" value={s.lookSensitivity} min={0.3} max={2.5} step={0.1} onChange={(v) => updateSettings({ lookSensitivity: v })} format={(v) => `${v.toFixed(1)}x`} />
      <Switch label="Invert vertical look" checked={s.invertY} onChange={(v) => updateSettings({ invertY: v })} />
      <Switch label="Left-handed touch layout" checked={s.leftHanded} onChange={(v) => updateSettings({ leftHanded: v })} />
      <h3 className="subhead">Graphics</h3>
      <Segmented
        label="Quality"
        value={s.quality}
        onChange={(q) => updateSettings({ quality: q })}
        options={[
          { value: "auto", label: "Auto" },
          { value: "smooth", label: "Smooth" },
          { value: "pretty", label: "Pretty" },
        ]}
      />
      <WorldOwnerSettings ctx={ctx} />
    </Sheet>
  );
}

/** Owner-only "This world" block in Settings (shared worlds): rename, transfer ownership, delete. */
function WorldOwnerSettings({ ctx }: { ctx: WorldCtx }) {
  const role = useRole(ctx);
  const net = ctx.session.net;
  const title = useWorldTitle(net?.worldId ?? null, ctx.worldName);
  const [open, setOpen] = useState<"rename" | "transfer" | "delete" | null>(null);
  if (!net || role !== "owner") return null;
  return (
    <>
      <h3 className="subhead">This world</h3>
      <p className="muted">Only you, the owner, see these.</p>
      <div className="settings-actions" data-testid="world-owner-settings">
        <Button variant="secondary" size="sm" onClick={() => setOpen("rename")} data-testid="world-rename">
          Rename…
        </Button>
        <Button variant="secondary" size="sm" onClick={() => setOpen("transfer")} data-testid="world-transfer">
          Transfer ownership…
        </Button>
        <Button variant="danger" size="sm" onClick={() => setOpen("delete")} data-testid="world-delete">
          Delete world…
        </Button>
      </div>
      {open === "rename" && <RenameWorldDialog api={net.api} worldId={net.worldId} title={title} onClose={() => setOpen(null)} onRenamed={(t) => toast(`Renamed to ${t}.`)} />}
      {open === "transfer" && <TransferOwnershipDialog api={net.api} worldId={net.worldId} title={title} myId={net.players.identity().id} onClose={() => setOpen(null)} onTransferred={() => undefined} />}
      {open === "delete" && <DeleteWorldDialog api={net.api} worldId={net.worldId} title={title} onClose={() => setOpen(null)} onDeleted={() => navigate("/")} />}
    </>
  );
}

// ===================================================================================== inspector

function useWorldRevision(ctx: WorldCtx): number {
  const [rev, setRev] = useState(0);
  useEffect(() => ctx.session.world.subscribe(() => setRev((r) => r + 1)), [ctx]);
  return rev;
}

function Inspector({ ctx, hud, onClose }: { ctx: WorldCtx; hud: HudState; onClose: () => void }) {
  useWorldRevision(ctx);
  const ids = hud.selection;
  const state = ctx.session.world.worldState;
  const e: Entity | undefined = ids.length === 1 ? state.entities[ids[0]!] : undefined;
  const [name, setName] = useState(e?.name ?? "");
  useEffect(() => setName(e?.name ?? ""), [e?.id, e?.name]);
  const role = useRole(ctx);
  const canEdit = EDIT_ROLES.includes(role);
  if (ids.length === 0)
    return (
      <Sheet title="Inspector" onClose={onClose} testId="inspector">
        <p className="muted">Select something to see its details.</p>
      </Sheet>
    );
  const propose = (changes: ClientProposal["changes"], label: string) =>
    void ctx.session.world.propose(proposalFor(ctx, changes, label)).then((r) => {
      if (!r.ok && r.kind !== "nothing") toast(r.message);
    });
  if (!e) return <MultiInspector ctx={ctx} ids={ids} canEdit={canEdit} propose={propose} onClose={onClose} />;
  const rename = () => {
    const v = name.trim().slice(0, 40);
    if (v && v !== e.name) propose([{ op: "set", id: e.id, field: "name", before: e.name, value: v }] as ClientProposal["changes"], `Rename ${e.name} to ${v}`);
  };
  const setTransform = (part: "position" | "scale", axis: 0 | 1 | 2, v: number) => {
    if (!Number.isFinite(v)) return;
    const vec = [...e.transform[part]] as [number, number, number];
    const next = part === "scale" ? Math.min(100, Math.max(0.05, Math.round(v * 100) / 100)) : Math.round(v * 100) / 100;
    if (vec[axis] === next) return;
    vec[axis] = next;
    propose([{ op: "move", id: e.id, transform: { ...e.transform, [part]: vec }, before: { parent: e.parent, transform: e.transform } }] as ClientProposal["changes"], part === "scale" ? `Resize ${e.name}` : `Move ${e.name}`);
  };
  const author = nameOf(ctx, e.author.userId);
  const last = Object.values((e.lastEdits ?? {}) as Record<string, { userId: string; revision: number } | undefined>)
    .filter((s): s is { userId: string; revision: number } => !!s)
    .sort((a, b) => b.revision - a.revision)[0];
  const lastEditor = last ? nameOf(ctx, last.userId) : null;
  const changes = entityChanges(ctx.session.world.history, e.id, 12);
  const axisField = (part: "position" | "scale", a: "X" | "Y" | "Z", i: number) => (
    <label key={`${part}-${a}`} className="field field--num">
      <span className="field__label">
        {a} {part === "position" ? "(m)" : "(×)"}
      </span>
      <input
        className="text-field mono"
        type="number"
        step={part === "position" ? 0.5 : 0.1}
        min={part === "scale" ? 0.05 : undefined}
        disabled={!canEdit}
        defaultValue={e.transform[part][i]!.toFixed(2)}
        key={`${e.id}-${part}-${e.transform[part][i]}`}
        aria-label={`${part === "position" ? "Position" : "Scale"} ${a}`}
        onBlur={(ev) => setTransform(part, i as 0 | 1 | 2, Number(ev.target.value))}
        onKeyDown={(ev) => ev.key === "Enter" && setTransform(part, i as 0 | 1 | 2, Number((ev.target as HTMLInputElement).value))}
        data-testid={`inspector-${part}-${a.toLowerCase()}`}
      />
    </label>
  );
  return (
    <Sheet title={e.name} onClose={onClose} testId="inspector">
      <label className="field">
        <span className="field__label">Name</span>
        <input className="text-field" maxLength={40} placeholder="Name this" value={name} disabled={!canEdit} onChange={(ev) => setName(ev.target.value)} onBlur={rename} onKeyDown={(ev) => ev.key === "Enter" && rename()} />
      </label>
      <p className="muted">
        {e.type} {e.parent ? `· part of ${state.entities[e.parent]?.name ?? "an assembly"}` : ""}
      </p>
      <h3 className="subhead">Made by</h3>
      <p data-testid="inspector-author">
        {author}
        {e.author.via === "agent" ? " (agent)" : ""} {e.author.userId === "usr_sandbox_seed" ? <Badge kind="fixture">Fixture</Badge> : !ctx.session.net ? <Badge kind="local">Local</Badge> : null}
        <span className="muted"> · version {e.createdAt}</span>
      </p>
      {lastEditor && last && (
        <p className="muted" data-testid="inspector-last-editor">
          Last changed by {lastEditor} in version {last.revision}
        </p>
      )}
      <h3 className="subhead">Position</h3>
      <div className="xyz">{(["X", "Y", "Z"] as const).map((a, i) => axisField("position", a, i))}</div>
      <h3 className="subhead">Scale</h3>
      <div className="xyz">{(["X", "Y", "Z"] as const).map((a, i) => axisField("scale", a, i))}</div>
      <p className="muted inspector__hint">Every change here is a normal edit: Ctrl+Z undoes it.</p>
      <h3 className="subhead">Look</h3>
      <div className="mat-grid">
        {MATERIALS.map((m) => (
          <button key={m.name} type="button" className={cx("mat-swatch", e.material.baseColour.toUpperCase() === m.hex.toUpperCase() && "is-on")} style={{ background: m.hex }} aria-label={m.name} aria-pressed={e.material.baseColour.toUpperCase() === m.hex.toUpperCase()} title={m.name} disabled={!canEdit} onClick={() => void ctx.view.recolourSelection(m.hex)} />
        ))}
      </div>
      <h3 className="subhead">Behaviours</h3>
      {e.behaviours.length ? (
        <ul className="inspector-list" data-testid="inspector-behaviours">
          {e.behaviours.map((b) => {
            const info = behaviourInfo(b);
            return (
              <li key={b.key} className="inspector-list__row" data-behaviour={b.key}>
                <strong>{info.name}</strong>
                {!info.enabled && <span className="muted"> (off)</span>}
                <span className="muted inspector-list__desc">{info.description}</span>
                {info.params.length > 0 && (
                  <span className="mono inspector-list__params">
                    {info.params.map((p) => `${p.label} ${p.value}`).join(" · ")}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="muted">No behaviours yet. Ask your agent to make it move, open or ride.</p>
      )}
      <h3 className="subhead">History</h3>
      {changes.length ? (
        <ul className="inspector-list" data-testid="inspector-history">
          {changes.map((c) => (
            <li key={c.operationId} className="inspector-list__row">
              <span>
                <strong>{nameOf(ctx, c.userId)}</strong>
                {c.via === "agent" ? " (agent)" : ""} · {c.label || CHANGE_WORDS[c.kind]}
              </span>
              <span className="muted inspector-list__desc">
                Version {c.revision}
                {c.at ? ` · ${new Date(c.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No changes to it {ctx.session.net ? "since you opened this world" : "in this tab"}.</p>
      )}
      <p className="muted inspector__hint">{ctx.session.net ? "Changes since you opened this world. Older versions are in History." : "Changes made in this tab."}</p>
      {canEdit && (
        <div className="row">
          <Button onClick={() => void ctx.view.duplicateSelection()}>Duplicate</Button>
          <Button variant="danger" onClick={() => void ctx.view.deleteSelection()}>
            Delete {e.name}
          </Button>
        </div>
      )}
    </Sheet>
  );
}

const CHANGE_WORDS: Record<EntityChange["kind"], string> = { created: "Made it", changed: "Changed it", moved: "Moved it", deleted: "Deleted it", behaviour: "Changed a behaviour", undo: "Undid a change", redo: "Redid a change" };

/** Several things selected: the fields they share (colour, delete, move together). */
function MultiInspector({ ctx, ids, canEdit, propose, onClose }: { ctx: WorldCtx; ids: readonly string[]; canEdit: boolean; propose: (c: ClientProposal["changes"], label: string) => void; onClose: () => void }) {
  const state = ctx.session.world.worldState;
  const list = ids.map((id) => state.entities[id]).filter((x): x is Entity => !!x);
  // Move roots only: a child moves with its selected parent.
  const sel = new Set(list.map((x) => x.id));
  const roots = list.filter((x) => !x.parent || !sel.has(x.parent));
  const colours = new Set(list.map((x) => x.material.baseColour.toUpperCase()));
  const shared = colours.size === 1 ? [...colours][0]! : null;
  const [offset, setOffset] = useState<[number, number, number]>([0, 0, 0]);
  const moveAll = () => {
    if (offset.every((v) => v === 0) || !roots.length) return;
    propose(
      roots.map((x) => ({ op: "move", id: x.id, transform: { ...x.transform, position: x.transform.position.map((v, i) => Math.round((v + offset[i]!) * 100) / 100) as [number, number, number] }, before: { parent: x.parent, transform: x.transform } })) as ClientProposal["changes"],
      `Move ${list.length} things`,
    );
    setOffset([0, 0, 0]);
  };
  const types = [...new Set(list.map((x) => x.type))];
  return (
    <Sheet title={`${list.length} things selected`} onClose={onClose} testId="inspector">
      <p className="muted" data-testid="inspector-multi">
        {types.slice(0, 4).join(", ")}
        {types.length > 4 ? "…" : ""}
      </p>
      <ul className="inspector-list">
        {list.slice(0, 8).map((x) => (
          <li key={x.id} className="inspector-list__row">
            {x.name}
          </li>
        ))}
        {list.length > 8 && <li className="muted">and {list.length - 8} more</li>}
      </ul>
      <h3 className="subhead">Colour</h3>
      <p className="muted">{shared ? "They all share one colour." : "They have different colours. Pick one for all of them."}</p>
      <div className="mat-grid">
        {MATERIALS.map((m) => (
          <button key={m.name} type="button" className={cx("mat-swatch", shared === m.hex.toUpperCase() && "is-on")} style={{ background: m.hex }} aria-label={`${m.name} for all`} aria-pressed={shared === m.hex.toUpperCase()} title={m.name} disabled={!canEdit} onClick={() => void ctx.view.recolourSelection(m.hex)} />
        ))}
      </div>
      {canEdit && (
        <>
          <h3 className="subhead">Move together</h3>
          <div className="xyz">
            {(["X", "Y", "Z"] as const).map((a, i) => (
              <label key={a} className="field field--num">
                <span className="field__label">{a} (m)</span>
                <input
                  className="text-field mono"
                  type="number"
                  step={0.5}
                  value={offset[i]}
                  aria-label={`Move all along ${a}, metres`}
                  onChange={(ev) => {
                    const v = Number(ev.target.value);
                    setOffset((o) => o.map((x, k) => (k === i ? (Number.isFinite(v) ? v : 0) : x)) as [number, number, number]);
                  }}
                  onKeyDown={(ev) => ev.key === "Enter" && moveAll()}
                  data-testid={`inspector-group-${a.toLowerCase()}`}
                />
              </label>
            ))}
          </div>
          <div className="row">
            <Button onClick={moveAll} disabled={offset.every((v) => v === 0)} data-testid="inspector-group-move">
              Move all
            </Button>
            <Button variant="danger" onClick={() => void ctx.view.deleteSelection()} data-testid="inspector-group-delete">
              Delete all {list.length}
            </Button>
          </div>
          <p className="muted inspector__hint">One undoable change for the whole group.</p>
        </>
      )}
    </Sheet>
  );
}

// ========================================================================================== find

function FindSheet({ ctx, onClose }: { ctx: WorldCtx; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const all = useMemo(
    () =>
      Object.values(ctx.session.world.worldState.entities)
        .filter((e) => !e.tags.includes("hidden"))
        .map((e) => ({ id: e.id, name: e.name, type: e.type }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [ctx],
  );
  const list = all.filter((x) => x.name.toLowerCase().includes(q.toLowerCase())).slice(0, 50);
  const choose = (id: string) => {
    ctx.view.select([id]);
    const c = entityCentre(ctx, id);
    if (c) ctx.view.camera.frame(c);
    onClose();
  };
  return (
    <Sheet title="Find something in this world" onClose={onClose} testId="find">
      <input
        className="text-field"
        aria-label="Filter"
        placeholder="Type a name"
        value={q}
        data-autofocus
        onChange={(e) => {
          setQ(e.target.value);
          setActive(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") setActive((a) => Math.min(list.length - 1, a + 1));
          else if (e.key === "ArrowUp") setActive((a) => Math.max(0, a - 1));
          else if (e.key === "Enter" && list[active]) choose(list[active]!.id);
        }}
        aria-controls="find-list"
        aria-activedescendant={list[active] ? `find-${list[active]!.id}` : undefined}
      />
      <ul id="find-list" role="listbox" aria-label="Things" className="find-list">
        {list.map((x, i) => (
          <li key={x.id} id={`find-${x.id}`} role="option" aria-selected={i === active} className={cx("find-list__item", i === active && "is-on")} onClick={() => choose(x.id)}>
            {x.name} <span className="muted">{x.type}</span>
          </li>
        ))}
        {list.length === 0 && <li className="muted">Nothing called that here.</li>}
      </ul>
    </Sheet>
  );
}

// ========================================================================================== look

function LookSheet({ ctx, onClose }: { ctx: WorldCtx; onClose: () => void }) {
  const person = useStore(personStore);
  const [look, setLook] = useState(person.look);
  const apply = (l: typeof look) => {
    setLook(l);
    personStore.set((p) => ({ ...p, look: l }));
    ctx.session.players.setIdentity({ ...ctx.session.players.identity(), look: l });
    // Shared worlds: the profile lives on the server (others see it from your next join).
    if (ctx.session.net) void ctx.session.net.api.updateProfile({ avatar: avatarOf(l) }).catch(() => toast("Couldn't save your look. Try again."));
  };
  return (
    <Sheet title="Your look" onClose={onClose} testId="look">
      <div className="avatar-editor">
        <AvatarPreviewCanvas look={look} />
        <div className="avatar-editor__opts">
          <OptionGroup label="Body shape" value={look.body} options={BODY_OPTIONS} onChange={(body) => apply({ ...look, body })} />
          <OptionGroup label="Hat" value={look.hat} options={HAT_OPTIONS} onChange={(hat) => apply({ ...look, hat })} />
          <OptionGroup label="Face" value={look.face} options={FACE_OPTIONS} onChange={(face) => apply({ ...look, face })} />
          <Button size="sm" onClick={() => apply(randomLook(look.colourSlot))}>
            Surprise me
          </Button>
        </div>
      </div>
    </Sheet>
  );
}

// ================================================================================ history/behind

function WorldHistory({ ctx, onClose }: { ctx: WorldCtx; onClose: () => void }) {
  const rev = useWorldRevision(ctx);
  const net = ctx.session.net;
  const [serverRows, setServerRows] = useState<HistoryRow[] | null>(null);
  useEffect(() => {
    if (!net) return;
    const s = ctx.session.world.worldState;
    let live = true;
    net.api
      .revisions(s.worldId, s.branchId, { limit: 50 })
      .then((list) => {
        if (!live) return;
        setServerRows(
          list.revisions.map((r) => ({
            operationId: r.operationIds[0] ?? r.revisionId,
            revision: r.revision,
            label: r.label || (r.revision === 1 ? "World created" : "Change"),
            userId: r.author?.userId ?? "",
            displayName: r.author?.displayName ?? "Build Party",
            via: "manual",
            kind: "edit",
            at: Date.parse(r.createdAt),
            authorSlot: r.author ? slotOfColour(r.author.colour) : 1,
          })) as HistoryRow[],
        );
      })
      .catch(() => live && setServerRows([]));
    return () => {
      live = false;
    };
    // Refetch as new versions land.
  }, [net, rev, ctx]);
  if (net) {
    const later = () => toast("Visiting, comparing and restoring versions aren't connected to this screen yet. Every version is kept on the server.");
    return <HistoryPanel rows={serverRows ?? []} local={false} onClose={onClose} onVisit={later} onCompare={later} onRestore={later} onFork={later} onName={later} />;
  }
  const rows: HistoryRow[] = ctx.session.world.history
    .filter((h) => h.actor.userId !== "usr_sandbox_seed")
    .map((h) => ({
      operationId: h.operationId,
      revision: h.revision,
      label: h.label || "Change",
      userId: h.actor.userId,
      displayName: ctx.names.get(h.actor.userId) ?? "You",
      via: h.actor.via,
      kind: h.compensates ? (h.compensates.kind === "redo" ? "redo" : "undo") : "edit",
      at: h.timestamp ?? Date.now(),
      authorSlot: ctx.person.look.colourSlot,
    })) as HistoryRow[];
  const later = () => toast("Visiting, comparing and restoring versions need the Build Party server.");
  return <HistoryPanel rows={rows} local onClose={onClose} onVisit={later} onCompare={later} onRestore={later} onFork={later} onName={later} />;
}

function WorldBehind({ ctx, lastContext, onClose }: { ctx: WorldCtx; lastContext: unknown; onClose: () => void }) {
  const st = ctx.view.debugState();
  const net = ctx.session.net;
  const people = useStore(useMemo(() => net?.people ?? createStore<Participant[]>([]), [net]));
  const agent = useAgent(ctx); // agent UI: live panel for shared worlds
  if (agent) return <LiveBehind ctx={ctx} agent={agent} onClose={onClose} />;
  if (net) {
    const cfg = ctx.config?.provenance;
    const prov = provenanceOf(ctx.config);
    const saved = net.world.saved.get();
    const data: BehindData = {
      provenance: prov && !prov.localStorage ? "cloud" : "local",
      revision: ctx.session.world.worldState.revision,
      revisionId: net.world.manifestHash ?? "unknown",
      objects: st.entities + st.instances,
      saved: saved.pending ? "Saving…" : `Saved on the server (version ${saved.revision})`,
      builders: people.map((p) => ({ name: `${p.name}${p.you ? " (you)" : ""}`, slot: p.slot, role: p.role[0]!.toUpperCase() + p.role.slice(1), ping: p.connected ? "live" : "reconnecting", holding: "" })),
      jobs: [],
      providers: [
        { role: "Storage", value: prov?.storageLabel ?? "server", badge: prov && !prov.localStorage ? "cloud" : "local" },
        { role: "Agent", value: prov ? `${prov.aiLabel}${cfg?.ai.model ? ` (${cfg.ai.model})` : ""}` : "unknown", badge: prov?.fixtureAi ? "fixture" : prov && !prov.localStorage ? "cloud" : "local" },
        { role: "Physics", value: "Rapier character controller (server authority, client prediction)", badge: "local" },
        { role: "Room", value: `${net.conn.wire.downMsgs} messages in, ${net.conn.wire.upMsgs} out`, badge: "local" },
      ],
      checkpoints: [],
      incidents: [],
      timings: { plan: 0, build: 0, check: 0, save: saved.lastAckMs ?? 0, frameMs: st.stats.frameMs },
      validation: [],
    };
    return (
      <div className="btw-dock">
        <BehindTheWorld data={data} onClose={onClose} />
      </div>
    );
  }
  const data: BehindData = {
    provenance: "local",
    revision: ctx.session.world.worldState.revision,
    revisionId: `rev_local_${ctx.session.world.worldState.revision}`,
    objects: st.entities + st.instances,
    saved: "Saved (in this tab only)",
    builders: [{ name: `${ctx.person.name || "You"} (you)`, slot: ctx.person.look.colourSlot, role: "Owner", ping: "0 ms", holding: st.selection.length ? `Selecting ${st.selection.length}` : "Walking around" }],
    jobs: [],
    providers: [
      { role: "Planning", value: "not connected", badge: "local" },
      { role: "Geometry", value: "built-in placeholder shapes", badge: "local" },
      { role: "Storage", value: "memory (this tab)", badge: "local" },
      { role: "Physics", value: "temporary kinematic walker", badge: "local" },
    ],
    checkpoints: [],
    incidents: [],
    timings: { plan: 0, build: 0, check: 0, save: 0, frameMs: st.stats.frameMs },
    validation: [],
  };
  return (
    <div className="btw-dock">
      <BehindTheWorld data={data} onClose={onClose} />
      {lastContext !== null && (
        <details className="btw-json">
          <summary>Last frozen selection context</summary>
          <pre className="mono">{JSON.stringify(lastContext, null, 1)}</pre>
        </details>
      )}
    </div>
  );
}

// ========================================================================================= touch

/** Flying right now: avatar flight (F / server-granted) or riding a flying mount. */
function useTouchFlight(ctx: WorldCtx, hudFlying: boolean): boolean {
  const [on, setOn] = useState(hudFlying);
  useEffect(() => {
    const net = ctx.session.net;
    const read = () => {
      const play = gameplayOf(net);
      const riding = play?.state.get().riding ?? null;
      setOn(hudFlying || riding?.kind === "flyer" || (!riding && !!net?.players.predictedState?.flying));
    };
    read();
    const t = setInterval(read, 250);
    return () => clearInterval(t);
  }, [ctx, hudFlying]);
  return on;
}

function TouchControls({ ctx, hud }: { ctx: WorldCtx; hud: HudState }) {
  const settings = useStore(settingsStore);
  const [stick, setStick] = useState<{ id: number; x: number; y: number; dx: number; dy: number } | null>(null);
  const R = 56;
  const update = (dx: number, dy: number) => {
    const len = Math.hypot(dx, dy);
    const k = len > R ? R / len : 1;
    const nx = (dx * k) / R, ny = (dy * k) / R;
    const mag = Math.hypot(nx, ny);
    if (mag < 0.12) ctx.view.touch.move(0, 0, false);
    else ctx.view.touch.move(nx, -ny, mag > 0.85);
    return { dx: dx * k, dy: dy * k };
  };
  const end = () => {
    setStick(null);
    ctx.view.touch.move(0, 0, false);
  };
  const vib = () => {
    if (!effectiveReducedMotion(settings)) navigator.vibrate?.(10);
  };
  const flying = useTouchFlight(ctx, hud.flying);
  const hold = (which: "flyUp" | "flyDown") => ({
    onPointerDown: (e: React.PointerEvent<HTMLButtonElement>) => {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* pointer already gone */
      }
      ctx.view.touch.button(which, true);
      vib();
    },
    onPointerUp: () => ctx.view.touch.button(which, false),
    onPointerCancel: () => ctx.view.touch.button(which, false),
    onLostPointerCapture: () => ctx.view.touch.button(which, false),
    onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
  });
  // Release held flight buttons when they disappear (landed, got off).
  useEffect(() => {
    if (flying) return;
    ctx.view.touch.button("flyUp", false);
    ctx.view.touch.button("flyDown", false);
  }, [flying, ctx]);
  const typing = document.activeElement instanceof HTMLTextAreaElement || document.activeElement instanceof HTMLInputElement;
  if (typing) return null;
  return (
    <div className={cx("touch", settings.leftHanded && "touch--left")} data-testid="touch-controls">
      <div
        className="touch__zone"
        aria-hidden="true"
        data-testid="touch-stick"
        onPointerDown={(e) => {
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            /* the pointer may already be gone (fast taps, synthetic events) */
          }
          setStick({ id: e.pointerId, x: e.clientX, y: e.clientY, dx: 0, dy: 0 });
        }}
        onPointerMove={(e) => {
          if (!stick || stick.id !== e.pointerId) return;
          const d = update(e.clientX - stick.x, e.clientY - stick.y);
          setStick({ ...stick, ...d });
        }}
        onPointerUp={end}
        onPointerCancel={end}
      >
        {stick && (
          <span className="stick" style={{ left: stick.x, top: stick.y }}>
            <span className="stick__knob" style={{ transform: `translate(${stick.dx}px, ${stick.dy}px)` }} />
          </span>
        )}
      </div>
      {flying ? (
        // Touch has no Space / C: hold to climb or descend (avatar flight and flying mounts).
        <div className="touch__fly" role="group" aria-label="Flight" data-testid="touch-fly">
          <button type="button" className="touch__btn touch__fly-btn" aria-label="Fly up" data-testid="touch-fly-up" {...hold("flyUp")}>
            <Icon.Up />
          </button>
          <button type="button" className="touch__btn touch__fly-btn" aria-label="Fly down" data-testid="touch-fly-down" {...hold("flyDown")}>
            <Icon.Down />
          </button>
        </div>
      ) : (
      <button
        type="button"
        className="touch__btn touch__jump"
        aria-label="Jump"
        onPointerDown={() => {
          ctx.view.touch.button("jump", true);
          vib();
        }}
        onPointerUp={() => ctx.view.touch.button("jump", false)}
        onPointerCancel={() => ctx.view.touch.button("jump", false)}
        data-testid="touch-jump"
      >
        <Icon.Up />
      </button>
      )}
      {hud.mode === "build" && (
        // Single-pointer alternative to pinch (spec 11: no gesture without a one-finger option).
        <div className="touch__zoom" role="group" aria-label="Zoom">
          <button type="button" className="touch__btn touch__zoom-btn" aria-label="Zoom in" data-testid="touch-zoom-in" onClick={() => ctx.view.touch.zoom(0.8)}>
            <span aria-hidden="true">+</span>
          </button>
          <button type="button" className="touch__btn touch__zoom-btn" aria-label="Zoom out" data-testid="touch-zoom-out" onClick={() => ctx.view.touch.zoom(1.25)}>
            <span aria-hidden="true">−</span>
          </button>
        </div>
      )}
      {hud.mode === "play" && (
        <button type="button" className="touch__btn touch__use" aria-label="Use" onPointerDown={() => ctx.view.touch.button("interact", true)} onPointerUp={() => ctx.view.touch.button("interact", false)}>
          <Icon.Hand />
          <span className="touch__label">Use</span>
        </button>
      )}
    </div>
  );
}
