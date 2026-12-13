/**
 * Input contexts (spec 4.1): exactly three — walk, type, ui — derived in one place from the focused
 * element and whether a dialog is open. Game keys only act in walk; they are attached to the
 * canvas, so typing can never leak into movement. Pure helpers here are unit-tested.
 */

export type InputContext = "walk" | "type" | "ui";
export type Mode = "build" | "play";

const TEXT_INPUT_TYPES = new Set(["text", "search", "email", "url", "tel", "password", "number", ""]);

/** True for any element that receives typed characters. */
export function isTextEntry(el: Element | null | undefined): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = (el.getAttribute("type") ?? "").toLowerCase();
    return TEXT_INPUT_TYPES.has(type);
  }
  if ((el as HTMLElement).isContentEditable) return true;
  const ce = el.getAttribute("contenteditable");
  if (ce !== null && ce !== "false") return true;
  return el.getAttribute("role") === "textbox";
}

export function contextFor(active: Element | null, canvas: Element | null, dialogOpen: boolean): InputContext {
  if (isTextEntry(active)) return "type";
  if (dialogOpen) return "ui";
  if (canvas && active === canvas) return "walk";
  return "ui";
}

export interface KeyLike {
  code: string;
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  repeat?: boolean;
}

export type Command =
  | "prompt.open"
  | "prompt.slash"
  | "chat.open"
  | "mode.build"
  | "mode.play"
  | "hud.toggle"
  | "tool.select"
  | "tool.mark"
  | "tool.paint"
  | "tool.group"
  | "gizmo.move"
  | "gizmo.rotate"
  | "gizmo.scale"
  | "snap.toggle"
  | "delete"
  | "duplicate"
  | "undo"
  | "redo"
  | "escape"
  | "fly.toggle"
  | "mark.here"
  | "help"
  | "inspector"
  | "camera.reset"
  | "find"
  | "brush.smaller"
  | "brush.bigger"
  | "nudge.north"
  | "nudge.south"
  | "nudge.east"
  | "nudge.west"
  | "nudge.up"
  | "nudge.down"
  | "nudge.rotLeft"
  | "nudge.rotRight"
  | "nudge.bigger"
  | "nudge.smaller"
  | "scoreboard";

/** Commands that do not make sense in Play mode (Build-only tools). */
const BUILD_ONLY = new Set<Command>(["tool.select", "tool.mark", "tool.paint", "tool.group", "gizmo.move", "gizmo.rotate", "gizmo.scale", "snap.toggle", "delete", "duplicate", "brush.smaller", "brush.bigger", "find", "mark.here", "inspector"]);

/**
 * Map a keydown in the walk context to a command. Returns null for movement keys and unknown keys.
 * The caller must `preventDefault` for prompt/chat openers so the key is not typed into the field.
 */
export function keyToCommand(e: KeyLike, mode: Mode): Command | null {
  const mod = e.ctrlKey || e.metaKey;
  let cmd: Command | null = null;
  if (mod) {
    if (e.code === "KeyZ") cmd = e.shiftKey ? "redo" : "undo";
    else if (e.code === "KeyY") cmd = "redo";
    else if (e.code === "KeyD") cmd = "duplicate";
    else if (e.code === "KeyF") cmd = "find";
    if (cmd && BUILD_ONLY.has(cmd) && mode !== "build") return null;
    return cmd;
  }
  if (e.altKey) {
    switch (e.code) {
      case "ArrowUp":
        return mode === "build" ? "nudge.north" : null;
      case "ArrowDown":
        return mode === "build" ? "nudge.south" : null;
      case "ArrowLeft":
        return mode === "build" ? "nudge.west" : null;
      case "ArrowRight":
        return mode === "build" ? "nudge.east" : null;
      case "PageUp":
        return mode === "build" ? "nudge.up" : null;
      case "PageDown":
        return mode === "build" ? "nudge.down" : null;
      case "KeyQ":
        return mode === "build" ? "nudge.rotLeft" : null;
      case "KeyE":
        return mode === "build" ? "nudge.rotRight" : null;
      case "Equal":
      case "NumpadAdd":
        return mode === "build" ? "nudge.bigger" : null;
      case "Minus":
      case "NumpadSubtract":
        return mode === "build" ? "nudge.smaller" : null;
      default:
        return null;
    }
  }
  switch (e.code) {
    case "Enter":
    case "NumpadEnter":
      cmd = mode === "play" ? "chat.open" : "prompt.open";
      break;
    case "Slash":
      cmd = e.shiftKey ? "help" : "prompt.slash";
      break;
    case "KeyT":
      cmd = "chat.open";
      break;
    case "KeyB":
      cmd = "mode.build";
      break;
    case "KeyP":
      cmd = "mode.play";
      break;
    case "KeyH":
      cmd = "hud.toggle";
      break;
    case "Digit1":
      cmd = "tool.select";
      break;
    case "Digit2":
      cmd = "tool.mark";
      break;
    case "Digit3":
      cmd = "tool.paint";
      break;
    case "Digit4":
      cmd = "tool.group";
      break;
    case "KeyG":
      cmd = "gizmo.move";
      break;
    case "KeyR":
      cmd = "gizmo.rotate";
      break;
    case "KeyX":
      cmd = "gizmo.scale";
      break;
    case "KeyN":
      cmd = "snap.toggle";
      break;
    case "Delete":
    case "Backspace":
      cmd = "delete";
      break;
    case "Escape":
      cmd = "escape";
      break;
    case "KeyF":
      cmd = "fly.toggle";
      break;
    case "Period":
      cmd = "mark.here";
      break;
    case "F1":
      cmd = "help";
      break;
    case "KeyI":
      cmd = "inspector";
      break;
    case "KeyV":
      cmd = "camera.reset";
      break;
    case "BracketLeft":
      cmd = "brush.smaller";
      break;
    case "BracketRight":
      cmd = "brush.bigger";
      break;
    case "Tab":
      cmd = mode === "play" ? "scoreboard" : null;
      break;
    default:
      cmd = null;
  }
  if (cmd && BUILD_ONLY.has(cmd) && mode !== "build") return null;
  return cmd;
}

/** Keys whose default must be suppressed so they are not typed into the field they open. */
export function opensTextField(cmd: Command | null): boolean {
  return cmd === "prompt.open" || cmd === "prompt.slash" || cmd === "chat.open";
}

export const MOVEMENT_CODES = new Set([
  "KeyW", "KeyA", "KeyS", "KeyD", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space", "ShiftLeft", "ShiftRight", "KeyE", "KeyC",
]);

export interface MoveState {
  /** [strafe (+right), forward (+forward)], each in [-1, 1]. */
  move: [number, number];
  jump: boolean;
  sprint: boolean;
  flyUp: boolean;
  flyDown: boolean;
  interact: boolean;
}

export function movementFromKeys(pressed: ReadonlySet<string>, flying: boolean): MoveState {
  const f = (pressed.has("KeyW") || pressed.has("ArrowUp") ? 1 : 0) - (pressed.has("KeyS") || pressed.has("ArrowDown") ? 1 : 0);
  const s = (pressed.has("KeyD") || pressed.has("ArrowRight") ? 1 : 0) - (pressed.has("KeyA") || pressed.has("ArrowLeft") ? 1 : 0);
  const len = Math.hypot(f, s);
  const k = len > 1 ? 1 / len : 1;
  const space = pressed.has("Space");
  return {
    move: [s * k, f * k],
    jump: space && !flying,
    sprint: pressed.has("ShiftLeft") || pressed.has("ShiftRight"),
    flyUp: space && flying,
    flyDown: pressed.has("KeyC") && flying,
    interact: pressed.has("KeyE"),
  };
}

/** Pressed-keys set; cleared on blur, visibility change, pointer-lock change and dialogs (rule 2). */
export class PressedKeys {
  private readonly keys = new Set<string>();
  down(code: string): void {
    if (MOVEMENT_CODES.has(code)) this.keys.add(code);
  }
  up(code: string): void {
    this.keys.delete(code);
  }
  clear(): void {
    this.keys.clear();
  }
  get set(): ReadonlySet<string> {
    return this.keys;
  }
  get size(): number {
    return this.keys.size;
  }
}

/**
 * The single owner of `inputContext` for a document: listens to focus changes and dialog state,
 * notifies subscribers. Framework-free so the React shell and the engine share it.
 */
export class FocusManager {
  private ctx: InputContext = "ui";
  private dialogs = 0;
  private readonly listeners = new Set<(ctx: InputContext) => void>();
  private canvas: HTMLElement | null = null;
  private readonly onFocus = () => this.recompute();
  /** On focusout the next element is `relatedTarget`; using it avoids a transient "ui" blip. */
  private readonly onBlur = (e: FocusEvent) => this.recompute((e.relatedTarget as Element | null) ?? null);

  constructor(private readonly doc: Document) {
    doc.addEventListener("focusin", this.onFocus);
    doc.addEventListener("focusout", this.onBlur);
    this.recompute();
  }

  setCanvas(el: HTMLElement | null): void {
    this.canvas = el;
    this.recompute();
  }

  /** Call with +1 when a dialog/sheet opens and -1 when it closes. */
  dialog(delta: 1 | -1): void {
    this.dialogs = Math.max(0, this.dialogs + delta);
    this.recompute();
  }

  get dialogOpen(): boolean {
    return this.dialogs > 0;
  }

  get context(): InputContext {
    return this.ctx;
  }

  subscribe(fn: (ctx: InputContext) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  recompute(nextActive?: Element | null): void {
    const active = nextActive === undefined ? this.doc.activeElement : (nextActive ?? this.doc.body);
    const next = contextFor(active, this.canvas, this.dialogs > 0);
    if (next !== this.ctx) {
      this.ctx = next;
      for (const l of this.listeners) l(next);
    }
  }

  dispose(): void {
    this.doc.removeEventListener("focusin", this.onFocus);
    this.doc.removeEventListener("focusout", this.onBlur);
    this.listeners.clear();
  }
}
