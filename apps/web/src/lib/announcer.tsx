/**
 * Screen-reader announcements: one polite and one assertive live region. Polite messages are
 * coalesced to at most one per 3 s (the latest wins) so busy worlds do not flood the reader.
 */
import { useEffect, useState } from "react";
import { createStore, useStore } from "./store";

const polite = createStore<{ text: string; n: number }>({ text: "", n: 0 });
const assertive = createStore<{ text: string; n: number }>({ text: "", n: 0 });
let last = 0;
let pending: string | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

export function announce(text: string, urgent = false): void {
  if (urgent) {
    assertive.set((s) => ({ text, n: s.n + 1 }));
    return;
  }
  const now = Date.now();
  if (now - last >= 3000) {
    last = now;
    polite.set((s) => ({ text, n: s.n + 1 }));
    return;
  }
  pending = text;
  if (!timer) {
    timer = setTimeout(() => {
      timer = null;
      if (pending) {
        last = Date.now();
        const t = pending;
        pending = null;
        polite.set((s) => ({ text: t, n: s.n + 1 }));
      }
    }, 3000 - (now - last));
  }
}

export function Announcer() {
  const p = useStore(polite);
  const a = useStore(assertive);
  const [, force] = useState(0);
  useEffect(() => force((x) => x + 1), [p.n, a.n]);
  return (
    <>
      <div className="sr-only" aria-live="polite" role="status" data-testid="announcer-polite">
        {p.text}
      </div>
      <div className="sr-only" aria-live="assertive" role="alert" data-testid="announcer-assertive">
        {a.text}
      </div>
    </>
  );
}
