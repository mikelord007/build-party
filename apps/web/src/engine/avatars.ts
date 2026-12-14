/**
 * Avatars (spec 10.6): body/hands/feet as separate parts for procedural idle bob, walk waddle,
 * sprint lean and jump squash-and-stretch; a soft blob shadow; a ground ring under the local
 * player; crisp DOM name labels (distance-scaled, faded, hidden after 0.5 s of terrain occlusion,
 * "..." while typing).
 */
import { type Heightfield, heightAt, isInsideTerrain, raycastTerrain } from "@buildparty/simulation";
import { avatarMaterial } from "./avatarMaterial";
import { pc, Resources, createMesh } from "./pc";
import { AVATAR, avatarMeshKey, buildAvatarMeshes } from "./avatarMesh";
import type { AvatarLook, MeshData, Vec3 } from "./sources";
import { type WorldPalette, playerColour } from "./palette";

import { edgePlacement, hudEdgeInsets } from "./edge";

export interface AvatarState {
  id: string;
  name: string;
  look: AvatarLook;
  position: Vec3;
  yawDeg: number;
  speed: number;
  grounded: boolean;
  sprinting: boolean;
  typing: boolean;
  disconnected: boolean;
  local: boolean;
  /** Pointing at something: an off-screen pointer gets an edge indicator (spec 3.7). */
  pointing?: boolean;
}

interface MeshSet {
  body: pc.Mesh[];
  hand: pc.Mesh[];
  foot: pc.Mesh[];
  refs: number;
}

interface Av {
  key: string;
  state: AvatarState;
  root: pc.Entity;
  pivot: pc.Entity;
  body: pc.Entity;
  hands: [pc.Entity, pc.Entity];
  feet: [pc.Entity, pc.Entity];
  shadow: pc.Entity;
  ring: pc.Entity | null;
  label: HTMLDivElement;
  labelName: HTMLSpanElement;
  edge: HTMLDivElement;
  phase: number;
  wasGrounded: boolean;
  landT: number;
  occludedFor: number;
  lean: number;
}

const SHAPE_GLYPH: Record<string, string> = {
  circle: "●",
  triangle: "▲",
  square: "■",
  diamond: "◆",
  star: "★",
  hexagon: "⬢",
  heart: "♥",
  plus: "✚",
};

export interface LabelInfo {
  id: string;
  visible: boolean;
  x: number;
  y: number;
  scale: number;
  /** "edge": off screen, shown as an indicator clamped to the nearest screen edge. */
  mode: "full" | "dot" | "hidden" | "edge";
}

export class AvatarView {
  readonly root: pc.Entity;
  private readonly avatars = new Map<string, Av>();
  private readonly meshes = new Map<string, MeshSet>();
  private readonly shadowMesh: pc.Mesh;
  private readonly ringMesh: pc.Mesh;
  private readonly labelsEl: HTMLDivElement;
  private biggerLabels = false;

  constructor(
    private readonly app: pc.AppBase,
    private readonly res: Resources,
    private readonly palette: () => WorldPalette,
    labelHost: HTMLElement | null,
  ) {
    this.root = new pc.Entity("avatars");
    app.root.addChild(this.root);
    // Blob shadow: radial alpha disc.
    const pos: number[] = [];
    const col: number[] = [];
    const n = 16;
    for (let i = 0; i < n; i++) {
      const a0 = (i / n) * Math.PI * 2, a1 = ((i + 1) / n) * Math.PI * 2;
      for (const [r0, r1, al0, al1] of [[0, 0.32, 0.42, 0.3], [0.32, 0.5, 0.3, 0]] as const) {
        const p = (a: number, r: number) => [Math.sin(a) * r, 0, Math.cos(a) * r];
        const quad = [p(a0, r0), p(a1, r1), p(a1, r0), p(a0, r0), p(a0, r1), p(a1, r1)];
        const al = [al0, al1, al0, al0, al1, al1];
        quad.forEach((q, k) => {
          pos.push(...q);
          col.push(43, 26, 63, Math.round((al[k] as number) * 255));
        });
      }
    }
    this.shadowMesh = res.track(createMesh(app.graphicsDevice, { positions: new Float32Array(pos), colors: new Uint8Array(col) }));
    // Ground ring (local player): annulus.
    const rp: number[] = [];
    for (let i = 0; i < 24; i++) {
      const a0 = (i / 24) * Math.PI * 2, a1 = ((i + 1) / 24) * Math.PI * 2;
      const p = (a: number, r: number) => [Math.sin(a) * r, 0, Math.cos(a) * r];
      rp.push(...p(a0, 0.52), ...p(a1, 0.6), ...p(a1, 0.52), ...p(a0, 0.52), ...p(a0, 0.6), ...p(a1, 0.6));
    }
    this.ringMesh = res.track(createMesh(app.graphicsDevice, { positions: new Float32Array(rp) }));
    this.labelsEl = document.createElement("div");
    this.labelsEl.className = "bp-labels";
    this.labelsEl.setAttribute("aria-hidden", "true");
    labelHost?.appendChild(this.labelsEl);
  }

  setBiggerLabels(on: boolean): void {
    this.biggerLabels = on;
    this.labelsEl.classList.toggle("bp-labels--big", on);
  }

  get count(): number {
    return this.avatars.size;
  }

  ids(): string[] {
    return [...this.avatars.keys()];
  }

  /** Ground rings (HUD-only markers, hidden while a picture is taken). */
  rings(): pc.Entity[] {
    return [...this.avatars.values()].map((a) => a.ring).filter((r): r is pc.Entity => r !== null);
  }

  /** Root entity of an avatar (for outlines / camera targets). */
  entity(id: string): pc.Entity | undefined {
    return this.avatars.get(id)?.root;
  }

  private acquire(look: AvatarLook): MeshSet {
    const key = avatarMeshKey(look);
    let m = this.meshes.get(key);
    if (!m) {
      const data = buildAvatarMeshes(look, this.palette());
      const toMeshes = (d: MeshData) => d.parts.map((p) => this.res.track(createMesh(this.app.graphicsDevice, { positions: p.positions, ...(p.normals ? { normals: p.normals } : {}), ...(p.colors ? { colors: p.colors } : {}) })));
      m = { body: toMeshes(data.body), hand: toMeshes(data.hand), foot: toMeshes(data.foot), refs: 0 };
      this.meshes.set(key, m);
    }
    m.refs++;
    return m;
  }

  private release(key: string): void {
    const m = this.meshes.get(key);
    if (!m) return;
    m.refs--;
    if (m.refs <= 0) {
      for (const mesh of [...m.body, ...m.hand, ...m.foot]) this.res.release(mesh);
      this.meshes.delete(key);
    }
  }

  private create(s: AvatarState): Av {
    const key = avatarMeshKey(s.look);
    const set = this.acquire(s.look);
    const mat = avatarMaterial(this.res, playerColour(this.palette(), s.look.colourSlot).colour);
    const mk = (name: string, meshes: pc.Mesh[]) => {
      const e = new pc.Entity(name);
      e.addComponent("render", { meshInstances: meshes.map((m) => new pc.MeshInstance(m, mat)), castShadows: true, receiveShadows: true });
      return e;
    };
    const root = new pc.Entity(`avatar:${s.name}`);
    root.tags.add("avatar");
    const pivot = new pc.Entity("pivot");
    root.addChild(pivot);
    const body = mk("body", set.body);
    pivot.addChild(body);
    const hands: [pc.Entity, pc.Entity] = [mk("hand-l", set.hand), mk("hand-r", set.hand)];
    hands.forEach((h) => pivot.addChild(h));
    const feet: [pc.Entity, pc.Entity] = [mk("foot-l", set.foot), mk("foot-r", set.foot)];
    feet.forEach((f) => root.addChild(f));
    const shadow = new pc.Entity("blob-shadow");
    shadow.addComponent("render", {
      meshInstances: [new pc.MeshInstance(this.shadowMesh, this.res.material({ unlit: true, vertexColour: true, vertexAlpha: true, colour: "#FFFFFF", depthWrite: false, variant: "blob" }))],
      castShadows: false,
      receiveShadows: false,
    });
    this.root.addChild(shadow);
    let ring: pc.Entity | null = null;
    if (s.local) {
      ring = new pc.Entity("ground-ring");
      ring.addComponent("render", {
        meshInstances: [new pc.MeshInstance(this.ringMesh, this.res.material({ unlit: true, colour: playerColour(this.palette(), s.look.colourSlot).colour, opacity: 0.6, depthWrite: false, cull: "none", variant: "ring" }))],
        castShadows: false,
        receiveShadows: false,
      });
      this.root.addChild(ring);
    }
    this.root.addChild(root);
    const label = document.createElement("div");
    label.className = "bp-label";
    const dot = document.createElement("span");
    dot.className = "bp-label__shape";
    const pcol = playerColour(this.palette(), s.look.colourSlot);
    dot.textContent = SHAPE_GLYPH[pcol.shape] ?? "●";
    dot.style.color = pcol.colour;
    const name = document.createElement("span");
    name.className = "bp-label__name";
    label.append(dot, name);
    if (s.local) {
      // Spec 3.7: the local player's label carries a trailing "you" in the secondary text colour.
      const you = document.createElement("span");
      you.className = "bp-label__you";
      you.textContent = "(you)";
      label.append(you);
    }
    label.dataset.avatarId = s.id;
    this.labelsEl.appendChild(label);
    // Off-screen indicator: 28px swatch with an arrow, slid along the nearest edge.
    const edge = document.createElement("div");
    edge.className = "bp-edge";
    edge.dataset.avatarId = s.id;
    edge.dataset.testid = "edge-indicator";
    edge.style.setProperty("--edge-colour", pcol.colour);
    const glyph = document.createElement("span");
    glyph.className = "bp-edge__shape";
    glyph.textContent = SHAPE_GLYPH[pcol.shape] ?? "●";
    const arrow = document.createElement("span");
    arrow.className = "bp-edge__arrow";
    edge.append(glyph, arrow);
    edge.hidden = true;
    this.labelsEl.appendChild(edge);
    return { key, state: s, root, pivot, body, hands, feet, shadow, ring, label, labelName: name, edge, phase: 0, wasGrounded: true, landT: 1, occludedFor: 0, lean: 0 };
  }

  private destroyAv(a: Av): void {
    a.root.destroy();
    a.shadow.destroy();
    a.ring?.destroy();
    a.label.remove();
    a.edge.remove();
    this.release(a.key);
  }

  /** Reconcile the avatar set with this frame's states. */
  sync(states: readonly AvatarState[]): void {
    const seen = new Set<string>();
    for (const s of states) {
      seen.add(s.id);
      let a = this.avatars.get(s.id);
      if (a && a.key !== avatarMeshKey(s.look)) {
        this.destroyAv(a);
        this.avatars.delete(s.id);
        a = undefined;
      }
      if (!a) {
        a = this.create(s);
        this.avatars.set(s.id, a);
      }
      a.state = s;
    }
    for (const [id, a] of this.avatars) {
      if (!seen.has(id)) {
        this.destroyAv(a);
        this.avatars.delete(id);
      }
    }
  }

  update(dt: number, timeSec: number, motionScale: number, camera: pc.CameraComponent, hf: Heightfield | null, canvasSize: { w: number; h: number }): LabelInfo[] {
    const camPos = camera.entity.getPosition();
    const infos: LabelInfo[] = [];
    const screen = new pc.Vec3();
    for (const a of this.avatars.values()) {
      const s = a.state;
      a.root.setPosition(s.position[0], s.position[1], s.position[2]);
      a.root.setEulerAngles(0, s.yawDeg, 0);
      const moving = s.speed > 0.3 && s.grounded;
      const stepHz = Math.min(3.2, 1 + s.speed * 0.38);
      if (moving) a.phase += dt * stepHz * Math.PI * 2;
      else a.phase *= Math.pow(0.02, dt);
      const swing = moving ? Math.sin(a.phase) : 0;
      // Landing squash.
      if (s.grounded && !a.wasGrounded) a.landT = 0;
      a.wasGrounded = s.grounded;
      a.landT = Math.min(1, a.landT + dt / 0.15);
      let sy = 1, sxz = 1;
      if (motionScale > 0) {
        if (!s.grounded) {
          sy = 1.08;
          sxz = 0.95;
        } else if (a.landT < 1) {
          const k = Math.sin(a.landT * Math.PI);
          sy = 1 - 0.1 * k;
          sxz = 1 + 0.06 * k;
        }
      }
      const bob = motionScale > 0 ? (moving ? Math.abs(Math.sin(a.phase)) * 0.05 : Math.sin(timeSec * (Math.PI * 2) / 2.4 + s.position[0]) * 0.015) : 0;
      const roll = motionScale > 0 ? swing * 5 : 0;
      const targetLean = motionScale > 0 && s.sprinting && moving ? 9 : moving ? 3 : 0;
      a.lean += (targetLean - a.lean) * Math.min(1, dt * 8);
      a.pivot.setLocalPosition(0, bob, 0);
      a.pivot.setLocalEulerAngles(a.lean, 0, roll);
      a.pivot.setLocalScale(sxz, sy, sxz);
      // Hands swing opposite to feet.
      const hs = motionScale > 0 ? swing * 0.14 : 0;
      a.hands[0].setLocalPosition(-AVATAR.handOffsetX, AVATAR.handY + (s.grounded ? 0 : 0.18), -hs);
      a.hands[1].setLocalPosition(AVATAR.handOffsetX, AVATAR.handY + (s.grounded ? 0 : 0.18), hs);
      const fs = swing * 0.16;
      const lift = (k: number) => (moving ? Math.max(0, Math.sin(a.phase + k)) * 0.06 : 0);
      a.feet[0].setLocalPosition(-AVATAR.footOffsetX, lift(0), fs);
      a.feet[1].setLocalPosition(AVATAR.footOffsetX, lift(Math.PI), -fs);
      // Blob shadow on the ground, shrinking with height.
      const ground = hf && isInsideTerrain(hf, s.position[0], s.position[2]) ? heightAt(hf, s.position[0], s.position[2]) : s.position[1];
      const above = Math.max(0, s.position[1] - ground);
      const ss = Math.max(0.35, 1 - above * 0.12);
      a.shadow.setPosition(s.position[0], Math.max(ground, s.position[1] - 0.02 - above) + 0.04, s.position[2]);
      a.shadow.setLocalScale(ss, 1, ss);
      if (a.ring) {
        a.ring.setPosition(s.position[0], ground + 0.05, s.position[2]);
        a.ring.enabled = !s.disconnected;
      }

      // Label.
      const head: [number, number, number] = [s.position[0], s.position[1] + AVATAR.height + 0.25, s.position[2]];
      const dist = Math.hypot(head[0] - camPos.x, head[1] - camPos.y, head[2] - camPos.z);
      camera.worldToScreen(new pc.Vec3(head[0], head[1], head[2]), screen);
      const inFront = screen.z > 0 && screen.x > -50 && screen.y > -50 && screen.x < canvasSize.w + 50 && screen.y < canvasSize.h + 50;
      // Occlusion by terrain (labels never draw through hills; spec 10.6).
      let occluded = false;
      if (hf && inFront && !s.local) {
        const dir: [number, number, number] = [head[0] - camPos.x, head[1] - camPos.y, head[2] - camPos.z];
        const hit = raycastTerrain(hf, [camPos.x, camPos.y, camPos.z], dir, dist - 0.5);
        occluded = hit !== null && hit.distance < dist - 0.5;
      }
      a.occludedFor = occluded ? a.occludedFor + dt : 0;
      const hidden = !inFront || a.occludedFor > 0.5 || (s.local && dist < 2.2);
      const onScreen = screen.z > 0 && screen.x >= 0 && screen.y >= 0 && screen.x <= canvasSize.w && screen.y <= canvasSize.h;
      const edgeOn = !s.local && !s.disconnected && Boolean(s.pointing) && !onScreen;
      a.edge.hidden = !edgeOn;
      if (edgeOn) {
        const e = edgePlacement(screen.x, screen.y, screen.z <= 0, canvasSize.w, canvasSize.h, hudEdgeInsets(canvasSize.w, canvasSize.h));
        a.edge.style.transform = `translate3d(${Math.round(e.x)}px, ${Math.round(e.y)}px, 0) translate(-50%, -50%)`;
        a.edge.style.setProperty("--edge-angle", `${e.angleDeg.toFixed(1)}deg`);
        a.edge.setAttribute("title", `${s.name} is pointing`);
      }
      const mode: LabelInfo["mode"] = edgeOn ? "edge" : hidden ? "hidden" : dist > 40 ? "dot" : "full";
      const scale = dist <= 12 ? 1 : dist >= 40 ? 0.75 : 1 - ((dist - 12) / 28) * 0.25;
      const text = s.disconnected ? `${s.name} (reconnecting)` : s.typing ? `${s.name} …` : s.name;
      if (a.labelName.textContent !== text) a.labelName.textContent = text;
      a.label.dataset.mode = mode === "edge" ? "hidden" : mode;
      if (mode !== "hidden" && mode !== "edge") {
        a.label.style.transform = `translate3d(${Math.round(screen.x)}px, ${Math.round(screen.y)}px, 0) translate(-50%, -100%) scale(${(scale * (this.biggerLabels ? 1.25 : 1)).toFixed(3)})`;
        a.label.style.opacity = s.disconnected ? "0.55" : "1";
        a.label.style.zIndex = String(10000 - Math.round(dist * 10));
      }
      infos.push({ id: s.id, visible: mode === "full" || mode === "dot", x: screen.x, y: screen.y, scale, mode });
    }
    return infos;
  }

  dispose(): void {
    for (const a of this.avatars.values()) this.destroyAv(a);
    this.avatars.clear();
    this.labelsEl.remove();
    this.root.destroy();
  }
}
