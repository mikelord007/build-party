/**
 * In-memory ApiClient for unit tests only (never imported by production code). Results are local
 * fixtures and say so; nothing here pretends to be the server.
 */
import { type Invite, createId } from "@buildparty/protocol";
import { type ApiClient, ApiError, type ApiErrorKind, type GuestRequest, type InvitableRole, type SessionInfo } from "./api";

const notHere = (what: string) => async (): Promise<never> => {
  throw new ApiError("server", `${what} needs the Build Party server.`);
};

export class MockApiClient implements ApiClient {
  readonly kind = "mock" as const;
  private current: SessionInfo | null = null;
  failNext: ApiErrorKind | null = null;

  private maybeFail(): void {
    if (this.failNext) {
      const k = this.failNext;
      this.failNext = null;
      throw new ApiError(k, `mock ${k}`);
    }
  }

  async session() {
    this.maybeFail();
    return this.current;
  }
  async guest(req: GuestRequest) {
    this.maybeFail();
    this.current ??= {
      identity: { userId: createId("user"), displayName: req.displayName, kind: "guest", avatarColour: req.avatarColour ?? "#F04C12", createdAt: new Date().toISOString() },
      avatar: req.avatar ?? { body: "bean", hat: "none", face: "dots" },
      session: { expiresAt: new Date(Date.now() + 86400000).toISOString() },
    };
    return this.current;
  }
  async updateProfile(p: Partial<GuestRequest>) {
    if (!this.current) throw new ApiError("unauthorised", "no session", 401);
    this.current = {
      ...this.current,
      identity: { ...this.current.identity, ...(p.displayName ? { displayName: p.displayName } : {}), ...(p.avatarColour ? { avatarColour: p.avatarColour } : {}) },
      avatar: p.avatar ?? this.current.avatar,
    };
    return this.current;
  }
  async logout() {
    this.current = null;
  }
  createRecoveryLink = notHere("Recovery links");
  recover = notHere("Recovery");
  publicConfig = notHere("Server config");
  async createWorld() {
    this.maybeFail();
    return { worldId: createId("world"), branchId: "main", revision: 1, streamed: false };
  }
  async listWorlds() {
    return [];
  }
  world = notHere("Opening a world");
  updateWorld = notHere("Renaming a world");
  deleteWorld = notHere("Deleting a world");
  transferOwnership = notHere("Transferring a world");
  async members() {
    return [];
  }
  setMemberRole = notHere("Roles");
  removeMember = notHere("Members");
  async createInvite(worldId: string, role: InvitableRole) {
    this.maybeFail();
    const token = "local-invite-token-0000";
    const now = new Date();
    const invite: Invite = { inviteId: createId("invite"), worldId, role, createdBy: this.current?.identity.userId ?? "usr_local", createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + 7 * 86400000).toISOString(), maxUses: 25, uses: 0, revoked: false };
    return { invite, token, url: `http://localhost/join#${token}` };
  }
  async listInvites() {
    return [];
  }
  revokeInvite = notHere("Invites");
  async inspectInvite(token: string) {
    if (!token.startsWith("local")) throw new ApiError("notFound", "invite not found", 404);
    return { worldId: "wld_local", worldTitle: "Local world", ownerName: "You", role: "builder" as const, expiresAt: new Date(Date.now() + 86400000).toISOString() };
  }
  async redeemInvite(token: string) {
    this.maybeFail();
    if (!token.startsWith("local")) throw new ApiError("notFound", "invite not found", 404);
    return { worldId: "wld_local", role: "builder" as const };
  }
  roomTicket = notHere("Rooms");
  roomReconnect = notHere("Rooms");
  async revisions() {
    return { head: 0, revisions: [], nextBefore: null };
  }
  revision = notHere("History");
  behind = notHere("Behind the world");
  async gallery() {
    this.maybeFail();
    return [];
  }
}
