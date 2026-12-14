/**
 * Server identity <-> the person remembered on this device. The server session (an httpOnly cookie)
 * is the identity; the local store only remembers the name and look so the pickers start where you
 * left off and a refresh comes back as the same person.
 */
import type { ApiClient, SessionInfo } from "../lib/api";
import { ensureSession } from "../lib/api";
import { type LocalPerson, personStore } from "../lib/identity";
import { avatarOf, colourOfSlot, lookOf } from "./look";

/** Remember the server's view of us locally (name, look, user id). */
export function adoptSession(s: Pick<SessionInfo, "identity" | "avatar">): LocalPerson {
  const look = lookOf(s.avatar, s.identity.avatarColour);
  personStore.set((p) => ({ ...p, id: s.identity.userId, name: s.identity.displayName, look }));
  return personStore.get();
}

type Ensured = { session: SessionInfo; person: LocalPerson; fresh: boolean };
let inFlight: Promise<Ensured> | null = null;

/**
 * The current server session, starting a guest one from the local name / look if there is none.
 * Single-flight: Home, Discover and StrictMode's double effects all call this at once on a first
 * visit. Without sharing one request each started its own guest, and the last cookie to land could
 * belong to a different guest than the one that just created a world ("You don't have access").
 */
export function ensurePerson(api: ApiClient): Promise<Ensured> {
  if (!inFlight) inFlight = ensurePersonOnce(api).finally(() => { inFlight = null; });
  return inFlight;
}

async function ensurePersonOnce(api: ApiClient): Promise<Ensured> {
  const p = personStore.get();
  const existing = await api.session();
  if (existing) return { session: existing, person: adoptSession(existing), fresh: false };
  const session = await ensureSession(api, { displayName: (p.name || "Guest").slice(0, 40), avatarColour: colourOfSlot(p.look.colourSlot), avatar: avatarOf(p.look) });
  return { session, person: adoptSession(session), fresh: true };
}

/** Save the name / look picked on a join card to the server profile. */
export async function saveProfile(api: ApiClient, name: string, look: LocalPerson["look"]): Promise<LocalPerson> {
  const r = await api.updateProfile({ displayName: name.trim().slice(0, 40), avatarColour: colourOfSlot(look.colourSlot), avatar: avatarOf(look) });
  return adoptSession(r);
}

const PICKED = "bp.profile.picked";

/** Has this device's person chosen a name / look on a join card (or created a world)? */
export function hasPickedProfile(): boolean {
  try {
    return localStorage.getItem(PICKED) === "1";
  } catch {
    return false;
  }
}

export function markProfilePicked(): void {
  try {
    localStorage.setItem(PICKED, "1");
  } catch {
    /* ignore */
  }
}

/**
 * End the server session on this browser and forget the person remembered here. A guest has no
 * password: the only way back to that guest (and the worlds it owns) is a recovery link.
 */
export async function signOut(api: ApiClient): Promise<void> {
  await api.logout();
  try {
    localStorage.removeItem(PICKED);
  } catch {
    /* ignore */
  }
  personStore.set((p) => ({ ...p, id: "usr_local", name: "" }));
}
