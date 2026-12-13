// Room state shared by server, Node client and browser client.
// Uses the schema v5 `schema()` builder: no decorators, so no experimentalDecorators /
// useDefineForClassFields requirements, and the same module bundles cleanly with Vite.
import { schema, t, type SchemaType } from '@colyseus/schema';

export const Player = schema({
  name: t.string(),
  x: t.float32(),
  y: t.float32(),
  z: t.float32(),
  yaw: t.float32(),
  connected: t.boolean().default(true),
}, 'Player');
export type Player = SchemaType<typeof Player>;

export const WorldState = schema({
  worldId: t.string(),
  branch: t.string(),
  revision: t.uint32(),
  tick: t.uint32(),
  players: t.map(Player),
}, 'WorldState');
export type WorldState = SchemaType<typeof WorldState>;

/** Join options the client (or the API server, for server-issued reservations) passes. */
export interface WorldJoinOptions {
  worldId: string;
  branch: string;
  ticket?: string;
  name?: string;
}
