/**
 * Remix dialog (spec 7.7), shared by gallery cards, the play page and the lineage tree.
 * POST /api/releases/:id/remix: members of the source world get a branch, everyone else a copy;
 * either way we enter the new world at /w/{worldId}. A copy can take seconds, so the busy state shows
 * honest elapsed time (no fake steps).
 */
import { type FormEvent, useId, useState } from "react";
import type { ForkResultDto } from "@buildparty/protocol";
import { navigate } from "../lib/router";
import { Button, Dialog } from "../ui/primitives";
import { Icon } from "../ui/icons";
import { Working, loadBranching, useElapsed } from "./shared";

export interface RemixDialogProps {
  releaseId: string;
  title: string;
  creatorName: string;
  onClose: () => void;
  /** Called with the server's answer; default: enter the new world. */
  onRemixed?: (result: ForkResultDto) => void;
}

const MAX = 80;

export function RemixDialog({ releaseId, title, creatorName, onClose, onRemixed }: RemixDialogProps) {
  const [name, setName] = useState(() => `${title} remix`.slice(0, MAX));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seconds = useElapsed(busy);
  const fieldId = useId();
  const helpId = useId();
  const errId = useId();
  const clean = name.trim();

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy || !clean) return;
    setBusy(true);
    setError(null);
    try {
      const { branchingApi } = await loadBranching();
      const result = await branchingApi.remix(releaseId, clean);
      if (onRemixed) onRemixed(result);
      else navigate(`/w/${encodeURIComponent(result.worldId)}`);
    } catch (err) {
      const { branchingErrorCopy } = await loadBranching();
      setBusy(false);
      setError(`We couldn't make your copy. ${branchingErrorCopy(err, "Remix")}`);
    }
  };

  return (
    // While the copy is being made the dialog stays (closing would hide where you end up).
    <Dialog title={`Remix "${title}"`} onClose={() => !busy && onClose()} testId="remix-dialog">
      <form onSubmit={(e) => void submit(e)} noValidate>
        <p className="dialog__text">You'll get your own copy to change. {creatorName} is credited.</p>
        <div className="field">
          <label className="field__label" htmlFor={fieldId}>
            Name your copy
            <span className="field-row__value" aria-hidden="true">
              {clean.length}/{MAX}
            </span>
          </label>
          <input
            id={fieldId}
            className="text-field"
            value={name}
            maxLength={MAX}
            readOnly={busy}
            data-autofocus
            aria-invalid={!clean || undefined}
            aria-describedby={[helpId, error ? errId : null].filter(Boolean).join(" ")}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
            data-testid="remix-name"
          />
          <span id={helpId} className="field-row__helper">
            {clean ? "You can rename it later." : "Give your copy a name."}
          </span>
        </div>
        {busy && <Working label="Making your copy" line="Copying the game into a new world on the server…" seconds={seconds} />}
        {error && (
          <p id={errId} className="inline-error" role="alert">
            <Icon.X size={16} /> {error}
          </p>
        )}
        <div className="dialog__actions">
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" busy={busy} disabled={!clean || busy} data-testid="remix-confirm">
            {busy ? "Remixing…" : "Remix"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
