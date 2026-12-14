/**
 * Invitation card (spec 2.1 to 2.4): logo, invite line, presence, name, colour, avatar customiser
 * with a live 3D preview (lazy-loaded engine, its own small WebGL context), role line, join button.
 */
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { Role } from "@buildparty/protocol";
import type { AvatarLook } from "../engine/sources";
import type { AvatarPreview } from "../engine/avatarPreview";
import { BODY_OPTIONS, FACE_OPTIONS, HAT_OPTIONS, ROLE_COPY, SHAPE_GLYPHS, colourName, randomLook, validateName } from "../lib/identity";
import { DEFAULT_PLAYERS } from "../engine/palette";
import { settingsStore, effectiveReducedMotion } from "../lib/settings";
import { Badge, Button, RoleBadge, Swatch, cx } from "../ui/primitives";
import { navigate } from "../lib/router";

export interface JoinResult {
  name: string;
  look: AvatarLook;
}

export function OptionGroup<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly { value: T; label: string }[]; onChange: (v: T) => void }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const idx = options.findIndex((o) => o.value === value);
  return (
    <div className="opt-group">
      <span className="opt-group__label" aria-hidden="true">
        {label}
      </span>
      <div role="radiogroup" aria-label={label} className="opt-group__row">
        {options.map((o, i) => (
          <button
            key={o.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={o.value === value}
            tabIndex={i === idx ? 0 : -1}
            className={cx("opt", o.value === value && "is-on")}
            onClick={() => onChange(o.value)}
            onKeyDown={(e) => {
              const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
              if (!d) return;
              e.preventDefault();
              const j = (idx + d + options.length) % options.length;
              onChange(options[j]!.value);
              refs.current[j]?.focus();
            }}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Live avatar preview: loads the engine lazily; falls back to a flat swatch if WebGL is missing. */
export function AvatarPreviewCanvas({ look, size = 160 }: { look: AvatarLook; size?: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const preview = useRef<AvatarPreview | null>(null);
  const [failed, setFailed] = useState(false);
  const lookRef = useRef(look);
  lookRef.current = look;
  useEffect(() => {
    let cancelled = false;
    let p: AvatarPreview | null = null;
    void import("../engine/avatarPreview")
      .then(({ createAvatarPreview }) => {
        if (cancelled || !canvas.current) return;
        try {
          p = createAvatarPreview(canvas.current, lookRef.current, { reducedMotion: effectiveReducedMotion(settingsStore.get()) });
          preview.current = p;
        } catch {
          setFailed(true);
        }
      })
      .catch(() => setFailed(true));
    return () => {
      cancelled = true;
      p?.dispose();
      preview.current = null;
    };
  }, []);
  useEffect(() => {
    preview.current?.setLook(look);
  }, [look]);
  return (
    <div className="avatar-preview" style={{ width: size, height: size }}>
      {failed ? <Swatch slot={look.colourSlot} size={64} /> : <canvas ref={canvas} width={size * 2} height={size * 2} aria-hidden="true" data-testid="avatar-preview" />}
    </div>
  );
}

export function JoinCard({ worldName, ownerName, role, here, takenSlots = [], takenNames = [], initialName, initialLook, local, onJoin, note, fromPlayLink }: {
  worldName: string;
  ownerName: string;
  role: Role;
  here: readonly { name: string; slot: number }[];
  takenSlots?: readonly { slot: number; by: string }[];
  takenNames?: readonly string[];
  initialName: string;
  initialLook: AvatarLook;
  local?: boolean;
  note?: ReactNode;
  onJoin: (r: JoinResult) => void;
  /** Opened from a public play link (review P2-23): "You're about to play", not an invitation. */
  fromPlayLink?: boolean;
}) {
  const nameId = useId();
  const errId = useId();
  const firstFree = DEFAULT_PLAYERS.find((p) => !takenSlots.some((t) => t.slot === p.slot))?.slot ?? 1;
  const [name, setName] = useState(initialName);
  const [look, setLook] = useState<AvatarLook>(() => (takenSlots.some((t) => t.slot === initialLook.colourSlot) ? { ...initialLook, colourSlot: firstFree } : initialLook));
  const [error, setError] = useState<{ message: string; suggestion?: string } | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => nameRef.current?.focus(), []);

  const check = (): boolean => {
    const v = validateName(name, takenNames);
    if (v.ok) {
      setError(null);
      return true;
    }
    setError({ message: v.message, suggestion: v.suggestion });
    return false;
  };
  const submit = () => {
    if (!check()) {
      nameRef.current?.focus();
      return;
    }
    onJoin({ name: name.trim(), look });
  };
  const copy = ROLE_COPY[role];
  return (
    <div className="join-card" data-surface="paper" data-testid="join-card">
      <img className="join-card__logo" src="/brand/logo-light.svg" alt="Build Party" height={56} />
      <p className="join-card__invited">{fromPlayLink ? "You're about to play" : role === "owner" ? "Welcome to" : `${ownerName} invited you to`}</p>
      <h1 className="join-card__world">
        {worldName} {local && <Badge kind="local">Local</Badge>}
      </h1>
      <p className="join-card__here">
        {here.length ? (
          <>
            <span className="swatches">
              {here.slice(0, 4).map((h) => (
                <Swatch key={h.name} slot={h.slot} />
              ))}
            </span>{" "}
            {here.length} here now
          </>
        ) : (
          "Nobody's here yet. You'll be first."
        )}
      </p>
      {note}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        noValidate
      >
        <label htmlFor={nameId} className="field__label">
          Your name
        </label>
        <input id={nameId} ref={nameRef} className="text-field" maxLength={20} autoComplete="nickname" value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name && check()} aria-invalid={!!error} aria-describedby={error ? errId : undefined} data-testid="join-name" />
        {error && (
          <p id={errId} className="field__error" role="alert">
            {error.message}{" "}
            {error.suggestion && (
              <button
                type="button"
                className="chip-btn"
                onClick={() => {
                  setName(error.suggestion!);
                  setError(null);
                }}
              >
                {error.suggestion}
              </button>
            )}
          </p>
        )}
        <span className="field__label" id={`${nameId}-colour`}>
          Your colour
        </span>
        <div role="radiogroup" aria-labelledby={`${nameId}-colour`} className="colour-grid">
          {DEFAULT_PLAYERS.map((p) => {
            const taken = takenSlots.find((t) => t.slot === p.slot);
            const on = look.colourSlot === p.slot;
            return (
              <button
                key={p.slot}
                type="button"
                role="radio"
                aria-checked={on}
                aria-disabled={!!taken}
                aria-label={`${colourName(p.slot)}${taken ? `, taken by ${taken.by}` : ""}`}
                tabIndex={on ? 0 : -1}
                className={cx("colour", on && "is-on", taken && "is-taken")}
                style={{ background: `var(--player-${p.slot})`, color: `var(--player-${p.slot}-on)` }}
                onClick={() => !taken && setLook((l) => ({ ...l, colourSlot: p.slot }))}
                onKeyDown={(e) => {
                  const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
                  if (!d) return;
                  e.preventDefault();
                  let s = look.colourSlot;
                  for (let k = 0; k < 8; k++) {
                    s = ((s - 1 + d + 8) % 8) + 1;
                    if (!takenSlots.some((t) => t.slot === s)) break;
                  }
                  setLook((l) => ({ ...l, colourSlot: s }));
                  (e.currentTarget.parentElement?.children[s - 1] as HTMLElement | undefined)?.focus();
                }}
              >
                <span aria-hidden="true">{SHAPE_GLYPHS[p.shape]}</span>
              </button>
            );
          })}
        </div>
        <span className="field__label">Your avatar</span>
        <div className="avatar-editor">
          <AvatarPreviewCanvas look={look} />
          <div className="avatar-editor__opts">
            <OptionGroup label="Body shape" value={look.body} options={BODY_OPTIONS} onChange={(body) => setLook((l) => ({ ...l, body }))} />
            <OptionGroup label="Hat" value={look.hat} options={HAT_OPTIONS} onChange={(hat) => setLook((l) => ({ ...l, hat }))} />
            <OptionGroup label="Face" value={look.face} options={FACE_OPTIONS} onChange={(face) => setLook((l) => ({ ...l, face }))} />
            <Button size="sm" onClick={() => setLook((l) => randomLook(l.colourSlot))}>
              Surprise me
            </Button>
          </div>
        </div>
        <p className="join-card__role">
          <RoleBadge role={role} /> {copy.line(ownerName)}
        </p>
        <Button type="submit" variant="primary" size="lg" className="join-card__go" data-testid="join-submit">
          {copy.join}
        </Button>
        <p className="join-card__hint">You'll walk with W A S D or the on-screen stick. You can change your look later in Settings.</p>
      </form>
    </div>
  );
}

/** Spec 2.4 error states. */
export function EntryError({ title, line }: { title: string; line: string }) {
  return (
    <div className="join-card" data-surface="paper" data-testid="entry-error">
      <img className="join-card__logo" src="/brand/logo-light.svg" alt="Build Party" height={56} />
      <h1 className="join-card__world">{title}</h1>
      <p className="muted">{line}</p>
      <Button variant="primary" size="lg" onClick={() => navigate("/")}>
        Go to Home
      </Button>
    </div>
  );
}
