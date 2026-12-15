// Scene 5 middle (spec 4.5, compressed to the "branch" segment): the named save becomes a frozen
// gold layer of the SAME Archil disk, then a branch grows from it. Ends with the two trays opened
// into the split panes (SPLIT_LEFT = Original World, SPLIT_RIGHT = forked world).

import React from "react";
import { AbsoluteFill, Sequence, useCurrentFrame } from "remotion";
import type { InfraProps } from "../components/infraContract";
import { Footage } from "../components/Footage";
import { Sfx } from "../components/AudioMix";
import { SPLIT_LEFT, SPLIT_RIGHT, type Box } from "../config/layout";
import { LABELS } from "../config/timeline";
import { EXIT, LAYOUT } from "../motion";
import { C, PANE_SHADOW } from "../theme";
import { useShot } from "../timeline/context";
import { camAt, CAM, camTransform, project } from "./camera";
import { StandaloneVo, useCues } from "./cues";
import { bandTones, clampF, EASE_IN, EASE_INOUT, EASE_OUT, IC, lerp, lerpPt, playerTheme, spr, TONES, tw, wordFrame, type Pt } from "./geom";
import { TechLabel } from "./labels";
import { ArchilDisk, diskLayout, DiskShadow, Floor, SocketClip, type DiskProps, type DiskTop } from "./objects";
import { TrayWindow, WorldTab } from "./stack";
import { Diamond } from "./primitives";

const MANU = playerTheme("manu");
const SAM = playerTheme("sam");
const INSET: Box = { x: 96, y: 96, w: 528, h: 297 };

export const scene5Times = (cues: Parameters<typeof wordFrame>[0], dur: number) => {
  const end = dur;
  const branch = clampF(wordFrame(cues, "vo-05b", "branches", 108), 100, end - 92);
  const myOwn = clampF(wordFrame(cues, "vo-05b", "own", branch + 40), branch + 30, end - 52);
  const friend = clampF(wordFrame(cues, "vo-05b", "friend", myOwn + 20), myOwn + 12, end - 40);
  return {
    inset: 0,
    rise: 2,
    landed: 26,
    diamond: 18,
    ringOpen: 32,
    descend: 36,
    flash: 43,
    lock: 52,
    explode: 54,
    label: 58,
    engrave: clampF(wordFrame(cues, "vo-05a", "capturing", 64), 62, 70),
    close: 92,
    insetOut: 98,
    branch,
    bandO: branch + 16,
    bandF: branch + 20,
    tabO: branch + 18,
    tabF: branch + 24,
    shared: branch + 18,
    myOwn,
    friend,
    winOpen: end - 28,
    morph: end - 24,
    drop: end - 22,
    end,
  };
};

export const CheckpointBranchSequence: React.FC<InfraProps> = ({ durationInFrames, vo }) => {
  const f = useCurrentFrame();
  const { cues, standalone } = useCues(vo, "s5", "branch");
  const T = scene5Times(cues, durationInFrames);
  const save = useShot("s5_save");

  const spread = 406 * spr(f, T.branch, LAYOUT, 22);
  // the tray lifts clear of the flange so the engraved (frozen) copy is visible under it
  const lift = 230 * Math.max(0, spr(f, T.explode, LAYOUT, 14) - spr(f, T.close, LAYOUT, 12));
  const cam = camAt(
    f,
    CAM.S5,
    [
      { at: T.explode, dur: 14, c: [960, 800], z: 0.9 },
      { at: T.close, dur: 14, ...CAM.S5 },
      { at: T.branch, dur: 24, ...CAM.FORK },
    ],
    0.12,
  );
  const P = (p: Pt) => project(cam, p);
  const rise = f < T.rise ? 380 : 380 * (1 - spr(f, T.rise, LAYOUT, 24));
  const silhouette = f >= T.flash && f < T.flash + 3;
  const island = { castle: { at: -1e6 }, forest: { at: -1e6 }, silhouette };
  const tops: DiskTop[] = [
    { key: "fork", dx: spread, lift, bands: [{ tones: bandTones(MANU), at: T.myOwn }], bandH: 18, squashAt: [T.myOwn], worldBand: { tones: TONES.teal, at: T.bandF }, island },
    { key: "orig", dx: -spread, lift, bands: [{ tones: bandTones(SAM), at: T.friend }], bandH: 18, squashAt: [T.friend], worldBand: { tones: TONES.coral, at: T.bandO }, island },
  ];
  const diskProps: DiskProps = {
    frame: f,
    shared: [
      { tones: bandTones(MANU), at: -1e6 },
      { tones: bandTones(SAM), at: -1e6 },
    ],
    flange: { at: T.lock, spread, engrave: tw(f, T.engrave, T.engrave + 20, EASE_INOUT) },
    tops,
    rise,
    squashAt: [T.landed, T.lock],
    trunkPulseAt: [T.shared],
    textScale: 1 / cam.z,
  };
  const L = diskLayout(diskProps);
  const restL = diskLayout({ ...diskProps, frame: T.ringOpen, rise: 0 });
  const trayRest = restL.tops[0].trayY;

  // checkpoint diamond: from the save entry in the inset to above the island, then the scan ring
  const insetBox: Box = (() => {
    const t = spr(f, T.inset, LAYOUT, 20);
    const out = spr(f, T.insetOut, EXIT, 10);
    return { x: lerp(0, INSET.x, t) - out * 700, y: lerp(0, INSET.y, t), w: lerp(1920, INSET.w, t), h: lerp(1080, INSET.h, t) };
  })();
  const insetChrome = spr(f, T.inset, LAYOUT, 20);
  const dStart: Pt = [INSET.x + INSET.w * 0.7, INSET.y + INSET.h * 0.52];
  const ringW: Pt = [960, trayRest - 150];
  const dEnd = P(ringW);
  const dT = tw(f, T.diamond, T.ringOpen, EASE_INOUT);
  const mid: Pt = [(dStart[0] + dEnd[0]) / 2, Math.min(dStart[1], dEnd[1]) - 120];
  const qb = (a: Pt, b: Pt, c: Pt, t: number): Pt => [(1 - t) ** 2 * a[0] + 2 * (1 - t) * t * b[0] + t * t * c[0], (1 - t) ** 2 * a[1] + 2 * (1 - t) * t * b[1] + t * t * c[1]];
  const dPos = qb(dStart, mid, dEnd, dT);
  const flangeTopRest = restL.tops[0].trayY + 16; // the tray's underside = where the flange forms
  const ringY = lerp(ringW[1], flangeTopRest, tw(f, T.descend, T.lock, EASE_INOUT));
  const ringScale = spr(f, T.ringOpen, LAYOUT, 6);

  // windows into the split footage
  const winOpen = spr(f, T.winOpen, LAYOUT, 8);
  const morph = spr(f, T.morph, LAYOUT, 24);
  const drop = 700 * tw(f, T.drop, T.drop + 16, EASE_IN);
  const trayScreen = (i: number): Pt => P([L.tops[i].cx, L.tops[i].waterY]);
  const tabPos = (i: number, pane: Box): Pt => {
    const t = L.tops[i];
    const rest = P([t.cx, t.trayY - 145 - 34]);
    return lerpPt(rest, [pane.x + pane.w / 2, pane.y], morph);
  };

  const flangeTab: Pt = L.flange ? [960, L.flange.yt + L.flange.h + 151] : [960, 1000];

  return (
    <AbsoluteFill style={{ background: IC.void }}>
      <StandaloneVo cues={cues} enabled={standalone} />
      <svg width={1920} height={1080} style={{ position: "absolute", inset: 0 }}>
        <defs>
          <SocketClip id="s5socket" />
        </defs>
        <g transform={`translate(0 ${drop})`} opacity={1 - tw(f, T.drop + 2, T.drop + 14)}>
          <g transform={camTransform(cam)}>
            <Floor frame={f} bloomAt={-200} />
            {f < T.landed + 2 ? <ellipse cx={960} cy={1048} rx={310} ry={155} fill={IC.void} stroke={IC.dusk500} strokeWidth={3} /> : null}
            {f >= T.landed ? <DiskShadow spread={spread} /> : null}
            {f >= T.rise ? (
              <g clipPath={f < T.landed + 2 ? "url(#s5socket)" : undefined}>
                <ArchilDisk {...diskProps} layout={L} />
              </g>
            ) : null}
            {/* a change landing in one world: a cream ring on that tray only */}
            {(
              [
                [0, T.myOwn],
                [1, T.friend],
              ] as const
            ).map(([i, at]) => {
              if (f < at || f >= at + 12) return null;
              const t = tw(f, at, at + 10, EASE_OUT);
              return <ellipse key={i} cx={L.tops[i].cx} cy={L.tops[i].trayY} rx={290 + 60 * t} ry={145 + 30 * t} fill="none" stroke={IC.cream} strokeWidth={6} opacity={1 - tw(f, at + 4, at + 12)} />;
            })}
            {f >= T.ringOpen && f < T.lock + 2 ? (
              <ellipse cx={960} cy={ringY} rx={300 * ringScale} ry={150 * ringScale} fill="none" stroke={IC.gold} strokeWidth={6} />
            ) : null}
          </g>
        </g>
      </svg>

      {/* the save footage, continuing from the previous shot, shrinks into an inset */}
      {f < T.insetOut + 12 ? (
        <Sequence from={-save.durationInFrames} layout="none" name="s5_save (inset)">
          <div
            style={{
              position: "absolute",
              left: insetBox.x,
              top: insetBox.y,
              width: insetBox.w,
              height: insetBox.h,
              borderRadius: 24 * insetChrome,
              overflow: "hidden",
              boxShadow: insetChrome > 0.3 ? PANE_SHADOW : undefined,
              opacity: 1 - tw(f, T.insetOut + 2, T.insetOut + 10),
            }}
          >
            <Footage shot="s5_save" width={Math.round(insetBox.w)} height={Math.round(insetBox.h)} speedBadge={false} />
            <div style={{ position: "absolute", inset: 0, borderRadius: 24 * insetChrome, border: `${4 * insetChrome}px solid ${C.gold}` }} />
          </div>
        </Sequence>
      ) : null}

      {/* the checkpoint diamond's flight (screen space, crosses the inset edge) */}
      {f >= T.diamond && f < T.ringOpen + 4 ? (
        <svg width={1920} height={1080} style={{ position: "absolute", inset: 0 }}>
          <g opacity={1 - tw(f, T.ringOpen, T.ringOpen + 4)}>
            <Diamond x={dPos[0]} y={dPos[1]} size={26 * (1 + 0.3 * Math.sin(dT * Math.PI))} fill={C.gold} stroke={C.ink} sw={3} />
          </g>
        </svg>
      ) : null}

      <TechLabel
        kicker="Archil checkpoint"
        title={LABELS.checkpointName}
        kickerColor={C.gold300}
        anchors={[P(flangeTab)]}
        plate={[1450, 640]}
        frame={f}
        inAt={T.label}
        outAt={T.branch - 2}
      />
      <TechLabel kicker="Shared below the checkpoint" title="One Archil disk" anchors={[P([960 + 250, L.base[1] + 40])]} plate={[1450, 780]} frame={f} inAt={T.shared} outAt={T.winOpen - 4} />

      {/* world tabs and windows */}
      <TrayWindow shot="s5_original" c={trayScreen(1)} rx={268 * cam.z} open={winOpen} morph={morph} to={SPLIT_LEFT} accent={C.coral} />
      <TrayWindow shot="s5_fork" c={trayScreen(0)} rx={268 * cam.z} open={winOpen} morph={morph} to={SPLIT_RIGHT} accent={C.teal} />
      <WorldTab text={LABELS.original} fill={C.coral} at={tabPos(1, SPLIT_LEFT)} frame={f} inAt={T.tabO} />
      <WorldTab text={LABELS.fork} fill={C.teal} at={tabPos(0, SPLIT_RIGHT)} frame={f} inAt={T.tabF} />

      <Sfx name="whoosh" at={0} />
      <Sfx name="draw" at={T.diamond} db={-6} />
      <Sfx name="thud" at={T.landed} />
      <Sfx name="snap" at={T.flash} />
      <Sfx name="tick" at={T.lock} />
      <Sfx name="tick" at={T.lock + 2} db={-3} />
      <Sfx name="draw" at={T.engrave} db={-6} />
      <Sfx name="tick" at={T.close} />
      <Sfx name="whoosh" at={T.branch} />
      <Sfx name="thud" at={T.branch + 22} db={-4} />
      <Sfx name="pop" at={T.bandO} />
      <Sfx name="pop" at={T.bandF} />
      <Sfx name="snap" at={T.myOwn} />
      <Sfx name="snap" at={T.friend} />
      <Sfx name="whoosh" at={T.morph} />
    </AbsoluteFill>
  );
};

