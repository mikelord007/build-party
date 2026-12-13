/**
 * Honest progress while Home creates a world. POST /api/worlds answers only once the world exists
 * (no step reports), so this is indeterminate: no percentage, no fake step ticks, just elapsed time
 * and one line saying what the server is doing.
 */
import { Working, useElapsed } from "./shared";

export function CreateProgress({ active = true }: { active?: boolean }) {
  const seconds = useElapsed(active);
  if (!active) return null;
  return <Working label="Creating your world" line="Making your world's storage and the starter island on the server…" seconds={seconds} testId="create-progress" />;
}

export default CreateProgress;
