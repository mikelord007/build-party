/**
 * Avatar look <-> server profile. The server stores the player colour as one of the eight
 * PLAYER_COLOURS (hex) and the avatar as protocol AVATAR_OPTIONS names; the engine uses colour slots
 * 1..8 and shorter hat names.
 */
import { AVATAR_OPTIONS, type AvatarOptions, PLAYER_COLOURS } from "@buildparty/protocol";
import type { AvatarLook, BodyShape, FaceKind, HatKind } from "../engine/sources";

const HAT_TO_SERVER: Record<HatKind, AvatarOptions["hat"]> = {
  none: "none",
  party: "partyHat",
  hard: "hardHat",
  crown: "crown",
  wizard: "wizardHat",
  bucket: "bucketHat",
  antlers: "antlers",
  headphones: "headphones",
};
const HAT_FROM_SERVER = Object.fromEntries(Object.entries(HAT_TO_SERVER).map(([k, v]) => [v, k])) as Record<string, HatKind>;

export function slotOfColour(hex: string | null | undefined): number {
  const i = (PLAYER_COLOURS as readonly string[]).indexOf((hex ?? "").toUpperCase());
  return i >= 0 ? i + 1 : 1;
}

export function colourOfSlot(slot: number): (typeof PLAYER_COLOURS)[number] {
  return PLAYER_COLOURS[Math.min(PLAYER_COLOURS.length, Math.max(1, Math.round(slot))) - 1] as (typeof PLAYER_COLOURS)[number];
}

export function avatarOf(look: AvatarLook): AvatarOptions {
  return { body: look.body, hat: HAT_TO_SERVER[look.hat] ?? "none", face: look.face };
}

/** Server avatar + colour -> engine look (unknown names fall back to the defaults). */
export function lookOf(avatar: { body?: string; hat?: string; face?: string } | null | undefined, colour: string | null | undefined): AvatarLook {
  const body = (AVATAR_OPTIONS.body as readonly string[]).includes(avatar?.body ?? "") ? (avatar!.body as BodyShape) : "bean";
  const face = (AVATAR_OPTIONS.face as readonly string[]).includes(avatar?.face ?? "") ? (avatar!.face as FaceKind) : "dots";
  const hat = HAT_FROM_SERVER[avatar?.hat ?? ""] ?? "none";
  return { body, hat, face, colourSlot: slotOfColour(colour) };
}
