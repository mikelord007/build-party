/**
 * World management dialogs shared by Home "Your worlds" (tile menu) and the world's Settings sheet:
 * rename (PATCH /api/worlds/:id), delete with a typed confirmation (DELETE /api/worlds/:id) and
 * transfer ownership to a member with a confirm step (POST /api/worlds/:id/transfer-ownership).
 */
import { useEffect, useState } from "react";
import type { ApiClient, Member } from "../lib/api";
import { errorCopy } from "../lib/api";
import { announce } from "../lib/announcer";
import { Button, Dialog, toast } from "../ui/primitives";
import { createStore, useStore } from "../lib/store";

export const TITLE_MAX = 80;

/** Titles renamed on this page, so the world header updates without reopening the world. */
const renamed = createStore<Record<string, string>>({});
export function useWorldTitle(
  worldId: string | null,
  fallback: string,
): string {
  return useStore(
    renamed,
    (r) => (worldId ? r[worldId] : undefined) ?? fallback,
  );
}

/** A trimmed title the server will take (1-80 characters), or a plain reason it won't. */
export function checkTitle(
  raw: string,
): { ok: true; title: string } | { ok: false; message: string } {
  const title = raw.trim();
  if (!title) return { ok: false, message: "Give your world a name." };
  if (title.length > TITLE_MAX)
    return {
      ok: false,
      message: `Keep it to ${TITLE_MAX} characters or fewer.`,
    };
  return { ok: true, title };
}

/** The typed confirmation matches the world's name (ignoring case and outer spaces). */
export function deleteConfirmed(typed: string, title: string): boolean {
  return (
    typed.trim().toLowerCase() === title.trim().toLowerCase() &&
    title.trim().length > 0
  );
}

export function RenameWorldDialog({
  api,
  worldId,
  title,
  onClose,
  onRenamed,
}: {
  api: ApiClient;
  worldId: string;
  title: string;
  onClose: () => void;
  onRenamed: (title: string) => void;
}) {
  const [value, setValue] = useState(title);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const v = checkTitle(value);
    if (!v.ok) {
      setError(v.message);
      return;
    }
    if (v.title === title) {
      onClose();
      return;
    }
    setBusy(true);
    try {
      const w = await api.updateWorld(worldId, { title: v.title });
      renamed.set((r) => ({ ...r, [worldId]: w.title || v.title }));
      onRenamed(w.title || v.title);
      announce(`Renamed to ${w.title || v.title}`);
      onClose();
    } catch (e) {
      setError(errorCopy(e));
      setBusy(false);
    }
  };
  return (
    <Dialog title="Rename world" onClose={onClose} testId="rename-world">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <label className="field">
          <span className="field__label">Name</span>
          <input
            className="text-field"
            value={value}
            maxLength={TITLE_MAX}
            onChange={(e) => {
              setValue(e.target.value);
              setError(null);
            }}
            aria-invalid={!!error}
            data-autofocus
            data-testid="rename-world-input"
          />
        </label>
        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog__actions">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            busy={busy}
            data-testid="rename-world-save"
          >
            Rename
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export function DeleteWorldDialog({
  api,
  worldId,
  title,
  onClose,
  onDeleted,
}: {
  api: ApiClient;
  worldId: string;
  title: string;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ok = deleteConfirmed(typed, title);
  const run = async () => {
    if (!ok) return;
    setBusy(true);
    try {
      await api.deleteWorld(worldId);
      toast(`${title} was deleted.`);
      onDeleted();
    } catch (e) {
      setError(errorCopy(e));
      setBusy(false);
    }
  };
  return (
    <Dialog title="Delete this world?" onClose={onClose} testId="delete-world">
      <p>
        <strong>{title}</strong> will be gone for everyone in it, you included:
        nobody can open it, build in it or join with its invite links. This
        can't be undone.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        <label className="field">
          <span className="field__label">Type the world's name to confirm</span>
          <input
            className="text-field"
            value={typed}
            onChange={(e) => {
              setTyped(e.target.value);
              setError(null);
            }}
            placeholder={title}
            autoComplete="off"
            data-autofocus
            data-testid="delete-world-input"
          />
        </label>
        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog__actions">
          <Button variant="secondary" onClick={onClose}>
            Keep it
          </Button>
          <Button
            variant="danger"
            type="submit"
            disabled={!ok}
            busy={busy}
            data-testid="delete-world-confirm"
          >
            Delete world
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export function TransferOwnershipDialog({
  api,
  worldId,
  title,
  myId,
  onClose,
  onTransferred,
}: {
  api: ApiClient;
  worldId: string;
  title: string;
  myId: string;
  onClose: () => void;
  onTransferred: (to: Member) => void;
}) {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [pick, setPick] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    api.members(worldId).then(
      (m) =>
        live &&
        setMembers(m.filter((x) => x.userId !== myId && x.role !== "owner")),
      (e) => live && (setMembers([]), setError(errorCopy(e))),
    );
    return () => {
      live = false;
    };
  }, [api, worldId, myId]);
  const target = members?.find((m) => m.userId === pick) ?? null;
  const run = async () => {
    if (!target) return;
    setBusy(true);
    try {
      await api.transferOwnership(worldId, target.userId);
      toast(`${target.displayName} owns ${title} now. You're still a member.`);
      onTransferred(target);
      onClose();
    } catch (e) {
      setError(errorCopy(e));
      setBusy(false);
    }
  };
  return (
    <Dialog
      title="Transfer ownership"
      onClose={onClose}
      testId="transfer-world"
    >
      {members === null ? (
        <p className="muted">Loading members…</p>
      ) : members.length === 0 ? (
        <p className="note">
          Nobody else is a member yet. Invite someone first, then you can hand
          the world to them.
        </p>
      ) : !confirming ? (
        <>
          <label className="field">
            <span className="field__label">New owner</span>
            <select
              className="text-field"
              value={pick}
              onChange={(e) => setPick(e.target.value)}
              data-autofocus
              data-testid="transfer-world-member"
            >
              <option value="">Choose a member</option>
              {members.map((m) => (
                <option key={m.userId} value={m.userId}>
                  {m.displayName}
                </option>
              ))}
            </select>
          </label>
          <div className="dialog__actions">
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={!target}
              onClick={() => setConfirming(true)}
              data-testid="transfer-world-next"
            >
              Continue
            </Button>
          </div>
        </>
      ) : (
        <>
          <p>
            Give <strong>{title}</strong> to{" "}
            <strong>{target?.displayName}</strong>? They can rename, publish,
            invite and delete it. You stay on as a builder and can't undo this
            yourself.
          </p>
          <div className="dialog__actions">
            <Button variant="secondary" onClick={() => setConfirming(false)}>
              Back
            </Button>
            <Button
              variant="danger"
              busy={busy}
              onClick={() => void run()}
              data-testid="transfer-world-confirm"
            >
              Transfer to {target?.displayName}
            </Button>
          </div>
        </>
      )}
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}
