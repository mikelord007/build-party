// Scene 4: the X-ray under Build Party (spec 4.1 - 4.4).
// A: gameplay becomes the surface. B: two agents, two sandboxes. C: one disk, one way in.
// D: compute is temporary, the world stays; push into the tray and back into the game.

import React from "react";
import { AbsoluteFill, interpolate, Sequence, useCurrentFrame } from "remotion";
import type { InfraProps } from "../components/infraContract";
import { Footage } from "../components/Footage";
import { Sfx } from "../components/AudioMix";
import { SPLIT_LEFT, SPLIT_RIGHT, type Box } from "../config/layout";
import { LAYOUT, SNAP } from "../motion";
import { C, FONT, PANE_SHADOW } from "../theme";
import { camAt, CAM, camTransform, project, type CamKey } from "./camera";
import { useCues, StandaloneVo } from "./cues";
import {
  bandTones,
  clamp01,
  clampF,
  cueStart,
  EASE_IN,
  EASE_INOUT,
  EASE_OUT,
  IC,
  lerp,
  lerpPt,
  NEUTRAL,
  Path,
  playerTheme,
  sentenceStart,
  spr,
  tw,
  wordFrame,
  type Pt,
} from "./geom";
import { InfraKicker, ListLabel, TechLabel } from "./labels";
import { MiniCastle, MiniForest } from "./minis";
import {
  AgentNode,
  ArchilDisk,
  AssetChip,
  diskLayout,
  DiskShadow,
  Floor,
  FootprintOutline,
  GateBase,
  GatePassClip,
  GateShutters,
  GroundLine,
  ReadMount,
  Sandbox,
  sandboxBob,
  SandboxShadow,
  ServerShelf,
  SHELF,
  shutterOpen,
  Socket,
  SocketClip,
  ToolPath,
  type DiskProps,
} from "./objects";

const MANU = playerTheme("manu");
const SAM = playerTheme("sam");

// ---------------------------------------------------------------- fixed world geometry
const SB_M: Pt = [470, 640];
const SB_S: Pt = [1450, 640];
const SB_FRESH: Pt = [1450, 900];
const PED_M: Pt = [580, 340];
const PED_S: Pt = [1340, 340];
const RING_REST: Pt = [960, 252];
const WAIT_S: Pt = [1150, 236];
const PANE_W = { m: [580, 118] as Pt, s: [1340, 118] as Pt, w: 320, h: 180 };
const CHIP_W = { m: [236, 166] as Pt, s: [1684, 166] as Pt };

const REQ_M = new Path(CHIP_W.m).C([236, 250], [560, 170], [580, 236]);
const REQ_S = new Path(CHIP_W.s).C([1684, 250], [1360, 170], [1340, 236]);
const TOOL_M = new Path([580, 318]).C([580, 420], [470, 400], [470, 488]);
const TOOL_S = new Path([1340, 318]).C([1340, 420], [1450, 400], [1450, 488]);
const READ_M = new Path([679, 1018]).C([560, 1028], [470, 900], [470, 733]);
const READ_S = new Path([1241, 1018]).C([1360, 1028], [1450, 900], [1450, 733]);
const READ_D = new Path([1241, 1018]).C([1330, 1030], [1450, 1060], [1450, 993]);

/** x where a path crosses the ground line (for the dip). */
const crossX = (p: Path, y = 222) => {
  for (let i = 0; i <= 200; i++) {
    const q = p.atT(i / 200);
    if (q[1] >= y) return q[0];
  }
  return p.atT(0.5)[0];
};

// ---------------------------------------------------------------- beat sheet from the voiceover
export const scene4Times = (cues: Parameters<typeof wordFrame>[0], dur: number) => {
  const A = {
    chipM: 4,
    chipS: 8,
    paneM: 20,
    paneS: 23,
    cam: 14,
    attach: 68,
    ground: 26,
    bloom: 40,
    shelf: 64,
    kicker: clampF(wordFrame(cues, "vo-04a", "underneath", 72), 56, 110),
    pedM: 76,
    pedS: 82,
    gate: 86,
    socket: 100,
  };
  const B0 = Math.max(130, cueStart(cues, "vo-04b", 156) - 6);
  const C0 = Math.max(B0 + 250, cueStart(cues, "vo-04c", 426) - 6);
  const D0 = Math.max(C0 + 240, cueStart(cues, "vo-04d", 690));
  const pulse = clampF(wordFrame(cues, "vo-04b", "parallel", B0 + 215), B0 + 180, C0 - 30);
  const land = pulse + 12;
  const castleStart = land - 16 * 7 - 6;
  const agentL = clampF(wordFrame(cues, "vo-04b", "agent", B0 + 30), B0 + 30, B0 + 90);
  const isolated = clampF(wordFrame(cues, "vo-04b", "isolated", B0 + 112), Math.max(B0 + 112, agentL + 50), C0 - 70);
  const B = {
    shrink: B0,
    reqM: B0 + 4,
    reqS: B0 + 10,
    wakeM: B0 + 26,
    wakeS: B0 + 32,
    agentL,
    cam: B0 + 96,
    toolM: B0 + 80,
    toolS: B0 + 86,
    assM: B0 + 84,
    assS: B0 + 90,
    tabs: clampF(wordFrame(cues, "vo-04b", "sandbox", B0 + 100), B0 + 100, isolated + 30),
    isolated,
    pulse,
    land,
    castleStart,
    trees: [0, 1, 2, 3, 4, 5].map((i) => castleStart + i * 16).concat([land - 22]),
    packets: B0 + 96,
  };
  const read = clampF(wordFrame(cues, "vo-04c", "read", C0 + 112), C0 + 112, C0 + 150);
  const cForm = read + 40;
  const cDepart = cForm + 12;
  const cArrive = cDepart + 28;
  const cTick = clampF(wordFrame(cues, "vo-04c", "validates", cArrive + 10), cArrive + 10, cArrive + 30);
  const cDrop = cTick + 6;
  const cLand = cDrop + 18;
  const fForm = read + 48;
  const fDepart = fForm + 12;
  const fWait = fDepart + 30;
  const fSlide = cDrop + 8;
  const fOnRing = fSlide + 10;
  const fTick = clampF(wordFrame(cues, "vo-04c", "saving", fOnRing + 10) - 20, fOnRing + 10, D0 - 30);
  const fDrop = fTick + 6;
  const fLand = fDrop + 16;
  const C = {
    cam: C0,
    rise: C0 + 4,
    landed: C0 + 34,
    diskLabel: clampF(wordFrame(cues, "vo-04c", "disk", C0 + 50), C0 + 40, C0 + 80),
    explode: C0 + 38,
    assets: C0 + 48,
    assetsLabel: C0 + 52,
    close: read - 16,
    read,
    cForm,
    cDepart,
    cArrive,
    cTick,
    cDrop,
    cLand,
    fForm,
    fDepart,
    fWait,
    fSlide,
    fOnRing,
    fTick,
    fDrop,
    fLand,
  };
  // The sandboxes go as "disappear" is spoken; the camera is at rest before "The world doesn't",
  // the pulse lands on "world" and the frame then holds still until the next sentence.
  const dis = D0 + 10;
  const camD = dis + 14;
  const camDEnd = camD + 30;
  const world = clampF(wordFrame(cues, "vo-04d", "world", D0 + 56), camDEnd + 2, camDEnd + 30);
  const push = dur - 38;
  const next = clampF(sentenceStart(cues, "vo-04d", 2, D0 + 112), world + 40, push - 70);
  const agent = clampF(wordFrame(cues, "vo-04d", "agent", next + 20), next + 14, push - 40);
  const session = clampF(wordFrame(cues, "vo-04d", "session", agent + 20), agent + 10, push - 26);
  const player = clampF(wordFrame(cues, "vo-04d", "player", session + 20), session + 10, push - 12);
  const D = { start: D0, dis, camD, camDEnd, world, next, agent, session, player, push, irisOpen: dur - 26, full: dur - 6 };
  return { A, B, C, D, dur };
};

// ---------------------------------------------------------------- HTML bits
const PaperChip: React.FC<{ text: string; at: Pt; scale: number; frame: number; inAt: number }> = ({ text, at, scale, frame, inAt }) => {
  if (frame < inAt) return null;
  const s = spr(frame, inAt, SNAP);
  return (
    <div
      style={{
        position: "absolute",
        left: at[0],
        top: at[1],
        translate: "-50% -50%",
        scale: String(interpolate(s, [0, 1], [0.6, 1]) * scale),
        rotate: `${interpolate(s, [0, 1], [-4, 0]) - 1.5}deg`,
        opacity: clamp01((frame - inAt + 1) / 4),
        background: C.cream,
        border: `3px solid ${C.ink}`,
        borderRadius: 12,
        boxShadow: `0 6px 0 ${C.dusk950}`,
        padding: "10px 20px",
        fontFamily: FONT.text,
        fontWeight: 600,
        fontSize: 26,
        color: C.ink,
        whiteSpace: "nowrap",
      }}
    >
      “{text}”
    </div>
  );
};

const PullPane: React.FC<{ shot: "s4_pull_manu" | "s4_pull_sam"; box: Box; tilt: number; accent: string; chrome: number }> = ({ shot, box, tilt, accent, chrome }) => (
  <div
    style={{
      position: "absolute",
      left: box.x,
      top: box.y,
      width: box.w,
      height: box.h,
      transformOrigin: "50% 100%",
      transform: `perspective(1400px) rotateX(${tilt}deg)`,
    }}
  >
    <div style={{ position: "absolute", inset: 0, borderRadius: 16 + 8 * (1 - chrome), overflow: "hidden", boxShadow: PANE_SHADOW }}>
      <Footage shot={shot} width={Math.max(2, Math.round(box.w))} height={Math.max(2, Math.round(box.h))} radius={16} speedBadge={false} />
    </div>
    <div style={{ position: "absolute", inset: 0, borderRadius: 16 + 8 * (1 - chrome), border: `${3 + (1 - chrome)}px solid ${accent}` }} />
  </div>
);

// ---------------------------------------------------------------- the sequence
export const InfraSequence: React.FC<InfraProps> = ({ durationInFrames, vo }) => {
  const frame = useCurrentFrame();
  const { cues, standalone } = useCues(vo, "s4", "infra");
  const T = scene4Times(cues, durationInFrames);
  const { A, B, C: Cc, D } = T;
  const f = frame;

  // disk state (needed for the camera's iris target)
  const diskBase: Omit<DiskProps, "frame"> = {
    shared: [
      { tones: bandTones(MANU), at: Cc.cLand },
      { tones: bandTones(SAM), at: Cc.fLand },
    ],
    tops: [{ key: "main", dx: 0, bands: [], island: { castle: { at: Cc.cLand }, forest: { at: Cc.fLand } } }],
    ports: true,
    assetsAt: Cc.assets,
    squashAt: [Cc.landed, Cc.cLand, Cc.fLand],
    pulseAt: [D.world],
  };
  const finalLayout = diskLayout({ ...diskBase, frame: D.push });
  const waterY = finalLayout.tops[0].waterY;

  const camKeys: CamKey[] = [
    { at: A.cam, dur: 54, ...CAM.A },
    // push in on the agents while "every player gets a personal AI agent" plays
    { at: B.wakeM, dur: 30, c: [960, 300], z: 1.3 },
    // follow the tool paths down onto the sandboxes as they assemble
    { at: B.toolM - 4, dur: 40, ...CAM.B },
    { at: B.land, dur: 30, c: [960, 545], z: 1 },
    { at: Cc.cam, dur: 30, ...CAM.C },
    { at: D.camD, dur: 30, ...CAM.D },
    { at: D.push, dur: 32, c: [960, waterY], z: 6.5, ease: EASE_IN },
  ];
  const cam = camAt(f, CAM.ABOVE, camKeys, 0.12, [[D.camDEnd, D.push]]);
  const ts = 1 / cam.z; // in-SVG text keeps a constant screen size
  const P = (p: Pt) => project(cam, p);

  // explode (Part C): parts lift top-first
  const gap = (i: number, n: number) => {
    const delay = (n - 1 - i) * 2;
    const open = spr(f, Cc.explode + delay, LAYOUT, 16);
    const close = spr(f, Cc.close + delay, LAYOUT, 14);
    return 32 * Math.max(0, open - close);
  };
  const rise = f < Cc.rise ? 380 : 380 * (1 - spr(f, Cc.rise, LAYOUT, 30));
  // from the iris on, the castle and trees would stick out above the window: drop them
  const diskTops = f >= D.irisOpen ? [{ ...diskBase.tops[0], island: {} }] : diskBase.tops;
  const diskProps: DiskProps = { ...diskBase, tops: diskTops, frame: f, gap, rise, textScale: ts };
  const layout = diskLayout(diskProps);
  const trayW = layout.tops[0];

  // sandboxes
  const bobM = sandboxBob(f, 0);
  const bobS = sandboxBob(f, 37);
  const oM: Pt = [SB_M[0], SB_M[1] + bobM];
  const oS: Pt = [SB_S[0], SB_S[1] + bobS];
  const pipM = [3, 6, 9, 12, 15, 17].filter((n) => f >= B.castleStart + (n - 1) * 7).length;
  const pipS = [1, 2, 4, 5, 6, 7].filter((n) => f >= B.trees[n - 1] + 22).length;

  // chips (Part C)
  const castleLandLayout = diskLayout({ ...diskBase, frame: Cc.cLand });
  const forestLandLayout = diskLayout({ ...diskBase, frame: Cc.fLand });
  const cSlot: Pt = [960 - 92, castleLandLayout.tops[0].waterY - 50 - 8];
  const fSlot: Pt = [960 + 124, forestLandLayout.tops[0].waterY - 42 - 8];
  const OUT_M = new Path([SB_M[0], SB_M[1] + sandboxBob(Cc.cDepart, 0) - 20]).C([700, 600], [770, 252], RING_REST);
  const OUT_S = new Path([SB_S[0], SB_S[1] + sandboxBob(Cc.fDepart, 37) - 20]).C([1230, 600], [1170, 236], WAIT_S);
  const DROP_C = new Path(RING_REST).L([960, cSlot[1] - 150]).C([960, cSlot[1] - 70], cSlot, cSlot);
  const DROP_F = new Path(RING_REST).L([960, fSlot[1] - 150]).C([960, fSlot[1] - 70], fSlot, fSlot);
  const castlePos = (): Pt | null => {
    if (f < Cc.cDepart || f >= Cc.cLand) return null;
    if (f < Cc.cArrive) return OUT_M.atT(tw(f, Cc.cDepart, Cc.cArrive, EASE_INOUT));
    if (f < Cc.cDrop) return RING_REST;
    return DROP_C.atT(tw(f, Cc.cDrop, Cc.cLand, EASE_IN));
  };
  const forestPos = (): Pt | null => {
    if (f < Cc.fDepart || f >= Cc.fLand) return null;
    if (f < Cc.fWait) return OUT_S.atT(tw(f, Cc.fDepart, Cc.fWait, EASE_INOUT));
    if (f < Cc.fSlide) return [WAIT_S[0], WAIT_S[1] + 3 * Math.sin((f - Cc.fWait) / 6)];
    if (f < Cc.fOnRing) return lerpPt(WAIT_S, RING_REST, tw(f, Cc.fSlide, Cc.fOnRing, EASE_INOUT));
    if (f < Cc.fDrop) return RING_REST;
    return DROP_F.atT(tw(f, Cc.fDrop, Cc.fLand, EASE_IN));
  };
  const shutter = shutterOpen(f, [
    [Cc.cTick + 2, Cc.cTick + 14],
    [Cc.fTick + 2, Cc.fTick + 14],
  ]);

  // sandbox miniatures (with output forming)
  const castleInBox = () => {
    if (f < Cc.cForm) return <MiniCastle o={oM} k={1} frame={f} start={B.castleStart} />;
    if (f < Cc.cDepart) {
      const t = spr(f, Cc.cForm, LAYOUT, 12);
      return (
        <AssetChip
          kind="castle"
          o={[oM[0], oM[1] - 20 * t]}
          owner={MANU}
          frame={f}
          tileScale={spr(f, Cc.cForm + 2, SNAP)}
          miniK={lerp(1, 0.5, t)}
        />
      );
    }
    return <FootprintOutline o={oM} half={1.6} />;
  };
  const forestInBox = () => {
    if (f < Cc.fForm) return <MiniForest o={oS} k={1} frame={f} start={0} times={B.trees} />;
    if (f < Cc.fDepart) {
      const t = spr(f, Cc.fForm, LAYOUT, 12);
      return <AssetChip kind="forest" o={[oS[0], oS[1] - 20 * t]} owner={SAM} frame={f} tileScale={spr(f, Cc.fForm + 2, SNAP)} miniK={lerp(1, 0.5, t)} />;
    }
    return <FootprintOutline o={oS} half={1.7} />;
  };

  // packets
  const toolStreams = (color: string) => [
    { from: B.packets, to: B.land, gap: 64, speed: 5, dir: 1 as const, size: 10, fill: color },
    { from: B.packets + 12, to: B.land, gap: 96, speed: 4, dir: -1 as const, size: 8, fill: IC.cream },
  ];

  // panes (Part A): screen-space until attached, then parented to the camera
  const paneBox = (which: "m" | "s"): Box => {
    const split = which === "m" ? SPLIT_LEFT : SPLIT_RIGHT;
    const c = which === "m" ? PANE_W.m : PANE_W.s;
    const at = which === "m" ? A.paneM : A.paneS;
    const t = spr(f, at, LAYOUT, 24);
    if (f < A.attach) {
      const to: Box = { x: c[0] - PANE_W.w / 2, y: c[1] - PANE_W.h / 2, w: PANE_W.w, h: PANE_W.h };
      return { x: lerp(split.x, to.x, t), y: lerp(split.y, to.y, t), w: lerp(split.w, to.w, t), h: lerp(split.h, to.h, t) };
    }
    const sc = P(c);
    return { x: sc[0] - (PANE_W.w * cam.z) / 2, y: sc[1] - (PANE_W.h * cam.z) / 2, w: PANE_W.w * cam.z, h: PANE_W.h * cam.z };
  };
  const paneT = (which: "m" | "s") => spr(f, which === "m" ? A.paneM : A.paneS, LAYOUT, 24);
  // the request slip itself travels to the agent (shrinks to 0.4 on the way, then into the gem)
  const chipPos = (which: "m" | "s"): Pt => {
    const start: Pt = which === "m" ? [492, 806] : [1428, 806];
    const w = which === "m" ? CHIP_W.m : CHIP_W.s;
    const req = which === "m" ? B.reqM : B.reqS;
    const t = spr(f, which === "m" ? A.paneM : A.paneS, LAYOUT, 26);
    if (f < A.attach) return lerpPt(start, [w[0], w[1]], t);
    if (f >= req) return P((which === "m" ? REQ_M : REQ_S).atT(tw(f, req, req + 22, EASE_INOUT)));
    return P(w);
  };
  const panesVisible = f < Cc.cam + 40;
  const chipsVisible = f < B.reqS + 26;
  const chipScale = (which: "m" | "s") => {
    const t = spr(f, which === "m" ? A.paneM : A.paneS, LAYOUT, 26);
    const req = which === "m" ? B.reqM : B.reqS;
    if (f < req) return lerp(1, 0.85, t);
    return lerp(0.85, 0.4, tw(f, req, req + 22, EASE_INOUT)) * (1 - tw(f, req + 22, req + 26, EASE_IN));
  };

  // iris (Part D)
  const irisO = P([960, waterY]);
  const irisRx = f < D.irisOpen ? 0 : Math.max(spr(f, D.irisOpen, LAYOUT, 6) * 268 * cam.z, interpolate(f, [D.irisOpen + 6, D.full], [0, 1500], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: EASE_IN }));
  const irisC = lerpPt(irisO, [960, 540], tw(f, D.irisOpen, D.full + 6, EASE_OUT));
  const footScale = interpolate(f, [D.irisOpen, D.full + 6], [1.14, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: EASE_OUT });
  const handoff: Pt = [760, 430];

  const shelfBottom = SHELF.yBot + SHELF.front;
  const cp = castlePos();
  const fp = forestPos();
  const chipNode = (kind: "castle" | "forest", pos: Pt | null, owner = MANU, tick: number, drop: number, land: number, depart: number, arrive: number) => {
    if (!pos) return null;
    const traceStart = tick - 10;
    // 0.7 while it queues and is checked at the gate, back to 0.5 as it enters the shaft
    const g = f < arrive ? lerp(1, 1.4, tw(f, depart, arrive, EASE_INOUT)) : f < drop ? 1.4 : lerp(1.4, 1, tw(f, drop, drop + 6, EASE_INOUT));
    const k = (f > land - 6 ? lerp(0.5, 0.4375, tw(f, land - 6, land)) : 0.5) * g;
    return (
      <g clipPath={f >= drop ? "url(#gatepass)" : undefined}>
        <AssetChip
          kind={kind}
          o={pos}
          owner={owner}
          frame={f}
          ticked={tick}
          trace={f >= traceStart ? tw(f, traceStart, traceStart + 10) : 0}
          tileScale={g * (f > land - 5 ? 1 - tw(f, land - 5, land - 1) : 1)}
          miniK={k}
          tickSize={1.8}
        />
      </g>
    );
  };

  const labelsOn = f < D.irisOpen + 10;

  return (
    <AbsoluteFill style={{ background: IC.void }}>
      <StandaloneVo cues={cues} enabled={standalone} />
      <svg width={1920} height={1080} style={{ position: "absolute", inset: 0 }}>
        <defs>
          <SocketClip id="socketclip" />
          <GatePassClip id="gatepass" shelfBottom={shelfBottom} />
        </defs>
        <g transform={camTransform(cam)}>
          {/* 1 floor, grid, socket */}
          <Floor frame={f} bloomAt={A.bloom} />
          <Socket frame={f} drawAt={A.socket} solidAt={Cc.rise} goneAt={Cc.landed + 6} />
          {/* 2 shadows */}
          {f >= Cc.landed ? <DiskShadow /> : null}
          <SandboxShadow o={SB_M} frame={f} visibleFrom={B.assM} goneAt={D.dis + 16} bobPhase={0} />
          <SandboxShadow o={SB_S} frame={f} visibleFrom={B.assS} goneAt={D.dis + 24} bobPhase={37} />
          {f >= D.next ? <SandboxShadow o={SB_FRESH} frame={f} visibleFrom={D.next} goneAt={D.push + 6} bobPhase={20} /> : null}
          {/* 3 read conduits */}
          <ReadMount path={READ_M} frame={f} drawAt={Cc.read - 16} lockAt={Cc.read} retractAt={D.dis + 18} packets={{ from: Cc.read, to: D.start }} leadAt={[Cc.read - 4]} lockSide={-1} />
          <ReadMount path={READ_S} frame={f} drawAt={Cc.read - 16} lockAt={Cc.read} retractAt={D.dis + 18} packets={{ from: Cc.read, to: D.start }} leadAt={[Cc.read - 4]} lockSide={1} />
          <ReadMount
            path={READ_D}
            frame={f}
            drawAt={D.next + 10}
            lockAt={D.next + 24}
            retractAt={D.push + 6}
            packets={{ from: D.next + 24, to: D.push + 4 }}
            leadAt={[D.agent, D.session, D.player]}
            lockSide={1}
          />
          {/* 4 the Archil disk */}
          {f >= Cc.rise ? (
            <g clipPath={f < Cc.landed + 2 ? "url(#socketclip)" : undefined}>
              <ArchilDisk {...diskProps} layout={layout} />
            </g>
          ) : null}
          {[D.world, D.world + 5].map((at) => {
            if (f < at || f >= at + 12) return null;
            const t = tw(f, at, at + 10, EASE_OUT);
            return <ellipse key={at} cx={960} cy={trayW.trayY} rx={290 + 70 * t} ry={145 + 35 * t} fill="none" stroke={IC.cream} strokeWidth={8} opacity={1 - tw(f, at + 4, at + 12)} />;
          })}
          {/* 5 sandboxes */}
          <Sandbox
            o={SB_M}
            owner={MANU}
            frame={f}
            outlineAt={B.toolM - 14}
            assembleAt={B.assM}
            tabAt={B.tabs}
            powerDownAt={D.dis}
            exitAt={D.dis + 16}
            pips={pipM}
            ghost="hill"
            ghostLevel={f >= Cc.read + 22 ? lerp(0.25, 0.7, tw(f, Cc.read + 22, Cc.read + 34)) : 0.25}
            lapAt={[B.isolated, B.isolated + 24]}
            pulseAt={B.pulse}
            bobPhase={0}
            tabSide="left"
            textScale={ts}
          >
            {f >= B.assM && f < D.dis + 8 ? castleInBox() : null}
          </Sandbox>
          <Sandbox
            o={SB_S}
            owner={SAM}
            frame={f}
            outlineAt={B.toolS - 14}
            assembleAt={B.assS}
            tabAt={B.tabs + 6}
            powerDownAt={D.dis + 8}
            exitAt={D.dis + 24}
            pips={pipS}
            ghost="village"
            ghostLevel={f >= Cc.read + 22 ? lerp(0.25, 0.7, tw(f, Cc.read + 22, Cc.read + 34)) : 0.25}
            lapAt={[B.isolated, B.isolated + 24]}
            pulseAt={B.pulse}
            bobPhase={37}
            tabSide="right"
            textScale={ts}
          >
            {f >= B.assS && f < D.dis + 16 ? forestInBox() : null}
          </Sandbox>
          {f >= D.next ? (
            <Sandbox
              o={SB_FRESH}
              owner={NEUTRAL}
              frame={f}
              outlineAt={D.next}
              enterAt={D.next}
              assembleAt={D.next - 30}
              tabAt={D.next + 6}
              exitAt={D.push + 6}
              ghost="island"
              ghostLevel={0.7}
              ghostDraw={tw(f, D.next + 28, D.next + 56, EASE_INOUT)}
              bobPhase={20}
              tabSide="left"
              textScale={ts}
            />
          ) : null}
          {/* 6 shelf, gate */}
          <ServerShelf frame={f} enterAt={A.shelf} labelX={1078} textScale={ts} />
          <GateBase frame={f} appearAt={A.gate} ping={[Cc.cTick, Cc.fTick]} />
          {f >= Cc.cam && f < D.dis + 22 ? (
            <line x1={960} y1={lerp(shelfBottom + 6, trayW.trayY - 160, tw(f, D.dis + 10, D.dis + 22, EASE_IN))} x2={960} y2={trayW.trayY - 160} stroke={IC.cream} strokeOpacity={0.35} strokeWidth={3} strokeDasharray="6 14" strokeLinecap="round" />
          ) : null}
          {/* 7 tool paths, packets, chips */}
          <ToolPath path={TOOL_M} frame={f} drawAt={B.toolM} retractAt={D.start} color={MANU.base} streams={toolStreams(MANU.base)} />
          <ToolPath path={TOOL_S} frame={f} drawAt={B.toolS} retractAt={D.start} color={SAM.base} streams={toolStreams(SAM.base)} />
          {fp && f < Cc.fDrop ? chipNode("forest", fp, SAM, Cc.fTick, Cc.fDrop, Cc.fLand, Cc.fSlide, Cc.fOnRing) : null}
          {chipNode("castle", cp, MANU, Cc.cTick, Cc.cDrop, Cc.cLand, Cc.cDepart, Cc.cArrive)}
          {fp && f >= Cc.fDrop ? chipNode("forest", fp, SAM, Cc.fTick, Cc.fDrop, Cc.fLand, Cc.fSlide, Cc.fOnRing) : null}
          {/* 8 shutters */}
          <GateShutters frame={f} appearAt={A.gate} open={shutter} id="s4" />
          {/* 9 agents */}
          <AgentNode at={PED_M} theme={MANU} frame={f} appearAt={A.pedM} wakeAt={B.wakeM} workFrom={B.wakeM + 4} workTo={B.land + 20} sleepAt={D.dis + 14} />
          <AgentNode at={PED_S} theme={SAM} frame={f} appearAt={A.pedS} wakeAt={B.wakeS} workFrom={B.wakeS + 4} workTo={B.land + 20} sleepAt={D.dis + 14} />
          {/* 10 ground line */}
          <GroundLine
            frame={f}
            drawAt={A.ground}
            retractAt={Cc.cam + 8}
            dips={[
              { x: crossX(REQ_M), at: B.reqM + 10 },
              { x: crossX(REQ_S), at: B.reqS + 10 },
            ]}
          />
        </g>
      </svg>

      {/* 11 game panes + paper chips */}
      {panesVisible ? (
        <>
          <Sequence layout="none" name="s4_pull_manu">
            <PullPane shot="s4_pull_manu" box={paneBox("m")} tilt={14 * paneT("m")} accent={MANU.base} chrome={paneT("m")} />
          </Sequence>
          <Sequence layout="none" name="s4_pull_sam">
            <PullPane shot="s4_pull_sam" box={paneBox("s")} tilt={14 * paneT("s")} accent={SAM.base} chrome={paneT("s")} />
          </Sequence>
        </>
      ) : null}
      {chipsVisible ? (
        <>
          {/* (each slip unmounts once it has gone into its agent) */}
          <PaperChip text="Build a castle here." at={chipPos("m")} scale={chipScale("m") * Math.min(1, f < A.attach ? 1 : cam.z)} frame={f} inAt={A.chipM} />
          <PaperChip text="Plant a forest behind the village." at={chipPos("s")} scale={chipScale("s") * Math.min(1, f < A.attach ? 1 : cam.z)} frame={f} inAt={A.chipS} />
        </>
      ) : null}

      {/* 12 labels */}
      {labelsOn ? (
        <>
          <InfraKicker text="Under the world" frame={f} inAt={A.kicker} outAt={A.kicker + 68} />
          <TechLabel kicker="AI agent 01" title="Manu's agent" anchors={[P([PED_M[0] - 30, 277])]} plate={[236, P([0, 277])[1]]} frame={f} inAt={B.agentL} outAt={B.isolated - 6} />
          <TechLabel kicker="AI agent 02" title="Friend's agent" anchors={[P([PED_S[0] + 30, 277])]} plate={[1684, P([0, 277])[1]]} frame={f} inAt={B.agentL + 6} outAt={B.isolated - 4} />
          <TechLabel
            title="Isolated execution"
            anchors={[]}
            plate={[960, P([960, 600])[1]]}
            frame={f}
            inAt={B.isolated}
            outAt={Math.max(B.isolated + 50, B.land + 10)}
          />
          <TechLabel title="Archil Disk" anchors={[P([960 + 306, layout.base[1] - 14 + rise])]} plate={[1500, 800]} frame={f} inAt={Cc.diskLabel} outAt={Cc.read + 30} />
          <TechLabel title="World assets" anchors={[P([960 - 150, (layout.shared[2]?.yt ?? 990) + 108])]} plate={[440, 760]} frame={f} inAt={Cc.assetsLabel} outAt={Cc.close + 2} />
          <TechLabel title="Read-only mount" anchors={[P(READ_M.atT(0.55)).map((v, i) => v + (i === 0 ? -40 : 4)) as Pt]} plate={[250, 690]} frame={f} inAt={Cc.read + 4} outAt={D.dis + 6} />
          <TechLabel kicker="Build Party server" title="Validates every output" anchors={[P([906, 314])]} plate={[300, 64]} frame={f} inAt={Cc.cTick - 6} outAt={D.dis + 6} />
          <TechLabel
            title="Temporary compute"
            anchors={[]}
            plate={P([960, 560])}
            frame={f}
            inAt={D.dis - 6}
            outAt={D.dis + 30}
          />
          <TechLabel hero kicker="Archil Disk" title="Still here" anchors={[P([960 + 292, trayW.trayY + 8])]} plate={[1530, 470]} frame={f} inAt={D.world + 2} outAt={D.next - 2} />
          <ListLabel
            kicker="Ready for the"
            rows={[
              { text: "Next agent", at: D.agent },
              { text: "Next session", at: D.session },
              { text: "Next player", at: D.player },
            ]}
            plate={[1440, 742]}
            frame={f}
            inAt={D.agent - 4}
            outAt={D.irisOpen}
          />
        </>
      ) : null}

      {/* the iris: the tray's water becomes the game */}
      {f >= D.irisOpen ? (
        <AbsoluteFill style={{ clipPath: `ellipse(${irisRx}px ${irisRx / 2 + Math.max(0, irisRx - 1100) * 0.6}px at ${irisC[0]}px ${irisC[1]}px)` }}>
          <Sequence from={D.irisOpen} layout="none" name="s4_return">
            <AbsoluteFill style={{ transformOrigin: `${handoff[0]}px ${handoff[1]}px`, scale: String(footScale) }}>
              <Footage shot="s4_return" width={1920} height={1080} />
            </AbsoluteFill>
          </Sequence>
        </AbsoluteFill>
      ) : null}

      {/* sound (spec 5) */}
      <Sfx name="pop" at={A.chipM} />
      <Sfx name="pop" at={A.chipS} />
      <Sfx name="whoosh" at={A.paneM} />
      <Sfx name="draw" at={A.ground} db={-6} />
      <Sfx name="tick" at={A.pedM} />
      <Sfx name="tick" at={A.pedS} />
      <Sfx name="tick" at={A.gate} />
      <Sfx name="whoosh" at={B.reqM} db={-4} />
      <Sfx name="pop" at={B.wakeM} />
      <Sfx name="pop" at={B.wakeS} />
      <Sfx name="snap" at={B.assM} />
      <Sfx name="snap" at={B.assS} />
      <Sfx name="draw" at={B.isolated} db={-6} />
      {[2, 5, 8, 11, 14].map((i) => (
        <Sfx key={i} name="tick" at={B.castleStart + i * 7} db={-6} />
      ))}
      <Sfx name="pop" at={B.land} />
      <Sfx name="snap" at={B.land} />
      <Sfx name="whoosh" at={Cc.rise} />
      <Sfx name="thud" at={Cc.landed} />
      <Sfx name="whoosh" at={Cc.explode} db={-4} />
      <Sfx name="tick" at={Cc.read} />
      <Sfx name="tick" at={Cc.read + 3} db={-3} />
      <Sfx name="pop" at={Cc.cForm} />
      <Sfx name="pop" at={Cc.fForm} />
      <Sfx name="whoosh" at={Cc.cDepart} db={-4} />
      <Sfx name="tick" at={Cc.cTick} />
      <Sfx name="whoosh" at={Cc.cDrop} db={-4} />
      <Sfx name="thud" at={Cc.cLand} />
      <Sfx name="pop" at={Cc.cLand} />
      <Sfx name="tick" at={Cc.fTick} />
      <Sfx name="whoosh" at={Cc.fDrop} db={-4} />
      <Sfx name="thud" at={Cc.fLand} />
      <Sfx name="pop" at={Cc.fLand} />
      <Sfx name="whoosh" at={D.dis} db={-5} />
      <Sfx name="whoosh" at={D.dis + 8} db={-5} />
      <Sfx name="thud" at={D.world} db={-4} />
      <Sfx name="pop" at={D.next} />
      <Sfx name="tick" at={D.next + 24} />
      <Sfx name="tick" at={D.agent} db={-4} />
      <Sfx name="tick" at={D.session} db={-4} />
      <Sfx name="tick" at={D.player} db={-4} />
      <Sfx name="whoosh" at={D.push} />
      <Sfx name="pop" at={D.full - 2} />
    </AbsoluteFill>
  );
};

