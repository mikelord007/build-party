/**
 * Shared-world panels: invite + members (owners), connection banner and edit conflict cards.
 * Everything here talks to the real server (REST for invites / members, the room for the rest).
 */
import { useEffect, useState } from "react";
import { can, type Role } from "@buildparty/protocol";
import { type ApiClient, type InvitableRole, type InviteInfo, type Member, errorCopy } from "../lib/api";
import { useStore } from "../lib/store";
import { announce } from "../lib/announcer";
import { Button, Dialog, Segmented, Swatch, cx, toast } from "../ui/primitives";
import { Icon } from "../ui/icons";
import type { NetSession } from "../net/session";
import type { ConflictCard } from "../net/netWorld";
import { slotOfColour } from "../net/look";
import { NAP_COPY } from "../net/outage";
import { signOut } from "../net/identity";
import { SIGN_OUT_COPY } from "../net/signOutCopy";
import { fieldWords } from "./colourName";
import { describeValue } from "./conflictValue";

const ROLE_LABEL: Record<Role, string> = { owner: "Owner", builder: "Builder", player: "Player", spectator: "Watching" };
const EXPIRY: { value: string; label: string; sec: number }[] = [
  { value: "1h", label: "1 hour", sec: 3600 },
  { value: "1d", label: "1 day", sec: 86400 },
  { value: "7d", label: "7 days", sec: 7 * 86400 },
];

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    /* clipboard may be blocked; the field is selectable */
  }
}

export function NetSharePanel({ session, worldName, onClose }: { session: NetSession; worldName: string; onClose: () => void }) {
  const api: ApiClient = session.api;
  const role = useStore(session.role);
  const people = useStore(session.people);
  const isOwner = can(role, "manageInvites");
  const [inviteRole, setInviteRole] = useState<InvitableRole>("builder");
  const [expiry, setExpiry] = useState("7d");
  const [link, setLink] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [invites, setInvites] = useState<InviteInfo[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [recovery, setRecovery] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  const reload = async () => {
    if (!isOwner) return;
    try {
      const [i, m] = await Promise.all([api.listInvites(session.worldId), api.members(session.worldId)]);
      setInvites(i);
      setMembers(m);
    } catch (err) {
      toast(errorCopy(err));
    }
  };
  useEffect(() => {
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOwner]);

  const create = async () => {
    setBusy(true);
    try {
      const r = await api.createInvite(session.worldId, inviteRole, { expiresInSec: EXPIRY.find((e) => e.value === expiry)!.sec, maxUses: 25 });
      setLink(r.url);
      await copyText(r.url);
      setCopied(true);
      announce("Invite link created and copied");
      setTimeout(() => setCopied(false), 2000);
      void reload();
    } catch (err) {
      toast(errorCopy(err));
    } finally {
      setBusy(false);
    }
  };

  const online = new Set(people.filter((p) => p.connected).map((p) => p.userId));
  return (
    <Dialog title="Invite friends" onClose={onClose} testId="share-dialog" wide>
      {isOwner ? (
        <>
          <div className="share__role">
            <span className="field-row__label">People who join can</span>
            <Segmented
              label="People who join can"
              value={inviteRole}
              onChange={(v) => {
                setInviteRole(v);
                setLink(null);
              }}
              testId="invite-role"
              options={[
                { value: "builder", label: "Build" },
                { value: "player", label: "Play" },
                { value: "spectator", label: "Watch" },
              ]}
            />
            <span className="field-row__label">Link works for</span>
            <Segmented label="Link works for" value={expiry} onChange={(v) => setExpiry(v)} testId="invite-expiry" options={EXPIRY} />
          </div>
          <div className="share__link">
            <input readOnly className="mono-field" aria-label="Invite link" value={link ?? ""} placeholder="Create a link to share" onFocus={(e) => e.currentTarget.select()} data-testid="invite-link" />
            {link ? (
              <Button
                variant="primary"
                // Replaces the focused "Create link" button: keep focus inside the dialog (Escape, Tab).
                autoFocus
                onClick={() => {
                  void copyText(link);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 2000);
                }}
                data-testid="invite-copy"
              >
                {copied ? (
                  <>
                    <Icon.Check size={16} /> Copied
                  </>
                ) : (
                  "Copy link"
                )}
              </Button>
            ) : (
              <Button variant="primary" onClick={() => void create()} disabled={busy} data-testid="invite-create">
                {busy ? "Creating…" : "Create link"}
              </Button>
            )}
          </div>
          {typeof navigator !== "undefined" && "share" in navigator && link && <Button onClick={() => void navigator.share({ title: "Build Party", text: `Come build ${worldName} with me`, url: link })}>Share…</Button>}
          {invites.filter((i) => !i.revoked && Date.parse(i.expiresAt) > Date.now()).length > 0 && (
            <>
              <h3 className="subhead">Open links</h3>
              <ul className="people" data-testid="invite-list">
                {invites
                  .filter((i) => !i.revoked && Date.parse(i.expiresAt) > Date.now())
                  .map((i) => (
                    <li key={i.inviteId} className="people__row">
                      <span className="people__name">
                        {ROLE_LABEL[i.role]} link <span className="muted">· {i.uses}/{i.maxUses} used · ends {new Date(i.expiresAt).toLocaleDateString()}</span>
                      </span>
                      <Button
                        size="sm"
                        variant="secondary"
                        data-testid="invite-revoke"
                        onClick={async () => {
                          try {
                            await api.revokeInvite(session.worldId, i.inviteId);
                            toast("Link turned off. Nobody new can join with it.");
                            void reload();
                          } catch (err) {
                            toast(errorCopy(err));
                          }
                        }}
                      >
                        Turn off
                      </Button>
                    </li>
                  ))}
              </ul>
            </>
          )}
        </>
      ) : (
        <p className="note">Only the owner can invite people to this world. Ask them for a link.</p>
      )}
      <h3 className="subhead">{isOwner ? "Members" : "In this world"}</h3>
      <ul className="people" data-testid="members">
        {(isOwner && members.length ? members.map((m) => ({ userId: m.userId, name: m.displayName, slot: slotOfColour(m.avatarColour), role: m.role })) : people.map((p) => ({ userId: p.userId, name: p.name, slot: p.slot, role: p.role }))).map((m) => {
          const you = m.userId === session.players.identity().id;
          return (
            <li key={m.userId} className="people__row" data-testid="member-row" data-user={m.userId}>
              <Swatch slot={m.slot} />
              <span className="people__name">
                {m.name}
                {you && <span className="muted"> (you)</span>}
                {online.has(m.userId) && <span className="muted"> · here now</span>}
              </span>
              {isOwner && !you && m.role !== "owner" ? (
                <>
                  <select
                    className="text-field"
                    aria-label={`Role for ${m.name}`}
                    value={m.role}
                    data-testid="member-role"
                    onChange={async (e) => {
                      try {
                        await api.setMemberRole(session.worldId, m.userId, e.target.value as InvitableRole);
                        toast(`${m.name} is now ${ROLE_LABEL[e.target.value as Role].toLowerCase()}.`);
                        void reload();
                      } catch (err) {
                        toast(errorCopy(err));
                      }
                    }}
                  >
                    <option value="builder">Builder</option>
                    <option value="player">Player</option>
                    <option value="spectator">Watching</option>
                  </select>
                  <Button
                    size="sm"
                    variant="danger"
                    data-testid="member-remove"
                    onClick={async () => {
                      try {
                        await api.removeMember(session.worldId, m.userId);
                        toast(`${m.name} was removed from this world.`);
                        void reload();
                      } catch (err) {
                        toast(errorCopy(err));
                      }
                    }}
                  >
                    Remove
                  </Button>
                </>
              ) : (
                <span className={cx("role-badge", m.role === "owner" && "role-badge--owner")}>{ROLE_LABEL[m.role]}</span>
              )}
            </li>
          );
        })}
      </ul>
      {
        <>
          <h3 className="subhead">{role === "owner" ? "Keep your owner access" : "Keep this guest"}</h3>
          <p className="muted">
            You're signed in as a guest on this browser. A recovery link signs you back in{role === "owner" ? " as the owner" : ""} on another browser, after clearing cookies or after signing out. Keep it private.
          </p>
          <div className="share__link">
            <input readOnly className="mono-field" aria-label="Recovery link" value={recovery ?? ""} placeholder="Create a recovery link" onFocus={(e) => e.currentTarget.select()} data-testid="recovery-link" />
            <Button
              onClick={async () => {
                try {
                  const r = await api.createRecoveryLink();
                  setRecovery(r.url);
                  await copyText(r.url);
                  toast("Recovery link copied. Keep it somewhere safe.");
                } catch (err) {
                  toast(errorCopy(err));
                }
              }}
              data-testid="recovery-create"
            >
              Create recovery link
            </Button>
          </div>
        </>
      }
      <h3 className="subhead">Sign out</h3>
      <p className="muted" data-testid="world-sign-out-copy">
        {SIGN_OUT_COPY}
      </p>
      <Button
        variant="danger"
        size="sm"
        busy={signingOut}
        data-testid="world-sign-out"
        onClick={async () => {
          setSigningOut(true);
          try {
            await signOut(api);
            location.assign("/");
          } catch (err) {
            toast(errorCopy(err));
            setSigningOut(false);
          }
        }}
      >
        <Icon.LogOut size={16} /> Sign out
      </Button>
    </Dialog>
  );
}

// ------------------------------------------------------------------------------------- banner

export function ConnectionBanner({ session }: { session: NetSession }) {
  const st = useStore(session.status);
  if (st.status === "live" && !st.notice) return null;
  if (st.status === "live") return null;
  if (st.status === "connecting") return null;
  const text = st.status === "offline" ? "You're offline. Changes wait until you're back." : st.status === "asleep" ? NAP_COPY : st.status === "ended" ? (st.detail ?? "You left this world.") : (st.detail ?? (st.status === "reconnecting" ? "Connection lost. Reconnecting…" : "Rejoining the world…"));
  return (
    <div className={cx("net-banner glass-strong", `net-banner--${st.status}`)} role="status" aria-live="polite" data-testid="net-banner" data-status={st.status}>
      {st.status === "reconnecting" || st.status === "rejoining" ? <span className="net-banner__spin" aria-hidden="true" /> : null}
      <span>{text}</span>
      {st.status === "ended" && (
        <Button size="sm" onClick={() => location.assign("/")}>
          Go home
        </Button>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------ conflicts

const isHex = (v: unknown): v is string => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);

export function ConflictCards({ session }: { session: NetSession }) {
  const cards = useStore(session.world.conflicts);
  const me = session.players.identity();
  if (!cards.length) return null;
  const card = cards[cards.length - 1] as ConflictCard;
  const resolve = async (choice: ConflictCard["choices"][number], retargetId?: string) => {
    const r = await session.world.resolveConflict(card.operationId, choice, retargetId);
    if (r.ok) toast(choice === "keepMine" ? "Kept your version." : "Applied to the new target.");
    else if (r.kind !== "nothing") toast(r.message);
    else toast(r.message);
  };
  // Who changed it first: named when we know them; the person themselves only via another tab.
  const nameOf = (userId: string | null) => (!userId ? null : userId === me.id ? "You (another tab)" : (card.people[userId]?.displayName ?? session.personOf(userId).name));
  const firstAuthor = card.items.find((x) => x.theirAuthor)?.theirAuthor ?? null;
  const firstName = nameOf(firstAuthor);
  const title = !firstAuthor ? "Someone changed this first" : firstAuthor === me.id ? "You changed this in another tab first" : `${firstName} changed this first`;
  const who = !firstAuthor ? "someone else" : firstAuthor === me.id ? "your other tab" : firstName;
  return (
    <Dialog title={title} onClose={() => void resolve("cancel")} testId="conflict-card">
      <p className="dialog__text">
        “{card.label}” touches something {who} just changed. Choose which version to keep.
      </p>
      {card.items.map((it, i) => {
        const theirs = nameOf(it.theirAuthor) ?? "Someone";
        const theirSlot = it.theirAuthor ? session.personOf(it.theirAuthor).slot : 1;
        const mySlot = me.look.colourSlot;
        const field = String(it.field);
        const possessive = it.theirAuthor === me.id ? "the other tab's" : it.theirAuthor ? `${theirs}'s` : "theirs";
        // Review P1-20: "Tower three · colour", swatches named by colour, each bordered in its author's colour.
        return (
          <div key={i} className="conflict-row" data-testid="conflict-item">
            <p className="muted">
              {it.name} · {fieldWords(field)}
            </p>
            <div className="conflict-row__choices">
              <div className="conflict-swatch" data-testid="conflict-mine">
                {isHex(it.mine) && <span className="mat-swatch" style={{ background: it.mine, borderColor: `var(--player-${mySlot})` }} aria-hidden="true" />}
                <span>
                  <strong>{me.name} (you)</strong>
                  <br />
                  <span>{describeValue(field, it.mine, it.theirs, possessive)}</span>
                </span>
              </div>
              <div className="conflict-swatch" data-testid="conflict-theirs">
                {isHex(it.theirs) && <span className="mat-swatch" style={{ background: it.theirs, borderColor: `var(--player-${theirSlot})` }} aria-hidden="true" />}
                <span>
                  <strong>{theirs}</strong>
                  <br />
                  <span>{describeValue(field, it.theirs, it.mine, "yours")}</span>
                </span>
              </div>
            </div>
          </div>
        );
      })}
      {card.deleted.map((d) => (
        <div key={d.id} className="conflict-row">
          <p>
            What you were changing was deleted.
            {d.candidates.length ? " Apply your change to something similar instead?" : ""}
          </p>
          {d.candidates.slice(0, 3).map((c) => (
            <Button key={c.id} size="sm" onClick={() => void resolve("retarget", c.id)} data-testid="conflict-retarget">
              Apply to {c.name}
            </Button>
          ))}
        </div>
      ))}
      <div className="dialog__actions">
        {card.choices.includes("keepTheirs") && (
          <Button variant="secondary" onClick={() => void resolve("keepTheirs")} data-testid="conflict-keep-theirs">
            {!firstAuthor ? "Keep theirs" : firstAuthor === me.id ? "Keep the other tab's" : `Keep ${firstName}'s`}
          </Button>
        )}
        {card.choices.includes("keepMine") && (
          <Button variant="secondary" onClick={() => void resolve("keepMine")} data-testid="conflict-keep-mine">
            Keep mine
          </Button>
        )}
        {!card.choices.includes("keepTheirs") && (
          <Button variant="secondary" onClick={() => void resolve("cancel")} data-testid="conflict-cancel">
            Never mind
          </Button>
        )}
      </div>
      <p className="muted">Nothing is lost: both versions are in History.</p>
    </Dialog>
  );
}
