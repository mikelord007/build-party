/**
 * Publish a shared world (spec 7.6): title, pitch, who can play, Remix permission and a cover (a 3D
 * picture of the world as it looks now, taken from the live view and uploaded as the version's
 * thumbnail; the top-down map only when that can't be taken); progress; the play link with copy;
 * and the world's existing releases with Unpublish. Owner only (the server checks too).
 */
import { useEffect, useState } from "react";
import type { WorldCtx } from "../world/hud";
import { useStore } from "../lib/store";
import { announce } from "../lib/announcer";
import { navigate } from "../lib/router";
import { Badge, Button, Dialog, Switch, cx, toast } from "../ui/primitives";
import { Icon } from "../ui/icons";
import { type ReleaseDto, branchingApi, branchingErrorCopy } from "../branching/api";
import { PUBLISH_LIMITS, type Visibility, playLink, publishBody, publishProblems } from "../branching/model";
import { type CoverImage, bestCover, uploadCoverForPublish } from "../branching/cover";
import "../branching/branching.css";

const TILES: { v: Visibility; title: string; helper: string }[] = [
  { v: "private", title: "Private", helper: "Only people already in this world." },
  { v: "link", title: "Link-only", helper: "Anyone with the link. Not listed in Discover." },
  { v: "public", title: "Public", helper: "Listed in Discover. Anyone can find and play it." },
];

type Phase = "form" | "running" | "done";

async function copy(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast("Link copied.");
  } catch {
    toast("Couldn't copy here. Select the link and copy it yourself.");
  }
}

export function NetPublishDialog({ ctx, onClose }: { ctx: WorldCtx; onClose: () => void }) {
  const net = ctx.session.net!;
  const state = ctx.session.world.worldState;
  const saved = useStore(net.world.saved);
  const [title, setTitle] = useState(ctx.worldName.slice(0, PUBLISH_LIMITS.title));
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<Visibility>("link");
  const [remix, setRemix] = useState(true);
  const [phase, setPhase] = useState<Phase>("form");
  const [step, setStep] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ReleaseDto | null>(null);
  const [releases, setReleases] = useState<ReleaseDto[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // The cover is taken once per version and reused for the upload, so what you see is what's published.
  const [cover, setCover] = useState<{ revision: number; img: CoverImage | null; url: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    const revision = state.revision;
    void bestCover(ctx.view, state, true).then((img) => {
      if (!live) return;
      setCover({ revision, img, url: img ? URL.createObjectURL(img.blob) : null });
    });
    return () => {
      live = false;
    };
  }, [state.revision]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => void (cover?.url && URL.revokeObjectURL(cover.url)), [cover]);

  const loadReleases = () =>
    branchingApi
      .worldReleases(state.worldId)
      .then(setReleases)
      .catch(() => setReleases([]));
  useEffect(() => {
    void loadReleases();
  }, [state.worldId]); // eslint-disable-line react-hooks/exhaustive-deps

  const form = { title, description, visibility, remix };
  const problems = publishProblems(form);
  const checks = [
    { label: "Has a title", ok: !!title.trim(), reason: "Give it a title." },
    { label: "Everything is saved", ok: saved.pending === 0, reason: "Waiting for the server to confirm your last change." },
  ];
  const blocked = problems.length > 0 || checks.some((c) => !c.ok);

  const publish = async () => {
    setPhase("running");
    setError(null);
    setStep(0);
    try {
      const revision = saved.revision || state.revision;
      const img = cover && cover.revision === state.revision && cover.img ? cover.img : await bestCover(ctx.view, state, true);
      // The shown cover (retried), else a fresh picture, else the map; without any, publish anyway.
      const uploaded = await uploadCoverForPublish(ctx.view, state, revision, img);
      const thumbnail = uploaded?.hash;
      if (!uploaded) toast("The cover picture couldn't be uploaded, so this release has no picture. You can publish again to add one.");
      setStep(1);
      const res = await branchingApi.publish(state.worldId, { ...publishBody(form), branchId: state.branchId, revision, ...(thumbnail ? { thumbnail } : {}) });
      setStep(2);
      setResult(res.release);
      setPhase("done");
      announce(`“${res.release.title}” is live.`);
      void loadReleases();
    } catch (e) {
      setError(branchingErrorCopy(e, "Publishing"));
      setPhase("form");
    }
  };

  const unpublish = async (r: ReleaseDto) => {
    setBusy(`unpublish-${r.releaseId}`);
    try {
      const u = await branchingApi.unpublish(r.releaseId);
      if (result?.releaseId === u.releaseId) setResult(u);
      toast(`Unpublished “${u.title}”. Its link no longer opens.`);
      void loadReleases();
    } catch (e) {
      toast(branchingErrorCopy(e, "Unpublishing"));
    } finally {
      setBusy(null);
    }
  };

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const steps = ["Taking the cover picture", "Publishing a frozen copy of this version", "Live"];

  return (
    <Dialog title="Publish" onClose={onClose} wide testId="publish-dialog">
      {phase === "done" && result ? (
        <div className="bp-published" data-testid="publish-result">
          <p className="big-line">{result.unpublishedAt ? "Unpublished." : "It's live."}</p>
          <p className="bp-fine">
            {TILES.find((t) => t.v === result.visibility)?.title} · Version {result.revision} · {result.remixAllowed ? "Remix allowed" : "No remixing"}
          </p>
          <label className="field">
            <span className="field__label">Play link</span>
            <input readOnly className="mono-field bp-link-field" value={playLink(origin, result.releaseId)} onFocus={(e) => e.currentTarget.select()} data-testid="publish-link" />
          </label>
          <div className="row bp-published__actions">
            <Button variant="primary" onClick={() => void copy(playLink(origin, result.releaseId))} data-testid="publish-copy" disabled={!!result.unpublishedAt}>
              <Icon.Copy size={14} /> Copy link
            </Button>
            <Button
              onClick={() => {
                onClose();
                navigate(`/play/${encodeURIComponent(result.releaseId)}`);
              }}
              disabled={!!result.unpublishedAt}
            >
              Open the play page
            </Button>
            {!result.unpublishedAt && (
              <Button variant="quiet" className="bp-published__unpublish" busy={busy === `unpublish-${result.releaseId}`} onClick={() => void unpublish(result)} data-testid="publish-unpublish" disabled={!!busy}>
                Unpublish
              </Button>
            )}
          </div>
        </div>
      ) : (
        <>
          <label className="field">
            <span className="field__label">Title</span>
            <input className="text-field" maxLength={PUBLISH_LIMITS.title} value={title} onChange={(e) => setTitle(e.target.value)} data-autofocus data-testid="publish-title" />
          </label>
          <label className="field">
            <span className="field__label">What's it about?</span>
            <input className="text-field" maxLength={PUBLISH_LIMITS.description} placeholder="A one-line pitch. What do you do in this game?" value={description} onChange={(e) => setDescription(e.target.value)} data-testid="publish-description" />
          </label>
          <div role="radiogroup" aria-label="Who can play" className="vis-tiles" data-testid="publish-visibility">
            {TILES.map((t) => (
              <button
                key={t.v}
                type="button"
                role="radio"
                aria-checked={visibility === t.v}
                className={cx("vis-tile", visibility === t.v && "is-on")}
                onClick={() => setVisibility(t.v)}
                onKeyDown={(e) => {
                  const i = TILES.findIndex((x) => x.v === visibility);
                  if (e.key === "ArrowRight" || e.key === "ArrowDown") setVisibility(TILES[(i + 1) % TILES.length]!.v);
                  else if (e.key === "ArrowLeft" || e.key === "ArrowUp") setVisibility(TILES[(i + TILES.length - 1) % TILES.length]!.v);
                }}
                tabIndex={visibility === t.v ? 0 : -1}
                data-value={t.v}
              >
                <span className="vis-tile__title">{t.title}</span>
                <span className="vis-tile__helper">{t.helper}</span>
              </button>
            ))}
          </div>
          <Switch label="Let others Remix this" helper={visibility === "private" ? "Private games can't be remixed." : "They get their own copy to change. Yours stays as it is, and the family tree credits you."} checked={remix && visibility !== "private"} disabled={visibility === "private"} onChange={setRemix} testId="publish-remix" />
          <div className="bp-cover" data-testid="publish-cover" data-source={cover?.img?.source ?? (cover ? "none" : "pending")}>
            {cover?.url ? (
              <img src={cover.url} alt={cover.img?.source === "map" ? "Cover: a map of the world from above" : "Cover: a picture of the world"} className="bp-cover__img" />
            ) : (
              <span className={cx("bp-cover__img", cover ? "bp-thumb--none" : "skeleton")} aria-hidden="true" />
            )}
            <span className="bp-fine">{cover?.img?.source === "map" ? "Cover: a map of your world from above." : "Cover: a picture of your world as it looks now."}</span>
          </div>
          <ul className="checks" aria-label="Checks">
            {checks.map((c) => (
              <li key={c.label} className={cx("check", c.ok ? "check--pass" : "check--fail")}>
                {c.ok ? <Icon.Check size={16} /> : <Icon.X size={16} />}
                <span>{c.label}</span>
                <span className="check__word">{c.ok ? "Passed" : c.reason}</span>
              </li>
            ))}
          </ul>
          {phase === "running" && (
            <ol className="steps bp-steps" aria-label="Publishing" data-testid="publish-progress">
              {steps.map((s, i) => (
                <li key={s} className={cx("step", i < step && "step--done", i === step && "step--active")}>
                  <span className="step__dot" aria-hidden="true" />
                  <span>{s}</span>
                </li>
              ))}
            </ol>
          )}
          {problems.length > 0 && <p className="inline-error">{problems[0]}</p>}
          {error && (
            <p className="inline-error" role="alert">
              {error}
            </p>
          )}
          <div className="dialog__actions">
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" busy={phase === "running"} disabled={blocked || phase === "running"} onClick={() => void publish()} data-testid="publish-confirm">
              Publish
            </Button>
          </div>
        </>
      )}
      {releases && releases.length > 0 && !(phase === "done" && result) && (
        <section className="bp-releases" aria-label="Published versions" data-testid="publish-releases">
          <h3 className="field__label">Published from this world</h3>
          <ul>
            {releases.map((r) => (
              <li key={r.releaseId} className="bp-release" data-release-id={r.releaseId}>
                <span className="bp-release__main">
                  <strong>{r.title}</strong>
                  <span className="bp-fine">
                    {r.unpublishedAt ? "Unpublished" : TILES.find((t) => t.v === r.visibility)?.title} · Version {r.revision} · {r.playCount} plays · {r.remixCount} remixes
                  </span>
                </span>
                {r.unpublishedAt ? (
                  <Badge kind="info">Off</Badge>
                ) : (
                  <span className="row">
                    <Button size="sm" onClick={() => void copy(playLink(origin, r.releaseId))}>
                      Copy link
                    </Button>
                    <Button size="sm" variant="quiet" busy={busy === `unpublish-${r.releaseId}`} onClick={() => void unpublish(r)}>
                      Unpublish
                    </Button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </Dialog>
  );
}
