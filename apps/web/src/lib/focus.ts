/**
 * The app's single input-context owner (spec 4.1): one FocusManager for the document, exposed as a
 * React hook. Global shortcuts (Escape, Ctrl+Z outside text fields, Ctrl+.) check it first.
 */
import { useSyncExternalStore } from "react";
import { FocusManager, type InputContext } from "../engine/inputContext";

let manager: FocusManager | null = null;

export function focusManager(): FocusManager {
  if (!manager) manager = new FocusManager(document);
  return manager;
}

export function useInputContext(): InputContext {
  return useSyncExternalStore(
    (fn) => focusManager().subscribe(fn),
    () => focusManager().context,
    () => "ui" as InputContext,
  );
}

/** Register an open dialog/sheet for the lifetime of a component (clears held keys via the view). */
export function dialogOpened(): () => void {
  const fm = focusManager();
  fm.dialog(1);
  return () => fm.dialog(-1);
}
