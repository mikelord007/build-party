import React from "react";
import { AbsoluteFill, Composition, Folder, useVideoConfig } from "remotion";
import { ensureFonts } from "./fonts";
import { Film, makeSceneComp } from "./Film";
import { AssetTransferInsert, CheckpointBranchSequence, InfraSequence } from "./infra";
import type { InfraProps } from "./components/infraContract";
import { TimelineProvider } from "./timeline/context";
import { calculateFilmMetadata, infraMetadata, sceneMetadata, type SceneProps } from "./timeline/metadata";

ensureFonts();

const wrapInfra = (C: React.FC<InfraProps>) => {
  const Wrapped: React.FC<SceneProps> = ({ voDurations }) => {
    const { durationInFrames } = useVideoConfig();
    return (
      <TimelineProvider voDurations={voDurations}>
        <AbsoluteFill>
          <C durationInFrames={durationInFrames} />
        </AbsoluteFill>
      </TimelineProvider>
    );
  };
  return Wrapped;
};
const InfraOnly = wrapInfra(InfraSequence);
const BranchOnly = wrapInfra(CheckpointBranchSequence);
const TransferOnly = wrapInfra(AssetTransferInsert);

const S1 = makeSceneComp("s1");
const S2 = makeSceneComp("s2");
const S3 = makeSceneComp("s3");
const S4 = makeSceneComp("s4");
const S5 = makeSceneComp("s5");
const S6 = makeSceneComp("s6");
const S7 = makeSceneComp("s7");
const S8 = makeSceneComp("s8");
const S9 = makeSceneComp("s9");

// Durations below are placeholders; calculateMetadata sets the real ones from the config and
// the measured voiceover files.
export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id="BuildPartyDemo"
        component={Film}
        durationInFrames={4440}
        fps={30}
        width={1920}
        height={1080}
        defaultProps={{ voDurations: {} }}
        calculateMetadata={calculateFilmMetadata}
      />
      <Folder name="Scenes">
        <Composition id="Scene1-Hook" component={S1} durationInFrames={210} fps={30} width={1920} height={1080} defaultProps={{ voDurations: {} }} calculateMetadata={sceneMetadata("s1")} />
        <Composition id="Scene2-World" component={S2} durationInFrames={450} fps={30} width={1920} height={1080} defaultProps={{ voDurations: {} }} calculateMetadata={sceneMetadata("s2")} />
        <Composition id="Scene3-Multiplayer" component={S3} durationInFrames={600} fps={30} width={1920} height={1080} defaultProps={{ voDurations: {} }} calculateMetadata={sceneMetadata("s3")} />
        <Composition id="Scene4-Infra" component={S4} durationInFrames={900} fps={30} width={1920} height={1080} defaultProps={{ voDurations: {} }} calculateMetadata={sceneMetadata("s4")} />
        <Composition id="Scene5-Branch" component={S5} durationInFrames={600} fps={30} width={1920} height={1080} defaultProps={{ voDurations: {} }} calculateMetadata={sceneMetadata("s5")} />
        <Composition id="Scene6-Tractor" component={S6} durationInFrames={510} fps={30} width={1920} height={1080} defaultProps={{ voDurations: {} }} calculateMetadata={sceneMetadata("s6")} />
        <Composition id="Scene7-BringBack" component={S7} durationInFrames={480} fps={30} width={1920} height={1080} defaultProps={{ voDurations: {} }} calculateMetadata={sceneMetadata("s7")} />
        <Composition id="Scene8-Race" component={S8} durationInFrames={420} fps={30} width={1920} height={1080} defaultProps={{ voDurations: {} }} calculateMetadata={sceneMetadata("s8")} />
        <Composition id="Scene9-Close" component={S9} durationInFrames={270} fps={30} width={1920} height={1080} defaultProps={{ voDurations: {} }} calculateMetadata={sceneMetadata("s9")} />
      </Folder>
      <Folder name="Infra">
        <Composition id="Infra-Sequence" component={InfraOnly} durationInFrames={900} fps={30} width={1920} height={1080} defaultProps={{ voDurations: {} }} calculateMetadata={infraMetadata("s4", null)} />
        <Composition id="Infra-CheckpointBranch" component={BranchOnly} durationInFrames={210} fps={30} width={1920} height={1080} defaultProps={{ voDurations: {} }} calculateMetadata={infraMetadata("s5", "branch")} />
        <Composition id="Infra-AssetTransfer" component={TransferOnly} durationInFrames={102} fps={30} width={1920} height={1080} defaultProps={{ voDurations: {} }} calculateMetadata={infraMetadata("s7", "insert")} />
      </Folder>
    </>
  );
};
