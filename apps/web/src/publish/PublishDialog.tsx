/**
 * Publish a shared world (spec 7.6): title, pitch, who can play, Remix permission and a cover;
 * progress; the play link with copy; and the world's existing releases with Unpublish and
 * "Update cover". Owner only (the server checks too).
 *
 * Cover (releaseCover.ts): an automatic hero shot framed from the world's data, or "Set cover from
 * this view" (the live camera, same render path) with Use this / Retake / Use automatic shot. It is
 * uploaded to the release right after publishing; if it can't be taken or uploaded the release still
 * goes out and the gallery draws designed art for it. Published releases can get a new cover without
 * republishing.
 */
import { useEffect, useRef, useState } from "react";
import type { WorldCtx } from "../world/hud";
import { useStore } from "../lib/store";
import { announce } from "../lib/announcer";
import { navigate } from "../lib/router";
import { Badge, Button, Dialog, Switch, cx, toast } from "../ui/primitives";
import { Icon } from "../ui/icons";
import { type ReleaseDto, branchingApi, branchingErrorCopy } from "../branching/api";
import { PUBLISH_LIMITS, type Visibility, playLink, publishBody, publishProblems } from "../branching/model";
import { type ReleaseCoverShot, autoCover, tryUploadCover, uploadReleaseCover, viewCover } from "./releaseCover";
import { Cover } from "../gallery/shared";
import "../branching/branching.css";
import "./publish.css";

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
  // Covers: the automatic hero shot (taken once per version), an optional picture from the live
  // camera waiting for "Use this", and the one that will be used. What you see is what's uploaded.
  const [auto, setAuto] = useState<CoverPick | null | "pending">("pending");
  const [candidate, setCandidate] = useState<CoverPick | null>(null);
  const [useView, setUseView] = useState<CoverPick | null>(null);
  const [shooting, setShooting] = useState(false);
  const made = useRef<string[]>([]);
  useEffect(() => {
    let live = true;
    setAuto("pending");
    void autoCover(ctx.view, state).then((shot) => live && setAuto(pick(shot, made.current)));
    return () => {
      live = false;
    };
  }, [state.revision]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => revokeAll(made.current), []);
  const chosen: CoverPick | null = useView ?? (auto === "pending" ? null : auto);
  const takeView = async () => {
    setShooting(true);
    try {
      const shot = pick(await viewCover(ctx.view, ctx.session.world.worldState), made.current);
      setCandidate(shot);
      if (!shot) toast("Couldn't take a picture from this view. The automatic shot is still set.");
    } finally {
      setShooting(false);
    }
  };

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
      const res = await branchingApi.publish(state.worldId, { ...publishBody(form), branchId: state.branchId, revision });
      setStep(1);
      // The shown cover if it is of this version, else a fresh automatic shot. Never blocks the release.
      let shot: ReleaseCoverShot | null = chosen && chosen.shot.revision === revision ? chosen.shot : null;
      if (!shot) shot = (await autoCover(ctx.view, ctx.session.world.worldState)) ?? null;
      if (shot && shot.revision !== revision) shot = null;
      const uploaded = await tryUploadCover(res.release.releaseId, shot);
      if (!uploaded) toast("It's live, but the cover picture couldn't be added, so the gallery shows drawn art for now. Use Update cover to try again.");
      setStep(2);
      setResult(uploaded?.release ?? res.release);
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
  const steps = ["Publishing a frozen copy of this version", "Adding the cover picture", "Live"];

  const updateCover = async (r: ReleaseDto) => {
    if (!chosen) return;
    setBusy(`cover-${r.releaseId}`);
    try {
      const out = await uploadReleaseCover(r.releaseId, chosen.shot);
      if (result?.releaseId === r.releaseId) setResult(out.release);
      toast(`New cover for “${out.release.title}”.`);
      void loadReleases();
    } catch (e) {
      toast(branchingErrorCopy(e, "Updating the cover"));
    } finally {
      setBusy(null);
    }
  };

  const coverPicker = (
    <div className="bp-cover pub-cover" data-testid="publish-cover" data-source={candidate ? "candidate" : chosen ? chosen.shot.source : auto === "pending" ? "pending" : "none"}>
      {candidate ? (
        <img src={candidate.url} alt="Cover preview: a picture from your current view" className="bp-cover__img pub-cover__img" />
      ) : chosen ? (
        <img src={chosen.url} alt={chosen.shot.source === "view" ? "Cover: a picture from your view" : "Cover: an automatic picture of your world"} className="bp-cover__img pub-cover__img" />
      ) : (
        <Cover seed={state.worldId} title={ctx.worldName} className={cx("bp-cover__img pub-cover__img", auto === "pending" && "pub-cover--pending")} />
      )}
      <div className="pub-cover__side">
        <span className="bp-fine" role="status">
          {candidate
            ? "Use this picture as the cover?"
            : auto === "pending" && !useView
              ? "Taking the cover picture…"
              : chosen
                ? chosen.shot.source === "view"
                  ? "Cover: your current view."
                  : "Cover: an automatic shot of what you've built."
                : "No picture could be taken here, so the gallery will show drawn art of your world."}
        </span>
        <div className="row pub-cover__actions">
          {candidate ? (
            <>
              <Button size="sm" variant="primary" onClick={() => (setUseView(candidate), setCandidate(null))} data-testid="cover-use">
                Use this
              </Button>
              <Button size="sm" busy={shooting} disabled={shooting} onClick={() => void takeView()} data-testid="cover-retake">
                Retake
              </Button>
              <Button size="sm" variant="quiet" onClick={() => (setCandidate(null), setUseView(null))} data-testid="cover-auto">
                Use automatic shot
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" busy={shooting} disabled={shooting || phase === "running"} onClick={() => void takeView()} data-testid="cover-from-view">
                Set cover from this view
              </Button>
              {useView && (
                <Button size="sm" variant="quiet" onClick={() => setUseView(null)} data-testid="cover-auto">
                  Use automatic shot
                </Button>
              )}
            </>
          )}
        </div>
        {!candidate && <span className="bp-fine pub-cover__hint">To choose the view: close this, move the camera to the shot you like, then open Publish again.</span>}
      </div>
    </div>
  );

  return (
    <Dialog title="Publish" onClose={onClose} wide testId="publish-dialog">
      {phase === "done" && result ? (
        <div className="bp-published" data-testid="publish-result">
          <p className="big-line">{result.unpublishedAt ? "Unpublished." : "It's live."}</p>
          <Cover seed={result.releaseId} title={result.title} url={result.thumbnail?.url} look={result.look ?? null} className="pub-done__cover" gone={!!result.unpublishedAt} />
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
          {coverPicker}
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
                <Cover seed={r.releaseId} title={r.title} url={r.thumbnail?.url} look={r.look ?? null} className="pub-release__thumb" gone={!!r.unpublishedAt} />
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
                    <Button
                      size="sm"
                      busy={busy === `cover-${r.releaseId}`}
                      disabled={!!busy || !chosen}
                      title={chosen ? `Use the cover picture above (your world as it is now, version ${chosen.shot.revision})` : "Taking the picture…"}
                      onClick={() => void updateCover(r)}
                      data-testid="release-update-cover"
                    >
                      Update cover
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

interface CoverPick {
  shot: ReleaseCoverShot;
  url: string;
}

/** A preview of `shot`; its object URL is recorded in `made` and revoked when the dialog closes. */
function pick(shot: ReleaseCoverShot | null, made: string[]): CoverPick | null {
  if (!shot) return null;
  const url = URL.createObjectURL(shot.blob);
  made.push(url);
  return { shot, url };
}

function revokeAll(urls: string[]): void {
  for (const u of urls.splice(0)) URL.revokeObjectURL(u);
}
