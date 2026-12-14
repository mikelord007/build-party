/**
 * Typewriter cycle for the Home headline: shows words[0] in full, holds, deletes it letter by
 * letter, types the next word, and so on. Static (words[0]) when `reduced` is true. Pauses while
 * the tab is hidden and clears its timer on unmount.
 */
import { useEffect, useState } from "react";

export interface TypewriterOptions {
  reduced?: boolean;
  typeMs?: number;
  deleteMs?: number;
  holdMs?: number;
  /** Pause with the word fully deleted, before the next one is typed. */
  gapMs?: number;
  jitterMs?: number;
  rng?: () => number;
}

export function useTypewriterWords(words: readonly string[], { reduced = false, typeMs = 70, deleteMs = 40, holdMs = 2200, gapMs = 380, jitterMs = 20, rng = Math.random }: TypewriterOptions = {}): string {
  const first = words[0] ?? "";
  const [text, setText] = useState(first);

  useEffect(() => {
    setText(first);
    if (reduced || words.length < 2) return;
    let i = 0;
    let len = first.length;
    let phase: "hold" | "delete" | "type" = "hold";
    let timer: ReturnType<typeof setTimeout> | null = null;
    let gap = false;
    const jitter = (ms: number) => Math.max(0, ms + (rng() * 2 - 1) * jitterMs);
    const hidden = () => typeof document !== "undefined" && document.hidden;

    const schedule = () => {
      if (hidden()) return;
      const ms = gap ? gapMs : phase === "hold" ? holdMs : jitter(phase === "delete" ? deleteMs : typeMs);
      gap = false;
      timer = setTimeout(step, ms);
    };
    const step = () => {
      timer = null;
      if (phase === "hold") phase = "delete";
      if (phase === "delete") {
        len = Math.max(0, len - 1);
        if (len === 0) {
          i = (i + 1) % words.length;
          phase = "type";
          gap = true;
        }
      } else {
        len = Math.min(words[i]!.length, len + 1);
        if (len === words[i]!.length) phase = "hold";
      }
      setText(words[i]!.slice(0, len));
      schedule();
    };
    const onVisibility = () => {
      if (hidden()) {
        if (timer) clearTimeout(timer);
        timer = null;
      } else if (!timer) schedule();
    };

    schedule();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [words, first, reduced, typeMs, deleteMs, holdMs, gapMs, jitterMs, rng]);

  return text;
}
