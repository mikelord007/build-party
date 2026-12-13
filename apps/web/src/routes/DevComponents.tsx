/** /dev/components: every static component with fixtures (the "stories" for this phase). Internal. */
import { type ReactNode, useState } from "react";
import { Link } from "../lib/router";
import { Badge, Button } from "../ui/primitives";
import { ConflictCard, GhostPreviewCard, JobCard, JobRow } from "../components/jobs";
import { AlternativesTray, BehindTheWorld, HistoryPanel, PublishDialog, SharePanel } from "../components/panels";
import { GalleryCard, LineageTree } from "../components/GalleryCard";
import { Countdown, FullScoreboard, MiniScoreboard, ObjectiveBanner, Results } from "../components/playHud";
import { ALTERNATIVES_FIXTURE, BEHIND_FIXTURE, CONFLICT_FIXTURE, GALLERY_FIXTURES, GHOST_FIXTURE, HISTORY_FIXTURE, HISTORY_NOW, JOB_FIXTURES, LINEAGE_FIXTURE, PEOPLE_FIXTURE, PUBLISH_CHECKS, SCORE_FIXTURE } from "../components/fixtures";

function Story({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="story" aria-labelledby={`story-${title}`}>
      <h2 id={`story-${title}`} className="story__title">
        {title}
      </h2>
      <div className="story__body">{children}</div>
    </section>
  );
}

export default function DevComponents() {
  const [open, setOpen] = useState<null | "share" | "publish" | "history">(null);
  const [log, setLog] = useState("Nothing pressed yet.");
  const act = (what: string) => (id?: string) => setLog(`${what}${id ? ` (${id})` : ""}`);
  const actions = { onCancel: act("Cancel"), onRetry: act("Retry"), onAnswer: act("Answer"), onApply: act("Apply"), onAdjust: act("Adjust"), onUndo: act("Undo"), onDismiss: act("Dismiss"), onEditPrompt: act("Edit prompt"), onRetryMissing: act("Retry missing"), onKeepAsIs: act("Keep as is"), onRunAgain: act("Run again") };
  const [countKey, setCountKey] = useState(0);
  return (
    <div className="devpage">
      <header className="devpage__head">
        <Link href="/" aria-label="Build Party home">
          <img src="/brand/logo-dark.svg" alt="" height={32} />
        </Link>
        <h1>Components</h1>
        <Badge kind="fixture">Fixture</Badge>
        <span className="muted" role="status">
          Last action: {log}
        </span>
      </header>
      <Story title="Job rows (every state)">
        <div className="stack">
          {JOB_FIXTURES.map((j) => (
            <JobRow key={j.jobId} job={j} actions={actions} />
          ))}
        </div>
      </Story>
      <Story title="Job card with failed pieces">
        <JobCard job={JOB_FIXTURES.find((j) => j.state === "partial")!} actions={actions} />
        <JobCard job={JOB_FIXTURES.find((j) => j.state === "generating")!} actions={actions} />
      </Story>
      <Story title="Ghost preview card">
        <GhostPreviewCard preview={GHOST_FIXTURE} onApply={() => act("Apply")()} onAdjust={() => act("Adjust")()} onCancel={() => act("Cancel")()} />
        <GhostPreviewCard preview={{ ...GHOST_FIXTURE, mine: false, ownerName: "Jonas", ownerSlot: 5 }} onApply={() => undefined} onAdjust={() => undefined} onCancel={() => undefined} />
      </Story>
      <Story title="Conflict chooser">
        <ConflictCard objectName="East tower" property="roof" options={CONFLICT_FIXTURE} canKeepBoth onUse={act("Use this")} onKeepBoth={() => act("Keep both")()} onLater={() => act("Ask later")()} />
      </Story>
      <Story title="Dialogs and panels">
        <div className="row">
          <Button onClick={() => setOpen("share")}>Open share</Button>
          <Button onClick={() => setOpen("publish")}>Open publish</Button>
          <Button onClick={() => setOpen("history")}>Open history</Button>
        </div>
        {open === "share" && <SharePanel worldName="Castle siege" links={{ builder: "https://buildparty.example/join/fixture-build", player: "https://buildparty.example/join/fixture-play", spectator: null }} people={PEOPLE_FIXTURE} isOwner local={false} onClose={() => setOpen(null)} onPublish={() => setOpen("publish")} />}
        {open === "publish" && <PublishDialog initialTitle="Castle siege" checks={PUBLISH_CHECKS} published={false} local onClose={() => setOpen(null)} onPublish={async () => "https://buildparty.example/play/fixture"} />}
        {open === "history" && <HistoryPanel rows={HISTORY_FIXTURE} now={HISTORY_NOW} onClose={() => setOpen(null)} onVisit={(r) => act("Visit")(r.operationId)} />}
      </Story>
      <Story title="Gallery cards">
        <div className="cards">
          {GALLERY_FIXTURES.map((c, i) => (
            <GalleryCard key={c.releaseId} card={c} playingNow={i === 0 ? 3 : 0} onPlay={() => act("Play")(c.releaseId)} onRemix={() => act("Remix")(c.releaseId)} />
          ))}
          <GalleryCard card={GALLERY_FIXTURES[1]!} unavailable />
        </div>
      </Story>
      <Story title="Lineage tree">
        <LineageTree root={LINEAGE_FIXTURE} currentWorldId="wld_fx_here" onOpen={(n) => act("Open node")(n.worldId)} />
      </Story>
      <Story title="Alternatives">
        <AlternativesTray title="Pick a castle" kind="Castle" options={ALTERNATIVES_FIXTURE} onApply={act("Apply")} onAdjust={act("Adjust")} onDiscard={() => act("Discard all")()} />
      </Story>
      <Story title="Play HUD">
        <div className="play-demo">
          <ObjectiveBanner text="Hide the chests" progress="2 of 3 hidden" secondsLeft={154} personal="You have the flag. Bring it home." />
          <ObjectiveBanner text="Reach the frozen lake" secondsLeft={8} />
          <MiniScoreboard rows={SCORE_FIXTURE} onOpen={() => act("Scoreboard")()} />
          <FullScoreboard rows={SCORE_FIXTURE} />
          <div className="countdown-demo">
            <Countdown key={countKey} objective="Race: first to the frozen lake wins." />
            <Button size="sm" onClick={() => setCountKey((k) => k + 1)}>
              Replay countdown
            </Button>
          </div>
          <Results rows={SCORE_FIXTURE} youId="usr_priya" isHost readyCount={null} total={5} onPlayAgain={() => act("Play again")()} onBackToBuild={() => act("Back to building")()} onChangeRules={() => act("Change the rules")()} />
        </div>
      </Story>
      <Story title="Behind the world">
        <div className="btw-demo">
          <BehindTheWorld data={BEHIND_FIXTURE} onClose={() => act("Close")()} />
        </div>
      </Story>
    </div>
  );
}
