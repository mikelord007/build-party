/**
 * What the world screen and HUD talk to: either the offline sandbox (`kind: "local"`, labelled
 * everywhere as local) or a live shared world over the room (`kind: "net"`).
 */
import type { AppliedOperation, WorldState } from "@buildparty/protocol";
import type { EditResult, EditSink, InputSink, LocalIdentity, MeshProvider, PlayerSource, WorldSource } from "../engine/sources";
import type { RemoteSelection } from "../engine/worldView";
import type { NetSession } from "../net/session";

export interface SessionWorld extends WorldSource, EditSink {
  readonly worldState: WorldState;
  readonly history: readonly AppliedOperation[];
}

export interface SessionPlayers extends PlayerSource, InputSink {
  setIdentity(id: LocalIdentity): void;
}

export interface WorldSession {
  readonly kind: "local" | "net";
  readonly world: SessionWorld;
  readonly players: SessionPlayers;
  readonly meshes: MeshProvider;
  setWeather(kind: "clear" | "rain" | "snow" | "fog", intensity: number): Promise<EditResult>;
  setTimeOfDay(hour: number): Promise<EditResult>;
  remoteSelections(): RemoteSelection[];
  /** The live room session (null in the sandbox). */
  readonly net: NetSession | null;
  dispose(): void;
}
