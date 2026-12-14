/**
 * "Your look" from the Home header (review P1-23): name and avatar for this browser's guest profile,
 * saved on the server. Loaded on demand so Home's first paint stays light.
 */
import { useState } from "react";
import { type LocalPerson, BODY_OPTIONS, FACE_OPTIONS, HAT_OPTIONS, personStore, randomLook, validateName } from "../lib/identity";
import { useStore } from "../lib/store";
import { Button, Dialog, toast } from "../ui/primitives";
import { Icon } from "../ui/icons";
import { SIGN_OUT_COPY } from "../net/signOutCopy";
import { AvatarPreviewCanvas, OptionGroup } from "./JoinCard";

export default function HomeLook({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const person = useStore(personStore);
  const [name, setName] = useState(person.name === "Guest" ? "" : person.name);
  const [look, setLook] = useState<LocalPerson["look"]>(person.look);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [recovery, setRecovery] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const makeRecovery = async () => {
    try {
      const { api } = await import("../lib/apiClient");
      const r = await api.createRecoveryLink();
      setRecovery(r.url);
      try {
        await navigator.clipboard.writeText(r.url);
      } catch {
        /* clipboard may be blocked; the field is selectable */
      }
      toast("Recovery link copied. Keep it somewhere safe.");
    } catch (e) {
      const { errorCopy } = await import("../lib/api");
      setError(errorCopy(e));
    }
  };
  const leave = async () => {
    setSigningOut(true);
    try {
      const [{ api }, { signOut }] = await Promise.all([import("../lib/apiClient"), import("../net/identity")]);
      await signOut(api);
      // A fresh Home: your worlds, the header and every cached session read start from signed out.
      location.assign("/");
    } catch (e) {
      const { errorCopy } = await import("../lib/api");
      setError(errorCopy(e));
      setSigningOut(false);
    }
  };
  const save = async () => {
    const v = validateName(name);
    if (!v.ok) {
      setError(v.message);
      return;
    }
    setBusy(true);
    try {
      const [{ api }, { saveProfile, markProfilePicked }] = await Promise.all([import("../lib/apiClient"), import("../net/identity")]);
      await saveProfile(api, name, look);
      markProfilePicked();
      onSaved();
      onClose();
    } catch (e) {
      const { errorCopy } = await import("../lib/api");
      setError(errorCopy(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title="Your look" onClose={onClose} testId="home-look" paper>
      <label className="field">
        <span className="field__label">Your name</span>
        <input className="text-field" maxLength={20} value={name} onChange={(e) => setName(e.target.value)} data-autofocus aria-invalid={!!error} />
      </label>
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      <div className="avatar-editor">
        <AvatarPreviewCanvas look={look} size={140} />
        <div className="avatar-editor__opts">
          <OptionGroup label="Body shape" value={look.body} options={BODY_OPTIONS} onChange={(body) => setLook((l) => ({ ...l, body }))} />
          <OptionGroup label="Hat" value={look.hat} options={HAT_OPTIONS} onChange={(hat) => setLook((l) => ({ ...l, hat }))} />
          <OptionGroup label="Face" value={look.face} options={FACE_OPTIONS} onChange={(face) => setLook((l) => ({ ...l, face }))} />
          <Button size="sm" onClick={() => setLook(randomLook(look.colourSlot))}>
            Surprise me
          </Button>
        </div>
      </div>
      <h3 className="subhead">Keep this guest</h3>
      <p className="muted" data-testid="sign-out-copy">
        {SIGN_OUT_COPY}
      </p>
      <div className="share__link">
        <input readOnly className="mono-field" aria-label="Recovery link" value={recovery ?? ""} placeholder="Create a recovery link" onFocus={(e) => e.currentTarget.select()} data-testid="home-recovery-link" />
        <Button onClick={() => void makeRecovery()} data-testid="home-recovery-create">
          Create recovery link
        </Button>
      </div>
      <Button variant="danger" size="sm" onClick={() => void leave()} busy={signingOut} data-testid="sign-out">
        <Icon.LogOut size={16} /> Sign out
      </Button>
      <div className="dialog__actions">
        <Button variant="secondary" onClick={onClose}>
          Not now
        </Button>
        <Button variant="primary" onClick={() => void save()} busy={busy} data-testid="home-look-save">
          Save
        </Button>
      </div>
    </Dialog>
  );
}
