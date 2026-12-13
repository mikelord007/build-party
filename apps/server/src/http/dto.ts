import { BranchId, Colour, CreateWorldRequest, GuestSessionRequest, InvitableRole, UserId, Visibility } from "@buildparty/protocol";
import { z } from "zod";

/**
 * Request DTOs the protocol does not define yet (requested upstream in the report). Everything that
 * exists in `@buildparty/protocol` is used as is.
 */

/** The eight player colours (apps/web/src/styles/tokens.css `--player-1..8`). */
export const PLAYER_COLOURS = ["#F04C12", "#FBC82A", "#74F2BE", "#0A7C80", "#2FB4F8", "#9866F3", "#F27BB6", "#7F4708"] as const;
export const PlayerColour = Colour.refine((c) => (PLAYER_COLOURS as readonly string[]).includes(c), { message: "colour must be one of the eight player colours" });

/** Avatar options (docs/design/experience.md section 2.2); first value is the default. */
export const AVATAR_OPTIONS = {
  body: ["bean", "block", "cone", "orb"],
  hat: ["none", "partyHat", "hardHat", "crown", "wizardHat", "bucketHat", "antlers", "headphones"],
  face: ["dots", "sleepy", "wide", "visor"],
} as const;
export const AvatarOptions = z.strictObject({
  body: z.enum(AVATAR_OPTIONS.body),
  hat: z.enum(AVATAR_OPTIONS.hat),
  face: z.enum(AVATAR_OPTIONS.face),
});
export const DEFAULT_AVATAR = { body: "bean", hat: "none", face: "dots" } as const;

const DisplayName = z.string().trim().min(1).max(40);

export const GuestCreateBody = GuestSessionRequest.extend({ avatarColour: PlayerColour.optional(), avatar: AvatarOptions.optional() });

export const ProfileUpdateBody = z
  .strictObject({ displayName: DisplayName.optional(), avatarColour: PlayerColour.optional(), avatar: AvatarOptions.optional() })
  .refine((b) => b.displayName !== undefined || b.avatarColour !== undefined || b.avatar !== undefined, { message: "nothing to update" });

export const RecoveryRedeemBody = z.strictObject({ token: z.string().min(16).max(256) });

export const CreateWorldBody = CreateWorldRequest.extend({
  /** The prompt the world was created from (shown in history; private to members). */
  prompt: z.string().trim().min(1).max(2000).optional(),
  /** "Start Empty": skip the generated starter content. */
  startEmpty: z.boolean().optional(),
});

export const UpdateWorldBody = z
  .strictObject({ title: z.string().trim().min(1).max(80).optional(), description: z.string().max(500).optional(), visibility: Visibility.optional() })
  .refine((b) => b.title !== undefined || b.description !== undefined || b.visibility !== undefined, { message: "nothing to update" });

export const ChangeRoleBody = z.strictObject({ role: InvitableRole });
export const TransferOwnershipBody = z.strictObject({ userId: UserId });
export const RoomTicketBody = z.strictObject({ branchId: BranchId.optional() });
