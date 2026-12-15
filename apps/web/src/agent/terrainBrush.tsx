/**
 * Terrain brush (shared worlds): raise / lower / flatten / smooth / paint a round region at the
 * marked spot (or where you stand). Each stroke reserves its region for a few seconds (so a
 * collaborator's stroke there waits), then proposes one real `terrain.edit` through the room.
 */
import { useState } from "react";
import { type ClientProposal, type SurfaceType, SURFACE_TYPES, type TerrainEdit, createId } from "@buildparty/protocol";
import { announce } from "../lib/announcer";
import { Button, IconButton, Segmented, Slider, toast } from "../ui/primitives";
import { Icon } from "../ui/icons";
import { useRailPopover } from "../ui/railPopover";
import type { WorldCtx } from "../world/hud";

type Kind = "raise" | "lower" | "flatten" | "smooth" | "paint";
const KINDS: readonly { value: Kind; label: string }[] = [
  { value: "raise", label: "Raise" },
  { value: "lower", label: "Lower" },
  { value: "flatten", label: "Flatten" },
  { value: "smooth", label: "Smooth" },
  { value: "paint", label: "Paint" },
];

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Centre of the stroke: the last marked spot, else the avatar's feet. */
function strokeCentre(ctx: WorldCtx): [number, number, number] | null {
  const spot = [...ctx.view.targets()].reverse().find((t) => t.kind === "spot");
  if (spot && spot.kind === "spot") return [spot.point[0], spot.point[1], spot.point[2]];
  const sel = ctx.view.captureSelectionContext();
  return sel.player ? [sel.player.position[0], sel.player.position[1], sel.player.position[2]] : null;
}

export function terrainEditFor(kind: Kind, centre: [number, number, number], radius: number, strength: number, surface: SurfaceType): TerrainEdit {
  const region = { shape: "circle" as const, centre: [r2(centre[0]), r2(centre[2])] as [number, number], radius };
  const falloff = r2(radius * 0.4);
  switch (kind) {
    case "raise":
    case "lower":
      return { kind, region, strength: r2(strength), falloff };
    case "flatten":
      return { kind, region, strength: 1, falloff, targetHeight: r2(centre[1]) };
    case "smooth":
      return { kind, region, strength: 0.8, falloff };
    case "paint":
      return { kind, region, surface, falloff: 0 };
  }
}

export function TerrainBrush({ ctx }: { ctx: WorldCtx }) {
  const net = ctx.session.net;
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<Kind>("raise");
  const [radius, setRadius] = useState(6);
  const [strength, setStrength] = useState(2);
  const [surface, setSurface] = useState<SurfaceType>("grass");
  const [busy, setBusy] = useState(false);
  // Esc / click outside close it (clicks on the ground mark the spot, so they keep it open).
  const pop = useRailPopover(open, () => setOpen(false), { grow: "up", keepOnCanvas: true });
  if (!net) return null;

  const stroke = async () => {
    const c = strokeCentre(ctx);
    if (!c) return;
    setBusy(true);
    const reservationId = createId("operation").replace(/^op_/, "res_");
    net.raw("reserve.acquire", { reservationId, purpose: "terrain", target: { kind: "region", region: { min: [r2(c[0] - radius), r2(c[1] - 40), r2(c[2] - radius)], max: [r2(c[0] + radius), r2(c[1] + 40), r2(c[2] + radius)] } }, ttlMs: 4000 });
    try {
      const w = ctx.session.world.context();
      const label = `${KINDS.find((k) => k.value === kind)!.label} the ground`;
      const r = await net.world.propose({ schemaVersion: 1, operationId: createId("operation"), worldId: w.worldId, branchId: w.branchId, baseRevision: w.baseRevision, label, reads: [], changes: [{ op: "terrain.edit", edit: terrainEditFor(kind, c, radius, strength, surface) }] } as ClientProposal);
      if (r.ok) announce(`${label}: done. Ctrl+Z undoes it.`);
      else toast(r.message ?? "That terrain change wasn't applied.");
    } finally {
      net.raw("reserve.release", { reservationId });
      setBusy(false);
    }
  };

  return (
    <span className="pop-anchor" ref={pop.anchorRef}>
      <IconButton label="Terrain brush" tipSide="left" pressed={open} onClick={() => setOpen((o) => !o)} data-testid="terrain-brush">
        <Icon.Hill size={24} />
      </IconButton>
      {open && (
        <div ref={pop.popRef} style={pop.style} className="popover terrain-pop glass-strong" role="dialog" aria-label="Terrain brush" data-testid="terrain-pop">
          <Segmented label="Brush" value={kind} options={KINDS} onChange={setKind} testId="terrain-kind" />
          <Slider label="Size" value={radius} min={2} max={30} step={1} onChange={setRadius} format={(v) => `${v} m`} />
          {(kind === "raise" || kind === "lower") && <Slider label="Height" value={strength} min={0.5} max={10} step={0.5} onChange={setStrength} format={(v) => `${v} m`} />}
          {kind === "paint" && (
            <label className="field-row">
              <span className="field-row__label">Ground</span>
              <select className="text-field" value={surface} onChange={(e) => setSurface(e.target.value as SurfaceType)} data-testid="terrain-surface">
                {SURFACE_TYPES.map((s) => (
                  <option key={s} value={s}>
                    {s[0]!.toUpperCase() + s.slice(1)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <p className="muted agent-small">Works at the spot you marked (press 2 and click the ground), or where you stand.</p>
          <Button variant="primary" size="sm" disabled={busy} onClick={() => void stroke()} data-testid="terrain-apply">
            {busy ? "Shaping…" : "Shape the ground"}
          </Button>
        </div>
      )}
    </span>
  );
}
