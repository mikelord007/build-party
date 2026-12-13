/** Public engine surface (framework-free). React imports only from here. */
export { createWorldView } from "./worldView";
export type { WorldView, WorldViewOptions, WorldViewEvents, WorldDebugState, Tool, Quality, HoverInfo, FrameStats, RemoteSelection } from "./worldView";
export { createAvatarPreview } from "./avatarPreview";
export type { AvatarPreview } from "./avatarPreview";
export type * from "./sources";
export type { Target } from "./targets";
export type { Command, Mode, InputContext } from "./inputContext";
export { FocusManager, contextFor, isTextEntry } from "./inputContext";
export type { GizmoMode, SnapSettings } from "./gizmo";
export { PlaceholderMeshProvider } from "./placeholders";
export { debugCounters } from "./disposables";
export { readPaletteFromCss, DEFAULT_PALETTE, playerColour, nearestRigName } from "./palette";
export type { WorldPalette, PlayerColour, Rig, TimeOfDayName } from "./palette";
