/**
 * Canvas input (spec 4.1/4.2/6.10). Key listeners live on the canvas only. Build: right-drag looks
 * (pointer capture, never pointer lock), left button clicks/drags for tools. Play: first click
 * locks the pointer (and does nothing else), mouse moves look, Escape releases (browser).
 * Touch: one-finger drag looks, two-finger pinch zooms, tap clicks; the virtual stick and buttons
 * live in the React shell and drive `setTouchMove` / `touchButton`.
 */
import { Disposables } from "./disposables";
import { type Command, type Mode, type MoveState, PressedKeys, keyToCommand, movementFromKeys, opensTextField } from "./inputContext";

export interface PointerInfo {
  x: number;
  y: number;
  button: number;
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
  pointerType: string;
}

export interface InputHandlers {
  command(cmd: Command, event: KeyboardEvent | null): void;
  look(dxPx: number, dyPx: number): void;
  zoom(factor: number): void;
  click(p: PointerInfo): void;
  dragStart(p: PointerInfo): void;
  dragMove(p: PointerInfo): void;
  dragEnd(p: PointerInfo, cancelled: boolean): void;
  hover(p: { x: number; y: number } | null): void;
  pointerLockChange(locked: boolean): void;
  keysCleared(): void;
  /** Alt+wheel (brush radius). */
  altWheel(direction: 1 | -1): void;
}

const DRAG_THRESHOLD = 6;

export class InputController {
  private readonly d = new Disposables();
  readonly pressed = new PressedKeys();
  mode: Mode = "build";
  enabled = true;
  flying = false;
  /** Pixel sensitivity multiplier (Settings). */
  sensitivity = 1;
  invertY = false;
  private touchMove: [number, number] = [0, 0];
  private touchRun = false;
  private touchJump = false;
  private touchInteract = false;
  private lookDrag: { id: number; x: number; y: number } | null = null;
  private leftDown: { id: number; x: number; y: number; dragging: boolean; info: PointerInfo } | null = null;
  private touches = new Map<number, { x: number; y: number; startX: number; startY: number; t: number }>();
  private pinchDist = 0;
  /** Midpoint of the two pinch fingers last move (two-finger look). */
  private pinchMid: { x: number; y: number } | null = null;
  private locked = false;
  private suppressNextClick = false;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly h: InputHandlers,
  ) {
    const d = this.d;
    d.listen(canvas, "keydown", (e) => this.onKeyDown(e as KeyboardEvent));
    d.listen(canvas, "keyup", (e) => this.pressed.up((e as KeyboardEvent).code));
    d.listen(canvas, "blur", () => this.clearKeys());
    d.listen(document, "visibilitychange", () => this.clearKeys());
    d.listen(document, "pointerlockchange", () => {
      const locked = document.pointerLockElement === canvas;
      this.locked = locked;
      this.clearKeys();
      h.pointerLockChange(locked);
    });
    d.listen(canvas, "contextmenu", (e) => e.preventDefault());
    d.listen(canvas, "pointerdown", (e) => this.onPointerDown(e as PointerEvent));
    d.listen(canvas, "pointermove", (e) => this.onPointerMove(e as PointerEvent));
    d.listen(canvas, "pointerup", (e) => this.onPointerUp(e as PointerEvent, false));
    d.listen(canvas, "pointercancel", (e) => this.onPointerUp(e as PointerEvent, true));
    d.listen(canvas, "pointerleave", () => h.hover(null));
    d.listen(canvas, "wheel", (e) => this.onWheel(e as WheelEvent), { passive: false });
    d.listen(document, "mousemove", (e) => {
      if (this.locked) h.look((e as MouseEvent).movementX * this.sensitivity, (e as MouseEvent).movementY * this.sensitivity * (this.invertY ? -1 : 1));
    });
  }

  get pointerLocked(): boolean {
    return this.locked;
  }

  clearKeys(): void {
    this.pressed.clear();
    this.touchJump = false;
    this.touchInteract = false;
    this.interactLatch = false;
    this.touchFlyUp = false;
    this.touchFlyDown = false;
    this.h.keysCleared();
  }

  setMode(mode: Mode): void {
    if (mode === this.mode) return;
    this.mode = mode;
    if (mode === "build" && document.pointerLockElement === this.canvas) document.exitPointerLock();
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    if (!on) {
      this.clearKeys();
      this.touchMove = [0, 0];
    }
  }

  /** Virtual stick: x right, y forward, each in [-1, 1]. */
  setTouchMove(x: number, y: number, run: boolean): void {
    this.touchMove = [x, y];
    this.touchRun = run;
  }

  touchButton(which: "jump" | "interact" | "flyUp" | "flyDown", down: boolean): void {
    if (which === "jump") this.touchJump = down;
    else if (which === "flyUp") this.touchFlyUp = down;
    else if (which === "flyDown") this.touchFlyDown = down;
    else {
      this.touchInteract = down;
      if (down) this.interactLatch = true;
    }
  }

  /**
   * Set by an E keydown / interact-button press and cleared by the next `movement()` sample, so a
   * tap that starts and ends between two input samples (a quick press at a low frame rate) still
   * reads as one `interact` edge instead of vanishing.
   */
  private interactLatch = false;

  /** Held on-screen flight buttons (touch has no Space / C keys). */
  private touchFlyUp = false;
  private touchFlyDown = false;

  movement(): MoveState {
    const k = this.enabled ? movementFromKeys(this.pressed.set, this.flying) : movementFromKeys(new Set(), this.flying);
    if (!this.enabled) return k;
    let [sx, fz] = k.move;
    if (this.touchMove[0] !== 0 || this.touchMove[1] !== 0) {
      sx = this.touchMove[0];
      fz = this.touchMove[1];
    }
    return {
      move: [sx, fz],
      jump: k.jump || (this.touchJump && !this.flying),
      sprint: k.sprint || this.touchRun,
      flyUp: k.flyUp || (this.touchJump && this.flying) || this.touchFlyUp,
      flyDown: k.flyDown || this.touchFlyDown,
      interact: k.interact || this.touchInteract || this.takeInteractLatch(),
    };
  }

  private takeInteractLatch(): boolean {
    const was = this.interactLatch;
    this.interactLatch = false;
    return was;
  }

  private onKeyDown(e: KeyboardEvent): void {
    if (!this.enabled) return;
    const cmd = keyToCommand(e, this.mode);
    if (cmd) {
      if (opensTextField(cmd)) e.preventDefault();
      if (cmd === "delete" || cmd === "undo" || cmd === "redo" || cmd === "duplicate" || cmd === "find" || cmd === "help" || cmd === "scoreboard" || cmd.startsWith("nudge.")) e.preventDefault();
      if (!e.repeat || cmd.startsWith("nudge.")) this.h.command(cmd, e);
      if (cmd !== "escape" && cmd !== "fly.toggle") {
        // Movement-free command keys do not enter the pressed set (E/space are movement).
      }
    }
    if (!e.altKey && !e.ctrlKey && !e.metaKey) {
      this.pressed.down(e.code);
      if (e.code === "KeyE" && !e.repeat) this.interactLatch = true;
      if (e.code === "Space" || e.code.startsWith("Arrow")) e.preventDefault();
    }
  }

  private info(e: PointerEvent | WheelEvent): PointerInfo {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, button: e.button, shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey || e.metaKey, pointerType: (e as PointerEvent).pointerType ?? "mouse" };
  }

  private onPointerDown(e: PointerEvent): void {
    if (!this.enabled) return;
    // Clicking the world always focuses the canvas (walk) — rule 8.
    if (document.activeElement !== this.canvas) this.canvas.focus({ preventScroll: true });
    const p = this.info(e);
    if (e.pointerType === "touch") {
      this.touches.set(e.pointerId, { x: p.x, y: p.y, startX: p.x, startY: p.y, t: performance.now() });
      this.canvas.setPointerCapture?.(e.pointerId);
      if (this.touches.size === 2) {
        const [a, b] = [...this.touches.values()];
        this.pinchDist = Math.hypot((a?.x ?? 0) - (b?.x ?? 0), (a?.y ?? 0) - (b?.y ?? 0));
        this.pinchMid = { x: ((a?.x ?? 0) + (b?.x ?? 0)) / 2, y: ((a?.y ?? 0) + (b?.y ?? 0)) / 2 };
        if (this.leftDown?.dragging) this.h.dragEnd(this.leftDown.info, true);
        this.leftDown = null;
      } else if (this.touches.size === 1) {
        this.leftDown = { id: e.pointerId, x: p.x, y: p.y, dragging: false, info: p };
      }
      return;
    }
    if (this.mode === "play" && e.button === 0) {
      if (!this.locked) {
        // First click only locks (spec 4.2).
        try {
          const r = this.canvas.requestPointerLock() as unknown as Promise<void> | undefined;
          r?.catch?.(() => undefined);
        } catch {
          /* refused: the HUD pill explains */
        }
        this.suppressNextClick = true;
        return;
      }
      this.h.click(p);
      return;
    }
    if (e.button === 2 || (e.button === 0 && this.mode === "play")) {
      // Pointer locked: the mouse already looks, and setPointerCapture throws InvalidStateError.
      if (this.locked) return;
      this.lookDrag = { id: e.pointerId, x: e.clientX, y: e.clientY };
      this.canvas.setPointerCapture?.(e.pointerId);
      this.canvas.style.cursor = "none";
      return;
    }
    if (e.button === 0) {
      this.leftDown = { id: e.pointerId, x: p.x, y: p.y, dragging: false, info: p };
      this.canvas.setPointerCapture?.(e.pointerId);
    }
  }

  private onPointerMove(e: PointerEvent): void {
    const p = this.info(e);
    if (e.pointerType === "touch") {
      const t = this.touches.get(e.pointerId);
      if (!t) return;
      const dx = p.x - t.x, dy = p.y - t.y;
      t.x = p.x;
      t.y = p.y;
      if (this.touches.size >= 2) {
        // Two fingers: the change in spread zooms, the movement of their midpoint looks. Each
        // finger's own move only shifts the midpoint by half of it, so spreading the fingers
        // symmetrically zooms without turning the camera.
        const [a, b] = [...this.touches.values()];
        const dist = Math.hypot((a?.x ?? 0) - (b?.x ?? 0), (a?.y ?? 0) - (b?.y ?? 0));
        if (this.pinchDist > 0 && dist > 0) {
          const f = this.pinchDist / dist;
          if (Math.abs(f - 1) > 0.002) this.h.zoom(Math.max(0.8, Math.min(1.25, f)));
        }
        this.pinchDist = dist;
        const mid = { x: ((a?.x ?? 0) + (b?.x ?? 0)) / 2, y: ((a?.y ?? 0) + (b?.y ?? 0)) / 2 };
        const prev = this.pinchMid;
        this.pinchMid = mid;
        if (prev) this.h.look((mid.x - prev.x) * this.sensitivity * 1.4, (mid.y - prev.y) * this.sensitivity * 1.4 * (this.invertY ? -1 : 1));
        void dx;
        void dy;
        return;
      }
      const ld = this.leftDown;
      if (ld && ld.id === e.pointerId) {
        if (!ld.dragging && Math.hypot(p.x - ld.x, p.y - ld.y) > DRAG_THRESHOLD * 1.5) {
          ld.dragging = true;
          this.h.dragStart(ld.info);
        }
        if (ld.dragging) this.h.dragMove(p);
      }
      return;
    }
    if (this.lookDrag && this.lookDrag.id === e.pointerId) {
      const dx = e.clientX - this.lookDrag.x, dy = e.clientY - this.lookDrag.y;
      this.lookDrag.x = e.clientX;
      this.lookDrag.y = e.clientY;
      this.h.look(dx * this.sensitivity, dy * this.sensitivity * (this.invertY ? -1 : 1));
      return;
    }
    const ld = this.leftDown;
    if (ld && ld.id === e.pointerId) {
      if (!ld.dragging && Math.hypot(p.x - ld.x, p.y - ld.y) > DRAG_THRESHOLD) {
        ld.dragging = true;
        this.h.dragStart(ld.info);
      }
      if (ld.dragging) this.h.dragMove(p);
      return;
    }
    if (!this.locked) this.h.hover({ x: p.x, y: p.y });
  }

  private onPointerUp(e: PointerEvent, cancelled: boolean): void {
    const p = this.info(e);
    if (this.canvas.hasPointerCapture?.(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    if (e.pointerType === "touch") {
      this.touches.delete(e.pointerId);
      if (this.touches.size < 2) {
        this.pinchDist = 0;
        this.pinchMid = null;
      }
      const ld = this.leftDown;
      if (ld && ld.id === e.pointerId) {
        this.leftDown = null;
        if (ld.dragging) this.h.dragEnd(p, cancelled);
        else if (!cancelled) this.h.click({ ...ld.info, pointerType: "touch" });
      }
      return;
    }
    if (this.lookDrag && this.lookDrag.id === e.pointerId) {
      this.lookDrag = null;
      this.canvas.style.cursor = "";
      return;
    }
    const ld = this.leftDown;
    if (ld && ld.id === e.pointerId) {
      this.leftDown = null;
      if (ld.dragging) this.h.dragEnd(p, cancelled);
      else if (!cancelled) {
        if (this.suppressNextClick) this.suppressNextClick = false;
        else this.h.click(ld.info);
      }
    }
  }

  /** Cancel an in-progress left drag (Escape ladder). Returns true if one was cancelled. */
  cancelDrag(): boolean {
    const ld = this.leftDown;
    if (ld?.dragging) {
      this.leftDown = null;
      this.h.dragEnd(ld.info, true);
      return true;
    }
    return false;
  }

  private onWheel(e: WheelEvent): void {
    e.preventDefault();
    if (!this.enabled) return;
    if (e.altKey) {
      this.h.altWheel(e.deltaY > 0 ? -1 : 1);
      return;
    }
    const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    this.h.zoom(Math.exp(Math.max(-0.5, Math.min(0.5, delta * 0.0015))));
  }

  dispose(): void {
    if (document.pointerLockElement === this.canvas) document.exitPointerLock();
    this.d.dispose();
  }
}
