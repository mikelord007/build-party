// Scene 7 insert (spec 4.6): "Just the tractor". A COPY of the fork's tractor rides a chip up and
// over, through Build Party's server gate (a normal checked commit), down into the original world.
// The fork keeps its tractor and its bands; nothing travels along the disk (Archil does not merge).

import React from "react";
import { AbsoluteFill, Freeze, useCurrentFrame } from "remotion";
import type { InfraProps } from "../components/infraContract";
import { Footage } from "../components/Footage";
import { Sfx } from "../components/AudioMix";
import { SPLIT_LEFT, SPLIT_RIGHT } from "../config/layout";
import { LABELS } from "../config/timeline";
import { ENTER, LAYOUT } from "../motion";
import { C, PANE_SHADOW } from "../theme";
import { camAt, CAM, camTransform, project } from "./camera";
import { StandaloneVo, useCues } from "./cues";
import { bandTones, EASE_IN, EASE_INOUT, EASE_OUT, IC, lerp, Path, playerTheme, spr, TONES, tw, type Pt } from "./geom";
import { TechLabel } from "./labels";
import { ISLAND } from "./minis";
import { ArchilDisk, AssetChip, diskLayout, DiskShadow, Floor, GateBase, GatePassClip, GateShutters, ServerShelf, shutterOpen, type DiskProps } from "./objects";
import { TrayWindow, WorldTab } from "./stack";

const MANU = playerTheme("manu");
const SAM = playerTheme("sam");
const GATE_C: Pt = [960, 452];
const SHELF7 = { x0: 560, x1: 1360, yTop: 420, yBot: 484, labelX: 1074 };

export const AssetTransferInsert: React.FC<InfraProps> = ({ durationInFrames, vo }) => {
  const f = useCurrentFrame();
  const { cues, standalone } = useCues(vo, "s7", "insert");
  const dur = durationInFrames;
  // beats at the 102 f default; the landing gets a ~22 f hold before the windows open
  const k = Math.max(0.8, Math.min(1.4, (dur - 42) / 60));
  const s = (x: number) => Math.round(x * k);
  const T = {
    ring: s(4),
    lift: s(10),
    up: s(18),
    arrive: s(34),
    label: s(20),
    tick: s(42),
    drop: s(46),
    land: s(60),
    winOpen: dur - 20,
    morph: dur - 17,
    drop2: dur - 16,
  };

  const spread = 406;
  const island = (tractorAt: number) => ({ castle: { at: -1e6 }, forest: { at: -1e6 }, tractor: { at: tractorAt } });
  const diskProps: DiskProps = {
    frame: f,
    shared: [
      { tones: bandTones(MANU), at: -1e6 },
      { tones: bandTones(SAM), at: -1e6 },
    ],
    flange: { at: -1e6, spread },
    tops: [
      {
        key: "fork",
        dx: spread,
        bandH: 18,
        bands: [
          { tones: bandTones(MANU), at: -1e6 },
          { tones: bandTones(MANU), at: -1e6 },
        ],
        worldBand: { tones: TONES.teal, at: -1e6 },
        island: island(-1e6),
      },
      {
        key: "orig",
        dx: -spread,
        bandH: 18,
        squashAt: [T.land],
        bands: [
          { tones: bandTones(SAM), at: -1e6 },
          { tones: bandTones(MANU), at: T.land },
        ],
        worldBand: { tones: TONES.coral, at: -1e6 },
        island: island(T.land),
      },
    ],
  };
  const cam = camAt(f, CAM.INSERT, [], 0.12);
  diskProps.textScale = 1 / cam.z;
  const L = diskLayout(diskProps);
  const Lland = diskLayout({ ...diskProps, frame: T.land });
  const P = (p: Pt) => project(cam, p);

  const fork = L.tops[0];
  const forkTractor: Pt = [fork.cx + ISLAND.tractor[0], fork.waterY + ISLAND.tractor[1] - 8];
  const origLand = Lland.tops[1];
  const origSlot: Pt = [origLand.cx + ISLAND.tractor[0], origLand.waterY + ISLAND.tractor[1] - 8];
  const rest: Pt = [GATE_C[0], GATE_C[1] - 84];
  const UP = new Path([forkTractor[0], forkTractor[1] - 30]).C([forkTractor[0] + 10, 640], [1150, rest[1]], rest);
  const DOWN = new Path(rest).L([960, 560]).C([940, 660], [origSlot[0] + 40, origSlot[1] - 120], origSlot);

  let chip: Pt | null = null;
  if (f >= T.lift && f < T.land) {
    if (f < T.up) chip = [forkTractor[0], forkTractor[1] - 30 * spr(f, T.lift, LAYOUT, 10)];
    else if (f < T.arrive) chip = UP.atT(tw(f, T.up, T.arrive, EASE_INOUT));
    else if (f < T.drop) chip = rest;
    else chip = DOWN.atT(tw(f, T.drop, T.land, EASE_IN));
  }
  // the copy grows in flight (the subject of the beat), and settles back to island size on landing
  const grow = spr(f, T.up, LAYOUT, 10);
  const miniK = f < T.up ? lerp(0.344, 0.5, spr(f, T.lift, LAYOUT, 10)) : f > T.land - 6 ? lerp(0.8, 0.344, tw(f, T.land - 6, T.land)) : lerp(0.5, 0.8, grow);
  const tileK = f < T.up ? spr(f, T.lift, LAYOUT, 8) : f > T.land - 6 ? 1.5 * (1 - tw(f, T.land - 6, T.land - 1)) : lerp(1, 1.5, grow);
  const shutter = shutterOpen(f, [[T.tick + 2, T.drop + 10]]);
  const ringDraw = tw(f, T.ring, T.ring + 10, EASE_OUT);
  const pulse = (c: Pt, at: number) => {
    if (f < at || f > at + 14) return null;
    const t = tw(f, at, at + 12, EASE_OUT);
    return <ellipse cx={c[0]} cy={c[1] - 6} rx={34 + 40 * t} ry={17 + 20 * t} fill="none" stroke={IC.gold} strokeWidth={4} opacity={1 - tw(f, at + 4, at + 14)} />;
  };

  const winOpen = spr(f, T.winOpen, LAYOUT, 6);
  const morph = spr(f, T.morph, LAYOUT, 17);
  const drop = 700 * tw(f, T.drop2, T.drop2 + 14, EASE_IN);
  const rightIn = spr(f, T.morph, ENTER);
  const origTop = L.tops[1];
  const tabRest = (t: (typeof L.tops)[number]) => P([t.cx, t.trayY - 145 - 34]);
  const origTab: Pt = [lerp(tabRest(origTop)[0], SPLIT_LEFT.x + SPLIT_LEFT.w / 2, morph), lerp(tabRest(origTop)[1], SPLIT_LEFT.y, morph)];
  const shelfBottom = SHELF7.yBot + 30;

  return (
    <AbsoluteFill style={{ background: IC.void }}>
      <StandaloneVo cues={cues} enabled={standalone} />
      <svg width={1920} height={1080} style={{ position: "absolute", inset: 0 }}>
        <defs>
          <GatePassClip id="s7gate" c={GATE_C} shelfBottom={shelfBottom} />
        </defs>
        <g transform={`translate(0 ${drop})`} opacity={1 - tw(f, T.drop2 + 2, T.drop2 + 12)}>
          <g transform={camTransform(cam)}>
            <Floor frame={f} bloomAt={-200} />
            <DiskShadow spread={spread} />
            <ArchilDisk {...diskProps} layout={L} />
            {f >= T.ring ? (
              <ellipse
                cx={forkTractor[0]}
                cy={forkTractor[1] - 6}
                rx={34}
                ry={17}
                pathLength={1}
                fill="none"
                stroke={IC.gold}
                strokeWidth={4}
                strokeDasharray={`${ringDraw} 1`}
                strokeLinecap="round"
                opacity={1 - tw(f, T.land + 10, T.land + 18)}
              />
            ) : null}
            {pulse(forkTractor, T.land + 2)}
            {pulse(origSlot, T.land)}
            <ServerShelf frame={f} enterAt={-100} {...SHELF7} textScale={1 / cam.z} />
            <GateBase frame={f} appearAt={-100} c={GATE_C} ping={[T.tick]} />
            {chip ? (
              <g clipPath={f >= T.drop ? "url(#s7gate)" : undefined}>
                <AssetChip
                  kind="tractor"
                  o={chip}
                  owner={MANU}
                  frame={f}
                  ticked={T.tick}
                  trace={f >= T.tick - 8 ? tw(f, T.tick - 8, T.tick) : 0}
                  tileScale={tileK}
                  miniK={miniK}
                  tickSize={1.7}
                />
              </g>
            ) : null}
            <GateShutters frame={f} appearAt={-100} open={shutter} c={GATE_C} id="s7" />
          </g>
        </g>
      </svg>

      <TechLabel kicker="Build Party server" title="Copies it in, checked like any change" anchors={[P([GATE_C[0] + 86, GATE_C[1]])]} plate={[1420, 100]} frame={f} inAt={T.label} outAt={T.winOpen - 6} />

      {/* Sam's window opens on the original tray (left) and becomes the left pane; Manu's pane
          (also in the original world now) slides in from the right over the fork */}
      <TrayWindow shot="s7_sam" c={P([origTop.cx, origTop.waterY])} rx={268 * cam.z} open={winOpen} morph={morph} to={SPLIT_LEFT} accent={C.coral} />
      {f >= T.morph ? (
        <div
          style={{
            position: "absolute",
            left: SPLIT_RIGHT.x + (1 - rightIn) * 1000,
            top: SPLIT_RIGHT.y,
            width: SPLIT_RIGHT.w,
            height: SPLIT_RIGHT.h,
            borderRadius: 24,
            overflow: "hidden",
            boxShadow: PANE_SHADOW,
          }}
        >
          <Freeze frame={0}>
            <Footage shot="s7_manu" width={SPLIT_RIGHT.w} height={SPLIT_RIGHT.h} radius={24} speedBadge={false} />
          </Freeze>
          <div style={{ position: "absolute", inset: 0, borderRadius: 24, border: `4px solid ${C.coral}` }} />
        </div>
      ) : null}
      <WorldTab text={LABELS.original} fill={C.coral} at={origTab} frame={f} inAt={-20} />
      {f < T.morph + 4 ? <WorldTab text={LABELS.fork} fill={C.teal} at={tabRest(L.tops[0])} frame={f} inAt={-20} /> : null}
      {f >= T.morph ? <WorldTab text={LABELS.original} fill={C.coral} at={[SPLIT_RIGHT.x + SPLIT_RIGHT.w / 2 + (1 - rightIn) * 1000, SPLIT_RIGHT.y]} frame={f} inAt={-20} /> : null}

      <Sfx name="whoosh" at={0} db={-4} />
      <Sfx name="draw" at={T.ring} db={-6} />
      <Sfx name="pop" at={T.lift} />
      <Sfx name="whoosh" at={T.up} />
      <Sfx name="tick" at={T.tick} />
      <Sfx name="whoosh" at={T.drop} db={-3} />
      <Sfx name="thud" at={T.land} />
      <Sfx name="pop" at={T.land} />
      <Sfx name="whoosh" at={T.morph} />
    </AbsoluteFill>
  );
};
