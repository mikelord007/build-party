/** The local person: name, look and role (spec 2.1 / 2.2), remembered on this device. */
import type { Role } from "@buildparty/protocol";
import type { AvatarLook, BodyShape, FaceKind, HatKind } from "../engine/sources";
import { DEFAULT_PLAYERS } from "../engine/palette";
import { createStore } from "./store";

export const BODY_OPTIONS: readonly { value: BodyShape; label: string }[] = [
  { value: "bean", label: "Bean" },
  { value: "block", label: "Block" },
  { value: "cone", label: "Cone" },
  { value: "orb", label: "Orb" },
];
export const HAT_OPTIONS: readonly { value: HatKind; label: string }[] = [
  { value: "none", label: "None" },
  { value: "party", label: "Party hat" },
  { value: "hard", label: "Hard hat" },
  { value: "crown", label: "Crown" },
  { value: "wizard", label: "Wizard hat" },
  { value: "bucket", label: "Bucket hat" },
  { value: "antlers", label: "Antlers" },
  { value: "headphones", label: "Headphones" },
];
export const FACE_OPTIONS: readonly { value: FaceKind; label: string }[] = [
  { value: "dots", label: "Dots" },
  { value: "sleepy", label: "Sleepy" },
  { value: "wide", label: "Wide" },
  { value: "visor", label: "Visor" },
];

export const SHAPE_GLYPHS: Record<string, string> = {
  circle: "●",
  triangle: "▲",
  square: "■",
  diamond: "◆",
  star: "★",
  hexagon: "⬢",
  heart: "♥",
  plus: "✚",
};

export function colourName(slot: number): string {
  return DEFAULT_PLAYERS.find((p) => p.slot === slot)?.name ?? `Colour ${slot}`;
}

export interface LocalPerson {
  id: string;
  name: string;
  look: AvatarLook;
  role: Role;
}

const KEY = "bp.identity.v1";

function load(): LocalPerson {
  const fallback: LocalPerson = { id: "usr_local", name: "", look: { body: "bean", hat: "party", face: "dots", colourSlot: 1 }, role: "owner" };
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(KEY) : null;
    if (!raw) return fallback;
    const p = JSON.parse(raw) as Partial<LocalPerson>;
    return { ...fallback, ...p, look: { ...fallback.look, ...(p.look ?? {}) } };
  } catch {
    return fallback;
  }
}

export const personStore = createStore<LocalPerson>(load());
personStore.subscribe(() => {
  try {
    localStorage.setItem(KEY, JSON.stringify(personStore.get()));
  } catch {
    /* ignore */
  }
});

export function validateName(name: string, taken: readonly string[] = []): { ok: true } | { ok: false; message: string; suggestion?: string } {
  const n = name.trim();
  if (!n) return { ok: false, message: "Add a name so your friends know it's you." };
  if (taken.some((t) => t.toLowerCase() === n.toLowerCase())) return { ok: false, message: `${n} is already here. Try ${n}2?`, suggestion: `${n}2` };
  return { ok: true };
}

export function randomLook(colourSlot: number, rnd: () => number = Math.random): AvatarLook {
  const pick = <T,>(a: readonly { value: T }[]) => a[Math.floor(rnd() * a.length)]!.value;
  return { body: pick(BODY_OPTIONS), hat: pick(HAT_OPTIONS), face: pick(FACE_OPTIONS), colourSlot };
}

export const ROLE_COPY: Record<Role, { badge: string; line: (owner: string) => string; join: string }> = {
  owner: { badge: "Owner", line: () => "This is your world.", join: "Enter world" },
  builder: { badge: "Builder", line: () => "You can build here.", join: "Join world" },
  player: { badge: "Player", line: (o) => `You can play here. Ask ${o} if you want to build.`, join: "Join world" },
  spectator: { badge: "Watching", line: (o) => `You're watching. Ask ${o} to let you in.`, join: "Start watching" },
};
