/**
 * Listener and resource bookkeeping. Every DOM listener the engine adds goes through a
 * `Disposables` bag so `dispose()` can remove all of them, and a process-wide debug registry counts
 * what is alive (used by the e2e leak test via `window.__bpDebug`).
 */

export interface DebugCounters {
  /** Live WorldView / preview instances. */
  views: number;
  /** Live WebGL contexts created by the engine. */
  contexts: number;
  /** DOM listeners currently registered by the engine. */
  listeners: number;
  /** Total WorldViews ever created (monotonic). */
  created: number;
  /** Total disposed (monotonic). */
  disposed: number;
  /** Live GPU meshes owned by engine resource trackers (geometry cache, instancing, avatars...). */
  meshes: number;
  /** Live Rapier physics worlds (sandbox client + authority). */
  physicsWorlds: number;
}

const counters: DebugCounters = { views: 0, contexts: 0, listeners: 0, created: 0, disposed: 0, meshes: 0, physicsWorlds: 0 };

export function debugCounters(): Readonly<DebugCounters> {
  return { ...counters };
}

export function bumpCounter(key: keyof DebugCounters, delta: number): void {
  counters[key] += delta;
}

declare global {
  interface Window {
    __bpDebug?: { counters: () => Readonly<DebugCounters>; view?: unknown };
  }
}

if (typeof window !== "undefined") {
  window.__bpDebug = window.__bpDebug ?? { counters: debugCounters };
}

export class Disposables {
  private readonly fns: (() => void)[] = [];
  private disposed = false;

  get isDisposed(): boolean {
    return this.disposed;
  }

  add(fn: () => void): void {
    if (this.disposed) {
      fn();
      return;
    }
    this.fns.push(fn);
  }

  listen<K extends keyof HTMLElementEventMap>(
    target: HTMLElement,
    type: K,
    fn: (e: HTMLElementEventMap[K]) => void,
    options?: AddEventListenerOptions,
  ): void;
  listen<K extends keyof WindowEventMap>(target: Window, type: K, fn: (e: WindowEventMap[K]) => void, options?: AddEventListenerOptions): void;
  listen<K extends keyof DocumentEventMap>(
    target: Document,
    type: K,
    fn: (e: DocumentEventMap[K]) => void,
    options?: AddEventListenerOptions,
  ): void;
  listen(target: EventTarget, type: string, fn: (e: Event) => void, options?: AddEventListenerOptions): void;
  listen(target: EventTarget, type: string, fn: (e: Event) => void, options?: AddEventListenerOptions): void {
    if (this.disposed) return;
    target.addEventListener(type, fn, options);
    counters.listeners += 1;
    this.fns.push(() => {
      target.removeEventListener(type, fn, options);
      counters.listeners -= 1;
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (let i = this.fns.length - 1; i >= 0; i--) {
      try {
        (this.fns[i] as () => void)();
      } catch (err) {
        console.error("dispose step failed", err);
      }
    }
    this.fns.length = 0;
  }
}
