/**
 * Tool-rail popovers (terrain brush, material swatches): Esc and a click outside close them, and
 * they are kept clear of the prompt bar ("Build it") by lifting / capping them where they would
 * overlap it horizontally.
 */
import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from "react";

const GAP = 8;
const MARGIN = 16;

export function useRailPopover(open: boolean, close: () => void, o: { grow: "up" | "down"; keepOnCanvas?: boolean }) {
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const [style, setStyle] = useState<CSSProperties>({});
  const closeRef = useRef(close);
  closeRef.current = close;

  // Esc (wherever focus is) and pointer-down outside the anchor close it. Esc is consumed so it
  // does not also clear the selection; clicks on the 3D view can be kept (the terrain brush works
  // at the spot you mark by clicking the ground).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      closeRef.current();
    };
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (!t || anchorRef.current?.contains(t)) return;
      if (o.keepOnCanvas && t instanceof HTMLCanvasElement) return;
      closeRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown, true);
    };
  }, [open, o.keepOnCanvas]);

  useLayoutEffect(() => {
    if (!open) {
      setStyle({});
      return;
    }
    const place = () => {
      const a = anchorRef.current?.getBoundingClientRect();
      const pop = popRef.current;
      if (!a || !pop) return;
      const popLeft = a.left - GAP - pop.offsetWidth;
      const conv = document.querySelector(".hud-conv")?.getBoundingClientRect();
      const overlapsPrompt = !!conv && conv.height > 0 && popLeft < conv.right && a.left > conv.left;
      const floor = overlapsPrompt ? conv!.top - GAP : window.innerHeight - MARGIN;
      if (o.grow === "up") {
        const lift = Math.max(0, a.bottom - floor);
        setStyle({ bottom: lift, maxHeight: Math.max(120, a.bottom - lift - MARGIN) });
      } else {
        setStyle({ maxHeight: Math.max(80, floor - a.top), overflowY: "auto" });
      }
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, o.grow]);

  return { anchorRef, popRef, style };
}
