/** Shared UI building blocks (spec 0.5): buttons, icon buttons with tooltips, swatches, badges, sheets, dialogs, toasts, switches. */
import { type ButtonHTMLAttributes, type CSSProperties, type ReactNode, type RefObject, forwardRef, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Role } from "@buildparty/protocol";
import { createStore, useStore } from "../lib/store";
import { dialogOpened } from "../lib/focus";
import { SHAPE_GLYPHS, ROLE_COPY } from "../lib/identity";
import { DEFAULT_PLAYERS } from "../engine/palette";
import { Icon } from "./icons";

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

type Variant = "primary" | "secondary" | "quiet" | "danger" | "ghost";

export const Button = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md" | "lg"; busy?: boolean }>(function Button(
  { variant = "quiet", size = "md", busy, className, children, type = "button", ...rest },
  ref,
) {
  return (
    <button ref={ref} type={type} className={cx("btn", `btn--${variant}`, `btn--${size}`, busy && "is-busy", className)} aria-busy={busy || undefined} {...rest}>
      {busy && <span className="spinner" aria-hidden="true" data-motion="essential" />}
      {children}
    </button>
  );
});

/** Icon button: 40px visual, 44px hit area, aria-label and a tooltip after 500 ms hover or on keyboard focus. */
export const IconButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { label: string; shortcut?: string; tipSide?: "top" | "bottom" | "left" | "right"; pressed?: boolean }>(function IconButton(
  { label, shortcut, tipSide = "bottom", pressed, className, children, type = "button", ...rest },
  ref,
) {
  const [tip, setTip] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const id = useId();
  const show = (delay: number) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setTip(true), delay);
  };
  const hide = () => {
    if (timer.current) clearTimeout(timer.current);
    setTip(false);
  };
  useEffect(() => () => hide(), []);
  return (
    <span className="iconbtn-wrap">
      <button
        ref={ref}
        type={type}
        aria-label={label}
        aria-pressed={pressed}
        aria-describedby={tip ? id : undefined}
        className={cx("iconbtn", pressed && "is-pressed", className)}
        onPointerEnter={() => show(500)}
        onPointerLeave={hide}
        onFocus={(e) => (e.currentTarget.matches(":focus-visible") ? show(0) : undefined)}
        onBlur={hide}
        {...rest}
      >
        {children}
      </button>
      {tip && (
        <span role="tooltip" id={id} className={cx("tooltip", `tooltip--${tipSide}`)}>
          {label}
          {shortcut && <kbd>{shortcut}</kbd>}
        </span>
      )}
    </span>
  );
});

/** 22px rounded square in the player colour with the shape glyph. */
export function Swatch({ slot, size = 22, title }: { slot: number; size?: number; title?: string }) {
  const p = DEFAULT_PLAYERS.find((x) => x.slot === slot) ?? DEFAULT_PLAYERS[0]!;
  return (
    <span className="swatch" style={{ "--sw": `var(--player-${p.slot})`, "--sw-on": `var(--player-${p.slot}-on)`, width: size, height: size, fontSize: size * 0.55 } as CSSProperties} aria-hidden={title ? undefined : true} title={title}>
      {SHAPE_GLYPHS[p.shape] ?? ""}
    </span>
  );
}

export function RoleBadge({ role }: { role: Role }) {
  return <span className={cx("role-badge", role === "owner" && "role-badge--owner")}>{ROLE_COPY[role].badge}</span>;
}

export function Badge({ kind, children }: { kind: "local" | "cloud" | "fixture" | "preview" | "info"; children: ReactNode }) {
  return <span className={cx("badge", `badge--${kind}`)}>{children}</span>;
}

export function Switch({ label, checked, onChange, helper, disabled, testId }: { label: string; checked: boolean; onChange: (v: boolean) => void; helper?: string; disabled?: boolean; testId?: string }) {
  const id = useId();
  return (
    <div className="field-row">
      <div className="field-row__text">
        <span id={id} className="field-row__label">
          {label}
        </span>
        {helper && <span className="field-row__helper">{helper}</span>}
      </div>
      <button type="button" role="switch" aria-checked={checked} aria-labelledby={id} className="switch" disabled={disabled} onClick={() => onChange(!checked)} data-testid={testId}>
        <span className="switch__knob" />
      </button>
    </div>
  );
}

export function Slider({ label, value, min, max, step, onChange, format }: { label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void; format?: (v: number) => string }) {
  const id = useId();
  return (
    <div className="field-row field-row--stack">
      <label htmlFor={id} className="field-row__label">
        {label}
        <span className="field-row__value">{format ? format(value) : value}</span>
      </label>
      <input id={id} type="range" className="slider" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </div>
  );
}

export function Segmented<T extends string>({ label, value, options, onChange, testId }: { label: string; value: T; options: readonly { value: T; label: string; disabled?: boolean }[]; onChange: (v: T) => void; testId?: string }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const idx = options.findIndex((o) => o.value === value);
  const move = (d: number) => {
    for (let k = 1; k <= options.length; k++) {
      const j = (idx + d * k + options.length) % options.length;
      if (!options[j]!.disabled) {
        onChange(options[j]!.value);
        refs.current[j]?.focus();
        return;
      }
    }
  };
  return (
    <div role="radiogroup" aria-label={label} className="segmented" data-testid={testId}>
      {options.map((o, i) => (
        <button
          key={o.value}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          tabIndex={o.value === value ? 0 : -1}
          disabled={o.disabled}
          className={cx("segmented__opt", o.value === value && "is-on")}
          onClick={() => onChange(o.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowRight" || e.key === "ArrowDown") {
              e.preventDefault();
              move(1);
            } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
              e.preventDefault();
              move(-1);
            }
          }}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';

/**
 * Open overlays (dialogs and sheets), oldest first. Only the topmost one answers Escape and traps
 * Tab, so a dialog opened from another dialog (or from a sheet) closes alone. While a modal dialog
 * is on top, the overlays under it are `inert` (no pointer, focus or screen-reader access).
 */
interface OverlayEntry {
  id: number;
  modal: boolean;
  root: () => HTMLElement | null;
}
const overlayStack: OverlayEntry[] = [];
let overlaySeq = 0;

function syncInert(): void {
  const top = overlayStack[overlayStack.length - 1];
  for (const o of overlayStack) {
    const el = o.root();
    if (!el) continue;
    const inert = !!top && top !== o && top.modal;
    if (inert) el.setAttribute("inert", "");
    else el.removeAttribute("inert");
  }
}

/** How many overlays are open under this one (0 for the bottom one). */
function overlayDepth(id: number): number {
  const i = overlayStack.findIndex((o) => o.id === id);
  return i < 0 ? overlayStack.length : i;
}

/** Registers as an open dialog with the focus manager, returns focus on close, Escape closes (topmost only). */
function useOverlay(onClose: () => void, trap: boolean, rootRef?: RefObject<HTMLElement | null>) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [id] = useState(() => ++overlaySeq);
  // Depth at first render (for stacking a nested dialog's scrim above the one under it).
  const [depth] = useState(() => overlayStack.length);
  useEffect(() => {
    const release = dialogOpened();
    const previous = document.activeElement as HTMLElement | null;
    const el = ref.current;
    const entry: OverlayEntry = { id, modal: trap, root: () => rootRef?.current ?? ref.current };
    overlayStack.push(entry);
    syncInert();
    const isTop = () => overlayStack[overlayStack.length - 1] === entry;
    const first = el?.querySelector<HTMLElement>("[data-autofocus]") ?? el?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? el)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (!isTop()) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        closeRef.current();
      } else if (trap && e.key === "Tab" && el) {
        const items = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null);
        if (!items.length) return;
        const a = items[0]!, b = items[items.length - 1]!;
        if (e.shiftKey && document.activeElement === a) {
          e.preventDefault();
          b.focus();
        } else if (!e.shiftKey && document.activeElement === b) {
          e.preventDefault();
          a.focus();
        }
      }
    };
    // A modal on top also answers Escape when focus fell outside every overlay (e.g. to <body>).
    const onDocKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !trap || !isTop() || e.defaultPrevented) return;
      const t = e.target as Element | null;
      if (t && t !== document.body && t.closest?.('[role="dialog"]')) return;
      e.stopPropagation();
      closeRef.current();
    };
    el?.addEventListener("keydown", onKey);
    document.addEventListener("keydown", onDocKey);
    return () => {
      el?.removeEventListener("keydown", onKey);
      document.removeEventListener("keydown", onDocKey);
      const i = overlayStack.indexOf(entry);
      if (i >= 0) overlayStack.splice(i, 1);
      entry.root()?.removeAttribute("inert");
      syncInert();
      release();
      if (previous && document.contains(previous) && !previous.closest("[inert]")) previous.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return { ref, depth: Math.min(depth, overlayDepth(id)) };
}

export function Sheet({ title, onClose, children, testId, wide }: { title: ReactNode; onClose: () => void; children: ReactNode; testId?: string; wide?: boolean }) {
  const { ref } = useOverlay(onClose, false);
  const id = useId();
  return (
    <div ref={ref} className={cx("sheet", wide && "sheet--wide")} role="dialog" aria-modal="false" aria-labelledby={id} tabIndex={-1} data-testid={testId}>
      <div className="sheet__handle" aria-hidden="true" />
      <header className="sheet__head">
        <h2 id={id} className="sheet__title">
          {title}
        </h2>
        <IconButton label="Close" onClick={onClose} tipSide="left">
          <Icon.X />
        </IconButton>
      </header>
      <div className="sheet__body">{children}</div>
    </div>
  );
}

export function Dialog({ title, onClose, children, testId, wide, paper }: { title: ReactNode; onClose: () => void; children: ReactNode; testId?: string; wide?: boolean; paper?: boolean }) {
  const scrimRef = useRef<HTMLDivElement>(null);
  const { ref, depth } = useOverlay(onClose, true, scrimRef);
  const id = useId();
  // Portalled to <body>: a dialog opened from a glass panel or another dialog is never clipped by
  // its opener's stacking context, and a nested one stacks above the one it came from.
  const node = (
    <div
      ref={scrimRef}
      className="scrim"
      style={depth > 0 ? { zIndex: `calc(var(--z-scrim) + ${depth * 2})` } : undefined}
      data-depth={depth > 0 ? depth : undefined}
      onPointerDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div ref={ref} className={cx("dialog", wide && "dialog--wide")} role="dialog" aria-modal="true" aria-labelledby={id} tabIndex={-1} data-testid={testId} data-surface={paper ? "paper" : undefined}>
        <header className="dialog__head">
          <h2 id={id} className="dialog__title">
            {title}
          </h2>
          <IconButton label="Close" onClick={onClose} tipSide="left">
            <Icon.X />
          </IconButton>
        </header>
        {children}
      </div>
    </div>
  );
  return typeof document !== "undefined" ? createPortal(node, document.body) : node;
}

// ------------------------------------------------------------------------------------- toasts

export interface Toast {
  id: number;
  text: string;
  action?: { label: string; run: () => void };
  ms?: number;
}
const toastStore = createStore<Toast[]>([]);
let toastSeq = 0;

export function toast(text: string, action?: Toast["action"], ms = 5000): void {
  const t: Toast = { id: ++toastSeq, text, action, ms };
  toastStore.set((list) => [...list, t].slice(-4));
}

/** Dismiss every toast (e.g. when round results open over a "+100 coins!" toast). */
export function clearToasts(): void {
  toastStore.set([]);
}

export function Toaster() {
  const list = useStore(toastStore);
  const [paused, setPaused] = useState(false);
  const head = list[0];
  useEffect(() => {
    if (!head || paused) return;
    const t = setTimeout(() => toastStore.set((l) => l.filter((x) => x.id !== head.id)), head.ms ?? 5000);
    return () => clearTimeout(t);
  }, [head, paused]);
  if (!head) return null;
  return (
    <div className="toast" role="status" onPointerEnter={() => setPaused(true)} onPointerLeave={() => setPaused(false)} onFocus={() => setPaused(true)} onBlur={() => setPaused(false)} data-testid="toast">
      <span>{head.text}</span>
      {head.action && (
        <Button
          size="sm"
          onClick={() => {
            head.action!.run();
            toastStore.set((l) => l.filter((x) => x.id !== head.id));
          }}
        >
          {head.action.label}
        </Button>
      )}
      {list.length > 1 && <span className="toast__more">+{list.length - 1}</span>}
    </div>
  );
}

export function Progress({ value, slot, label }: { value: number; slot?: number; label?: string }) {
  return (
    <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value * 100)} aria-label={label} style={slot ? ({ "--fill": `var(--player-${slot})` } as CSSProperties) : undefined}>
      <span className="progress__fill" style={{ width: `${Math.max(0, Math.min(1, value)) * 100}%` }} />
    </div>
  );
}
