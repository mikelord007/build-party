/**
 * Milestone 6 HUD layer for a shared world: named saves, Fork World, Bring to my world, the
 * alternatives tray and its previews, the high-cost confirmation, the read-only scene overlay,
 * import credits on selection, and the "open in another tab" banner. Mounted once by the HUD.
 */
import { type KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Entity, WorldState } from "@buildparty/protocol";
import { worldBounds } from "@buildparty/protocol";
import type { WorldCtx } from "../world/hud";
import type { NetSession } from "../net/session";
import { useStore } from "../lib/store";
import { navigate } from "../lib/router";
import { announce } from "../lib/announcer";
import { focusManager } from "../lib/focus";
import { decodeCollisionMesh } from "../net/assets";
import { Badge, Button, Dialog, cx, toast } from "../ui/primitives";
import { Icon } from "../ui/icons";
import { type AlternativePreview, type AlternativeSetDto, type GalleryCardDto, type ImportDto, type ReleaseDto, type WorldSummary, branchingApi, branchingErrorCopy } from "./api";
import { highCostStore } from "./highCost";
import { type ReleaseSource, type VariantTraits, altHeader, differenceNames, importableRoots, openSets, releaseSources, setProgress, styleOf, tileOf, variantEntityIds, variantTraits } from "./model";
import { IsolatedScene } from "./IsolatedScene";
import { attributionFor, attributionStore, branchingStore, creditsFromServer, creditsStale, isReleaseSession, openPanel, rememberAttribution, setCredits, showScene } from "./store";
import { bestCover, uploadCover } from "./cover";
import { suggestSaveName } from "../history/timeline";
import "./branching.css";

const EDIT = new Set(["owner", "builder"]);

export function BranchingLayer({ ctx }: { ctx: WorldCtx }) {
  const net = ctx.session.net;
  if (!net) return null;
  return <NetBranchingLayer ctx={ctx} net={net} />;
}

function NetBranchingLayer({ ctx, net }: { ctx: WorldCtx; net: NetSession }) {
  const store = useMemo(() => branchingStore(net), [net]);
  const ui = useStore(store);
  const role = useStore(net.role);
  const release = isReleaseSession(net);
  const canEdit = EDIT.has(role) && !release;
  const close = useCallback(() => openPanel(net, null), [net]);
  const closeScene = useCallback(() => showScene(net, null), [net]);

  // Ctrl/Cmd+S: name this version (spec 7.2), outside text fields.
  useEffect(() => {
    if (!canEdit) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "s") {
        if (focusManager().context === "type") return;
        e.preventDefault();
        openPanel(net, { kind: "save" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canEdit, net]);

  // Leaving the world closes any scene.
  useEffect(() => () => showScene(net, null), [net]);

  return (
    <>
      {!release && <AlternativesTray ctx={ctx} net={net} canEdit={canEdit} />}
      <HighCostDialog ctx={ctx} />
      <AttributionChip ctx={ctx} net={net} />
      <PassiveTabBanner net={net} />
      {ui.scene && <IsolatedScene net={net} live={ctx.view} scene={ui.scene} onClose={closeScene} />}
      {ui.panel?.kind === "save" && canEdit && <SaveDialog ctx={ctx} net={net} revision={ui.panel.revision} onClose={close} />}
      {ui.panel?.kind === "fork" && !release && <ForkDialog ctx={ctx} net={net} saveId={ui.panel.saveId} revision={ui.panel.revision} label={ui.panel.label} onClose={close} />}
      {ui.panel?.kind === "import" && canEdit && <ImportDialog ctx={ctx} net={net} onClose={close} />}
    </>
  );
}

/** Menu actions for the HUD (Save a named version…, Fork World, Bring to my world…). */
export function branchingMenu(ctx: WorldCtx): { save?: () => void; fork?: () => void; import?: () => void } {
  const net = ctx.session.net;
  if (!net) return {};
  if (isReleaseSession(net)) {
    const playOnly = () => toast("This is a published game, so it's play only here. Use Remix on its page to make your own copy.");
    return { save: playOnly, fork: playOnly };
  }
  const canEdit = EDIT.has(net.role.get());
  const viewOnly = () => toast("Your role here can't save versions or bring things in. Ask the owner to make you a builder.");
  return {
    save: canEdit ? () => openPanel(net, { kind: "save" }) : viewOnly,
    fork: () => openPanel(net, { kind: "fork" }),
    import: canEdit ? () => openPanel(net, { kind: "import" }) : viewOnly,
  };
}

// ------------------------------------------------------------------------------------ named save

async function stateFor(ctx: WorldCtx, revision: number | undefined): Promise<WorldState> {
  const live = ctx.session.world.worldState;
  if (revision === undefined || revision === live.revision) return live;
  return (await branchingApi.revisionState(live.worldId, live.branchId, revision)).state;
}

/**
 * The save's picture, uploaded as the thumbnail of its revision: a 3D picture from the live view
 * when the version is the one on screen, else the top-down map. Null when nothing could be stored.
 */
async function uploadPicture(ctx: WorldCtx, state: WorldState): Promise<string | null> {
  const live = state.revision === ctx.session.world.worldState.revision;
  const img = await bestCover(ctx.view, state, live);
  return img ? uploadCover(state, state.revision, img) : null;
}

function SaveDialog({ ctx, net, revision, onClose }: { ctx: WorldCtx; net: NetSession; revision?: number; onClose: () => void }) {
  const [label, setLabel] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const state0 = ctx.session.world.worldState;
  const target = revision ?? net.world.saved.get().revision ?? state0.revision;
  useEffect(() => {
    let live = true;
    branchingApi
      .revisions(state0.worldId, state0.branchId, { limit: 10 })
      .then((p) => {
        if (!live) return;
        const rows = p.revisions.map((r) => ({ named: null, revision: r.revision, summary: r.label || "Change" }));
        setLabel((l) => l || suggestSaveName(rows as never));
      })
      .catch(() => live && setLabel((l) => l || "My version"));
    return () => {
      live = false;
    };
  }, [state0.worldId, state0.branchId]);
  const submit = async () => {
    if (!label.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const st = await stateFor(ctx, target);
      const thumb = await uploadPicture(ctx, st);
      const save = await branchingApi.createSave(state0.worldId, { label: label.trim(), ...(note.trim() ? { note: note.trim() } : {}), branchId: state0.branchId, revision: st.revision, ...(thumb ? { thumbnail: thumb } : {}) });
      onClose();
      const text = `Saved “${save.label}” (version ${save.revision}).`;
      toast(text, { label: "History", run: () => ctx.store.set((s) => ({ ...s, panel: "history" })) }, 6000);
      announce(text);
    } catch (e) {
      setError(branchingErrorCopy(e, "Saving"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title="Save a named version" onClose={onClose} testId="save-dialog">
      <p className="dialog__text">Give this moment a name so you can find it, visit it, or go back to it later. Version {target}.</p>
      <label className="field">
        <span className="field__label">Name</span>
        <input
          className="text-field"
          maxLength={80}
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void submit()}
          data-autofocus
          data-testid="save-name"
        />
      </label>
      <label className="field">
        <span className="field__label">Note (optional)</span>
        <input className="text-field" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What's special about it?" />
      </label>
      <p className="bp-fine">{target === state0.revision ? "Its picture: your world as it looks now." : "Its picture: a map of that version from above."}</p>
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      <div className="dialog__actions">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" busy={busy} disabled={!label.trim()} onClick={() => void submit()} data-testid="save-confirm">
          Save
        </Button>
      </div>
    </Dialog>
  );
}

// ------------------------------------------------------------------------------------- fork world

type StepState = "todo" | "active" | "done" | "failed";

function Steps({ steps }: { steps: { label: string; state: StepState }[] }) {
  return (
    <ol className="steps bp-steps" aria-label="Progress" data-testid="fork-steps">
      {steps.map((s) => (
        <li key={s.label} className={cx("step", s.state === "done" && "step--done", s.state === "active" && "step--active", s.state === "failed" && "step--failed")} data-state={s.state}>
          <span className="step__dot" aria-hidden="true" />
          <span>{s.label}</span>
          <span className="sr-only">{s.state === "done" ? "done" : s.state === "active" ? "in progress" : s.state === "failed" ? "failed" : "waiting"}</span>
        </li>
      ))}
    </ol>
  );
}

function ForkDialog({ ctx, net, saveId, revision, label, onClose }: { ctx: WorldCtx; net: NetSession; saveId?: string; revision?: number; label?: string; onClose: () => void }) {
  const [title, setTitle] = useState(`${ctx.worldName} (fork)`.slice(0, 80));
  const [phase, setPhase] = useState<"form" | "running" | "done" | "failed">("form");
  const [steps, setSteps] = useState<{ label: string; state: StepState }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ worldId: string; storage: string; ms: number | null } | null>(null);
  const needsSave = revision !== undefined && !saveId;
  const from = label ? `“${label}”` : "the world as it is now";
  const run = async () => {
    const st = ctx.session.world.worldState;
    const list: { label: string; state: StepState }[] = [
      ...(needsSave ? [{ label: `Naming version ${revision} so the fork can point to it`, state: "todo" as StepState }] : []),
      { label: saveId || needsSave ? "Copying that version into a new world" : "Saving this moment and copying it into a new world", state: "todo" },
      { label: "Ready to open", state: "todo" },
    ];
    const mark = (i: number, s: StepState) => setSteps(list.map((x, j) => ({ ...x, state: j < i ? "done" : j === i ? s : "todo" })));
    setPhase("running");
    setError(null);
    let i = 0;
    try {
      let sid = saveId;
      if (needsSave) {
        mark(i, "active");
        const s = await branchingApi.createSave(st.worldId, { label: (label ?? `Version ${revision}`).slice(0, 80), branchId: st.branchId, revision: revision! });
        sid = s.saveId;
        i++;
      }
      mark(i, "active");
      const res = await branchingApi.fork(st.worldId, { title: title.trim() || `${ctx.worldName} (fork)`, branchId: st.branchId, ...(sid ? { saveId: sid } : {}) });
      i++;
      mark(i, "done");
      setSteps(list.map((x) => ({ ...x, state: "done" })));
      const storage = res.storage.provider === "archil" ? `Saved on Archil (${res.storage.mode === "branch" ? "a branch" : "a copy"}).` : "Saved on this server's disk.";
      const ms = typeof res.timings["totalMs"] === "number" ? res.timings["totalMs"] : null;
      setResult({ worldId: res.worldId, storage, ms });
      setPhase("done");
      announce(`Your fork “${title}” is ready.`);
    } catch (e) {
      mark(i, "failed");
      setError(branchingErrorCopy(e, "Forking"));
      setPhase("failed");
    }
  };
  return (
    <Dialog title="Fork World" onClose={onClose} testId="fork-dialog">
      {phase === "form" && (
        <>
          <p className="dialog__text">Make your own copy of {from}. Nothing here changes, and the fork remembers where it came from.</p>
          <label className="field">
            <span className="field__label">Name of the new world</span>
            <input className="text-field" maxLength={80} value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === "Enter" && title.trim() && void run()} data-autofocus data-testid="fork-name" />
          </label>
        </>
      )}
      {phase !== "form" && <Steps steps={steps} />}
      {phase === "done" && result && (
        <p className="bp-fine" data-testid="fork-storage">
          {result.storage}
        </p>
      )}
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      <div className="dialog__actions">
        {phase === "form" && (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={!title.trim()} onClick={() => void run()} data-testid="fork-start">
              Fork
            </Button>
          </>
        )}
        {phase === "running" && (
          <Button variant="primary" busy disabled>
            Forking…
          </Button>
        )}
        {phase === "failed" && (
          <>
            <Button onClick={onClose}>Close</Button>
            <Button variant="primary" onClick={() => void run()}>
              Try again
            </Button>
          </>
        )}
        {phase === "done" && result && (
          <>
            <Button onClick={onClose}>Stay here</Button>
            <Button
              variant="primary"
              data-autofocus
              onClick={() => {
                onClose();
                navigate(`/w/${encodeURIComponent(result.worldId)}`);
              }}
              data-testid="fork-open"
            >
              Open “{title.trim()}”
            </Button>
          </>
        )}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------- bring to my world

function placeFor(ctx: WorldCtx): { position: [number, number, number]; yawDeg: number; how: string } {
  const spots = ctx.view.targets().filter((t) => t.kind === "spot");
  const spot = spots[spots.length - 1];
  if (spot && spot.kind === "spot") return { position: [spot.point[0], spot.point[1], spot.point[2]], yawDeg: spot.facingDeg ?? 0, how: `the spot you marked (${spot.label})` };
  const pose = ctx.view.debugState().pose;
  const p = pose?.position ?? [0, 0, 0];
  const yaw = pose?.yawDeg ?? 0;
  const r = (yaw * Math.PI) / 180;
  return { position: [p[0] + Math.sin(r) * 8, p[1], p[2] + Math.cos(r) * 8], yawDeg: yaw, how: "about 8 m in front of you" };
}

/** Where "Bring to my world" takes things from: a world you can open, or a published game. */
type ImportFrom = { kind: "world"; worldId: string; title: string } | { kind: "release"; releaseId: string; title: string; creatorName: string };

function ImportDialog({ ctx, net, onClose }: { ctx: WorldCtx; net: NetSession; onClose: () => void }) {
  const here = ctx.session.world.worldState;
  const [worlds, setWorlds] = useState<WorldSummary[] | null>(null);
  const [releases, setReleases] = useState<ReleaseSource[] | null>(null);
  const [source, setSource] = useState<ImportFrom | null>(null);
  const [sourceState, setSourceState] = useState<{ state: WorldState; revision: number; branchId: string | null; canImport: boolean } | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<ImportDto | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [place, setPlace] = useState(() => placeFor(ctx));
  const previewRef = useRef<ImportDto | null>(null);
  previewRef.current = preview;

  useEffect(() => {
    branchingApi
      .listWorlds()
      .then((list) => setWorlds(list.filter((w) => w.worldId !== here.worldId)))
      .catch((e) => {
        setWorlds([]);
        setError(branchingErrorCopy(e, "Loading your worlds"));
      });
    // Published games: either list failing just leaves it out (the worlds list still works).
    let live = true;
    void Promise.all([branchingApi.myReleases().catch(() => [] as ReleaseDto[]), branchingApi.gallery(null, 20).then((g) => g.cards as GalleryCardDto[]).catch(() => [] as GalleryCardDto[])]).then(([mine, gallery]) => {
      if (live) setReleases(releaseSources(mine, gallery));
    });
    return () => {
      live = false;
    };
  }, [here.worldId]);

  // Ghosts in the live world while previewing; cleared on close (and the held preview released).
  useEffect(
    () => () => {
      ctx.view.setPreview([]);
      const p = previewRef.current;
      if (p && p.status === "preview") void branchingApi.rejectImport(here.worldId, p.importId).catch(() => undefined);
    },
    [ctx.view, here.worldId],
  );

  const pick = async (from: ImportFrom) => {
    setSource(from);
    setSourceState(null);
    setPicked(new Set());
    setPreview(null);
    ctx.view.setPreview([]);
    setBusy("source");
    setError(null);
    try {
      if (from.kind === "world") {
        const d = await branchingApi.world(from.worldId);
        const b = d.branches.find((x) => x.branchId === d.world.defaultBranchId) ?? d.branches[0];
        if (!b) throw new Error("no branch");
        const snap = await branchingApi.revisionState(from.worldId, b.branchId, b.headRevision);
        setSourceState({ state: snap.state, revision: b.headRevision, branchId: b.branchId, canImport: true });
      } else {
        // The published (scrubbed) copy, read-only; `canImport` says whether its creator allows it.
        const r = await branchingApi.releaseState(from.releaseId);
        setSourceState({ state: r.state as WorldState, revision: r.revision, branchId: null, canImport: r.canImport });
      }
    } catch (e) {
      setError(branchingErrorCopy(e, from.kind === "world" ? "Opening that world" : "Opening that game"));
    } finally {
      setBusy(null);
    }
  };

  const roots = useMemo(() => (sourceState?.canImport ? importableRoots(sourceState.state) : []), [sourceState]);

  const doPreview = async () => {
    if (!source || !sourceState || !sourceState.canImport || picked.size === 0) return;
    setBusy("preview");
    setError(null);
    const at = placeFor(ctx);
    setPlace(at);
    try {
      if (preview?.status === "preview") await branchingApi.rejectImport(here.worldId, preview.importId).catch(() => undefined);
      const dto = await branchingApi.importInto(here.worldId, {
        source: source.kind === "release" ? { releaseId: source.releaseId } : { worldId: source.worldId, ...(sourceState.branchId ? { branchId: sourceState.branchId } : {}), revision: sourceState.revision },
        entityIds: [...picked].slice(0, 64),
        target: { position: at.position, yawDeg: at.yawDeg },
        mode: "preview",
        branchId: here.branchId,
      });
      setPreview(dto);
      ctx.view.setPreview((dto.preview as Entity[]) ?? []);
    } catch (e) {
      setError(branchingErrorCopy(e, "Previewing"));
    } finally {
      setBusy(null);
    }
  };

  const apply = async () => {
    if (!preview) return;
    setBusy("apply");
    setError(null);
    try {
      const dto = await branchingApi.applyImport(here.worldId, preview.importId);
      // rootIds may be source ids (mapped through idMap) or already the new ids here: keep both.
      const ids = [...new Set([...dto.rootIds, ...dto.entityIds].flatMap((id) => [id, dto.idMap[id]]).filter((x): x is string => !!x))];
      // Credit at once; the server's per-entity list (GET /imports) replaces this on the next load.
      rememberAttribution(here.worldId, ids, { importId: dto.importId, title: dto.source.title, importedBy: null, sourceWorldId: dto.source.worldId ?? null, sourceReleaseId: dto.source.releaseId ?? null, at: Date.now() });
      ctx.view.setPreview([]);
      setPreview(null);
      onClose();
      const text = `Brought ${dto.rootIds.length === 1 ? "it" : `${dto.rootIds.length} things`} from “${dto.source.title}”${dto.source.creatorName ? ` by ${dto.source.creatorName}` : ""}.`;
      toast(text, { label: "Undo", run: () => void branchingApi.revertImport(here.worldId, dto.importId).then(() => toast("Removed what you brought in.")).catch((e) => toast(branchingErrorCopy(e, "Undoing"))) }, 8000);
      announce(text);
    } catch (e) {
      setError(branchingErrorCopy(e, "Bringing it over"));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog title="Bring to my world" onClose={onClose} wide testId="import-dialog">
      {!source && (
        <>
          <p className="dialog__text">Pick a world you can open (a fork, or one of yours) or a published game that allows remixing, then the things to bring here. Their creator is credited.</p>
          {worlds === null && <p className="skeleton bp-skel-line" aria-busy="true" />}
          {worlds && worlds.length === 0 && !error && !releases?.length && <p className="empty">No other worlds to bring things from yet. Fork this one or make a new world first.</p>}
          {worlds && worlds.length > 0 && <h3 className="field__label">Your worlds</h3>}
          <ul className="bp-pick-list" aria-label="Worlds">
            {worlds?.map((w) => (
              <li key={w.worldId}>
                <button type="button" className="bp-pick-item" onClick={() => void pick({ kind: "world", worldId: w.worldId, title: w.title })} data-testid="import-source" data-world-id={w.worldId}>
                  <strong>{w.title}</strong>
                  <span className="bp-fine">
                    {w.ownerName} · {w.role} · version {w.headRevision}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {releases && releases.length > 0 && (
            <>
              <h3 className="field__label">Published games</h3>
              <ul className="bp-pick-list" aria-label="Published games">
                {releases.map((r) => (
                  <li key={r.releaseId}>
                    <button type="button" className="bp-pick-item" onClick={() => void pick({ kind: "release", releaseId: r.releaseId, title: r.title, creatorName: r.creatorName })} data-testid="import-release" data-release-id={r.releaseId}>
                      <strong>{r.title}</strong>
                      <span className="bp-fine">
                        by {r.creatorName}
                        {r.mine ? " · yours" : ""} · published
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
      {source && (
        <>
          <p className="dialog__text">
            From <strong>{source.title}</strong>
            {source.kind === "release" && <span className="bp-fine"> (published game by {source.creatorName})</span>}{" "}
            <button
              type="button"
              className="linkish"
              onClick={() => {
                setSource(null);
                setPreview(null);
                ctx.view.setPreview([]);
              }}
            >
              Pick another world
            </button>
          </p>
          {busy === "source" && <p className="skeleton bp-skel-line" aria-busy="true" />}
          {sourceState && !sourceState.canImport && (
            <p className="empty" data-testid="import-not-allowed">
              Its creator hasn't allowed remixing, so nothing can be brought out of this game. You can still play it.
            </p>
          )}
          {sourceState?.canImport && roots.length === 0 && <p className="empty">{source.kind === "release" ? "That game" : "That world"} has nothing to bring over yet.</p>}
          {roots.length > 0 && (
            <fieldset className="bp-checks">
              <legend className="field__label">Things to bring ({picked.size} picked)</legend>
              {roots.map((r) => (
                <label key={r.id} className="bp-check" data-testid="import-item" data-entity-id={r.id}>
                  <input
                    type="checkbox"
                    checked={picked.has(r.id)}
                    disabled={!picked.has(r.id) && picked.size >= 64}
                    onChange={(e) =>
                      setPicked((s) => {
                        const n = new Set(s);
                        if (e.target.checked) n.add(r.id);
                        else n.delete(r.id);
                        return n;
                      })
                    }
                  />
                  <span>{r.name}</span>
                  <span className="bp-fine">
                    {r.type}
                    {r.parts ? ` · ${r.parts} parts` : ""}
                  </span>
                </label>
              ))}
            </fieldset>
          )}
          <p className="bp-fine" data-testid="import-where">
            Where: {place.how}. To choose a place, close this, press 2 (Mark a spot), click the ground, then open Bring to my world again.
          </p>
          {preview && (
            <p className={cx("note", "bp-import-result")} data-testid="import-preview-result">
              <Icon.Eye size={14} /> Shown as a ghost where it will land. {preview.placement.clear ? "The spot is clear." : `It overlaps ${preview.placement.overlaps.length} thing${preview.placement.overlaps.length === 1 ? "" : "s"} here.`} {preview.budgets.entities} pieces.
            </p>
          )}
        </>
      )}
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      <div className="dialog__actions">
        <Button onClick={onClose}>Cancel</Button>
        {source && (
          <Button busy={busy === "preview"} disabled={picked.size === 0 || !!busy} onClick={() => void doPreview()} data-testid="import-preview">
            {preview ? "Preview again" : "Preview here"}
          </Button>
        )}
        {source && (
          <Button variant="primary" busy={busy === "apply"} disabled={!preview || !!busy} onClick={() => void apply()} data-testid="import-apply">
            Bring it here
          </Button>
        )}
      </div>
    </Dialog>
  );
}

/** Import credit of the selected thing, from the server's per-entity import list. */
function AttributionChip({ ctx, net }: { ctx: WorldCtx; net: NetSession }) {
  const sel = useStore(ctx.store, (s) => s.selection);
  const credits = useStore(attributionStore);
  const revision = useStore(net.world.saved, (s) => s.revision);
  const state = ctx.session.world.worldState;
  const { worldId, branchId } = state;
  const single = sel.length === 1;
  const selId = single ? sel[0]! : null;
  useEffect(() => {
    // Load once per world, then again when something is selected and the world moved on.
    if (!single && credits[worldId]) return;
    if (!creditsStale(worldId, branchId, revision)) return;
    let live = true;
    branchingApi
      .worldImports(worldId, branchId)
      .then((r) => live && setCredits(worldId, branchId, revision, creditsFromServer(r.imports)))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [worldId, branchId, revision, single, selId, credits]);
  if (!single) return null;
  const a = attributionFor(credits[worldId]?.byEntity ?? {}, state, sel[0]!);
  if (!a) return null;
  return (
    <div className="bp-attr glass-strong" role="note" data-testid="import-attribution">
      <Icon.Share size={14} /> {a.title ? `From “${a.title}”` : "Brought in from another world"}
      {a.importedBy ? ` · brought in by ${a.importedBy}` : ""}
    </div>
  );
}

// ---------------------------------------------------------------------------------- high cost

function HighCostDialog({ ctx }: { ctx: WorldCtx }) {
  const ask = useStore(highCostStore);
  if (!ask) return null;
  const e = ask.estimate;
  const fixture = ctx.config?.provenance.ai.fixture === true;
  const n = e.alternatives ?? null;
  return (
    <Dialog title="This one is bigger than usual" onClose={() => ask.resolve(false)} testId="high-cost-dialog">
      <p className="dialog__text">{n ? `“${ask.what}” makes ${n} options at once so you can pick one.` : e.generations === 1 ? `“${ask.what}” needs a costly generation, more than a normal request.` : `“${ask.what}” needs more generation than a normal request (${e.generations} generations).`}</p>
      <dl className="bp-estimate" data-testid="high-cost-estimate">
        <div>
          <dt>Estimated cost</dt>
          <dd>about ${e.estimatedUsd.toFixed(2)}</dd>
        </div>
      </dl>
      {fixture && (
        <p className="note">
          <Badge kind="fixture">Fixture AI</Badge> This server runs scripted fixtures, so nothing is billed. The estimate shows what a live model would cost.
        </p>
      )}
      <div className="dialog__actions">
        <Button data-autofocus onClick={() => ask.resolve(false)} data-testid="high-cost-cancel">
          Not now
        </Button>
        <Button variant="primary" onClick={() => ask.resolve(true)} data-testid="high-cost-confirm">
          Go ahead
        </Button>
      </div>
    </Dialog>
  );
}

// -------------------------------------------------------------------------------- alternatives

function unionOf(state: WorldState, ids: readonly string[]): { min: number[]; max: number[] } | null {
  let out: { min: number[]; max: number[] } | null = null;
  for (const id of ids) {
    if (state.entities[id]?.parent && ids.includes(state.entities[id]!.parent!)) continue;
    try {
      const b = worldBounds(state, id);
      out = out ? { min: out.min.map((v, i) => Math.min(v, b.min[i]!)), max: out.max.map((v, i) => Math.max(v, b.max[i]!)) } : { min: [...b.min], max: [...b.max] };
    } catch {
      /* skip */
    }
  }
  return out;
}

// Pictures and traits per variant (`setId:index`), taken once per session: an alternative's own
// pieces staged in the live view and framed at 1.6 x their bounding radius.
const variantCache = new Map<string, { preview: AlternativePreview | null; traits: VariantTraits | null; picture: string | null }>();

async function loadVariant(net: NetSession, setId: string, index: number): Promise<AlternativePreview> {
  const p = await branchingApi.alternativePreview(setId, index);
  // The variant's own models and collision come from the alternatives asset route.
  await Promise.all(
    p.assets.map(async (hash) => {
      if (net.recipes.model(hash) || net.assets.collision.has(hash)) return;
      const bytes = await branchingApi.alternativeAsset(`${p.assetUrl}${encodeURIComponent(hash)}`);
      if (!bytes) return;
      try {
        net.assets.collision.set(hash, decodeCollisionMesh(bytes));
      } catch {
        net.recipes.registerModel(hash, bytes);
      }
    }),
  );
  return p;
}

/** Fills `variantCache` for the ready variants of a set, one at a time; bumps a counter as it goes. */
function useVariantPictures(ctx: WorldCtx, net: NetSession, set: AlternativeSetDto | null): number {
  const [version, setVersion] = useState(0);
  const readyKey = set ? set.variants.filter((v) => v.status === "ready").map((v) => v.index).join(",") : "";
  useEffect(() => {
    if (!set) return;
    let live = true;
    void (async () => {
      for (const v of set.variants) {
        if (!live) return;
        const key = `${set.setId}:${v.index}`;
        if (v.status !== "ready" || variantCache.has(key)) continue;
        variantCache.set(key, { preview: null, traits: null, picture: null });
        try {
          const p = await loadVariant(net, set.setId, v.index);
          const ids = variantEntityIds(p.state, ctx.session.world.worldState);
          const traits = variantTraits(p.state, ids, styleOf(v));
          variantCache.set(key, { preview: p, traits, picture: null });
          if (live) setVersion((x) => x + 1);
          const focus = unionOf(p.state, ids);
          const extra = ids.map((id) => p.state.entities[id]).filter((e): e is Entity => !!e);
          const shot = focus && extra.length ? await ctx.view.captureCover({ width: 384, height: 240, focus, fit: 1.6, minRadius: 2, elevationDeg: 28, extraEntities: extra }) : null;
          if (shot) variantCache.set(key, { preview: p, traits, picture: URL.createObjectURL(shot.blob) });
        } catch {
          /* keep the server's thumbnail (or the letter) */
        }
        if (live) setVersion((x) => x + 1);
      }
    })();
    return () => {
      live = false;
    };
  }, [set?.setId, readyKey]); // eslint-disable-line react-hooks/exhaustive-deps
  return version;
}

function AlternativesTray({ ctx, net, canEdit }: { ctx: WorldCtx; net: NetSession; canEdit: boolean }) {
  const worldId = ctx.session.world.worldState.worldId;
  const [sets, setSets] = useState<AlternativeSetDto[]>([]);
  const [focus, setFocus] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const scene = useStore(branchingStore(net), (s) => s.scene);

  const refresh = useCallback(async () => {
    try {
      setSets(await branchingApi.alternativeSets(worldId));
    } catch {
      /* the tray just stays as it was */
    }
  }, [worldId]);

  useEffect(() => {
    void refresh();
    let t: ReturnType<typeof setTimeout> | null = null;
    const off = net.onRoomMessage((type) => {
      if (!type.startsWith("job.")) return;
      if (t) clearTimeout(t);
      t = setTimeout(() => void refresh(), 600);
    });
    return () => {
      off();
      if (t) clearTimeout(t);
    };
  }, [net, refresh]);

  const open = useMemo(() => openSets(sets).filter((s) => !hidden.has(s.setId)), [sets, hidden]);
  const set = open[0] ?? null;
  const running = set?.status === "running";
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void refresh(), 2500);
    return () => clearInterval(t);
  }, [running, refresh]);

  useEffect(() => {
    if (!set) return;
    const firstReady = set.variants.find((v) => v.status === "ready");
    setFocus((f) => (set.variants[f]?.status === "ready" ? f : (firstReady?.index ?? 0)));
  }, [set?.setId, set?.variants.map((v) => v.status).join()]); // eslint-disable-line react-hooks/exhaustive-deps

  const pictures = useVariantPictures(ctx, net, set);
  const names = useMemo(() => {
    if (!set) return [];
    // Style alone is known straight away; heights and colours once each preview has loaded.
    const traits = set.variants.map((v) => variantCache.get(`${set.setId}:${v.index}`)?.traits ?? (styleOf(v) ? { height: 0, footprint: 0, colour: null, roof: false, style: styleOf(v) } : null));
    return differenceNames(traits);
  }, [set, pictures]);

  if (!set) return null;
  const tiles = set.variants.map((v, i) => {
    const t = tileOf(v, names[i] ?? "");
    const pic = variantCache.get(`${set.setId}:${v.index}`)?.picture;
    return pic ? { ...t, thumbnail: pic } : t;
  });
  const prog = setProgress(set);
  const cur = tiles.find((t) => t.index === focus) ?? tiles[0]!;

  const previewing = scene?.kind === "alternative" ? scene : null;

  const preview = async (index: number) => {
    const tile = tiles.find((t) => t.index === index)!;
    setBusy(`preview-${index}`);
    try {
      const p = variantCache.get(`${set.setId}:${index}`)?.preview ?? (await loadVariant(net, set.setId, index));
      const ids = variantEntityIds(p.state, ctx.session.world.worldState);
      showScene(net, {
        kind: "alternative",
        title: `Previewing option ${tile.letter}${tile.name ? `: ${tile.name}` : ""}`,
        detail: "Only you see this. The world doesn't change until you choose one.",
        state: p.state,
        focus: unionOf(p.state, ids) ?? { min: set.target.position.map((v) => v - 6), max: set.target.position.map((v) => v + 6) },
        highlight: { added: ids, changed: [] },
        actions: canEdit ? (
          <Button size="sm" onClick={() => void choose(index)} data-testid="scene-choose">
            Choose this one
          </Button>
        ) : undefined,
      });
    } catch (e) {
      toast(branchingErrorCopy(e, "Previewing"));
    } finally {
      setBusy(null);
    }
  };

  const choose = async (index: number) => {
    const tile = tiles.find((t) => t.index === index)!;
    setBusy("choose");
    try {
      const res = await branchingApi.chooseAlternative(set.setId, index);
      showScene(net, null);
      setSets((list) => list.map((s) => (s.setId === res.setId ? res : s)));
      const text = `Added option ${tile.letter}${tile.name ? ` (${tile.name})` : ""}. The others were discarded.`;
      toast(text, undefined, 6000);
      announce(text);
      void refresh();
    } catch (e) {
      toast(branchingErrorCopy(e, "Choosing"));
    } finally {
      setBusy(null);
    }
  };

  const discard = async () => {
    setBusy("discard");
    try {
      await branchingApi.discardAlternatives(set.setId);
      showScene(net, null);
      toast("Discarded all the options. Nothing was added.");
      void refresh();
    } catch (e) {
      toast(branchingErrorCopy(e, "Discarding"));
    } finally {
      setBusy(null);
    }
  };

  const keys = (e: ReactKeyboardEvent) => {
    const i = tiles.findIndex((t) => t.index === focus);
    if (e.key === "ArrowRight") setFocus(tiles[(i + 1) % tiles.length]!.index);
    else if (e.key === "ArrowLeft") setFocus(tiles[(i - 1 + tiles.length) % tiles.length]!.index);
    else if (/^[1-4]$/.test(e.key) && tiles[Number(e.key) - 1]) setFocus(tiles[Number(e.key) - 1]!.index);
    else return;
    e.preventDefault();
  };

  return (
    <section className={cx("alts", "glass-strong", "bp-alts", previewing && "is-previewing")} aria-label="Options" data-testid="alternatives" data-set-id={set.setId} data-status={set.status}>
      <header className="bp-alts__head">
        <h3 className="alts__title">{altHeader(tiles.length, set.kind)}</h3>
        <span className="bp-fine" data-testid="alternatives-provider">
          <Badge kind={set.provider === "archil" ? "cloud" : "local"}>{set.provider === "archil" ? "Archil" : "Local"}</Badge>
          {running ? ` ${prog.ready} of ${prog.total} ready` : ""}
        </span>
        <button type="button" className="bp-alts__hide linkish" onClick={() => setHidden((h) => new Set(h).add(set.setId))} aria-label="Hide options for now">
          Hide
        </button>
      </header>
      <div role="radiogroup" aria-label="Options" className="alts__tiles" onKeyDown={keys}>
        {tiles.map((t) => (
          <button
            key={t.index}
            type="button"
            role="radio"
            aria-checked={focus === t.index}
            tabIndex={focus === t.index ? 0 : -1}
            className={cx("alt", focus === t.index && "is-on", t.state !== "ready" && `alt--${t.state}`)}
            onClick={() => setFocus(t.index)}
            onDoubleClick={() => t.state === "ready" && void preview(t.index)}
            data-testid="alternative-card"
            data-index={t.index}
            data-state={t.state}
          >
            {t.thumbnail ? <img className="alt__thumb bp-alt-img" src={t.thumbnail} alt="" /> : <span className="alt__thumb bp-alt-none" aria-hidden="true">{t.letter}</span>}
            <span className="alt__letter">{t.letter}</span>
            {t.state === "ready" ? t.name && <span className="alt__name">{t.name}</span> : <span className="alt__name">{t.fact}</span>}
          </button>
        ))}
      </div>
      <div className="alts__actions">
        <Button size="sm" busy={busy === `preview-${cur.index}`} disabled={cur.state !== "ready" || !!busy} onClick={() => void preview(cur.index)} data-testid="alternative-preview">
          <Icon.Eye size={14} /> Preview {cur.letter}
        </Button>
        {canEdit && (
          <Button size="sm" variant="primary" busy={busy === "choose"} disabled={cur.state !== "ready" || set.status !== "ready" || !!busy} onClick={() => void choose(cur.index)} data-testid="alternative-choose">
            Choose {cur.letter}
          </Button>
        )}
        {canEdit && (
          <Button size="sm" variant="quiet" busy={busy === "discard"} disabled={!!busy} onClick={() => void discard()} data-testid="alternatives-discard">
            Discard all
          </Button>
        )}
      </div>
    </section>
  );
}

// --------------------------------------------------------------------------------- passive tab

/**
 * "This world is open in another tab" (server notice `openedElsewhere`; cleared by `seatActive`).
 * The gameplay layer (src/play) shows its own banner for the same notice; this one only appears
 * when that one isn't on screen, so there is never two.
 */
function PassiveTabBanner({ net }: { net: NetSession }) {
  const [passive, setPassive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [otherShown, setOtherShown] = useState(false);
  useEffect(
    () =>
      net.onRoomMessage((type, payload) => {
        if (type !== "server.notice") return;
        const code = (payload as { code?: string } | null)?.code;
        if (code === "openedElsewhere") setPassive(true);
        else if (code === "seatActive") setPassive(false);
      }),
    [net],
  );
  useEffect(() => {
    if (!passive) return;
    const check = () => setOtherShown(!!document.querySelector('[data-testid="passive-banner"]'));
    check();
    const t = setInterval(check, 500);
    return () => clearInterval(t);
  }, [passive]);
  if (!passive || otherShown) return null;
  return (
    <div className="bp-passive glass-strong" role="status" data-testid="branching-passive-banner">
      <span>This world is open in another tab. This one is only watching.</span>
      <Button
        size="sm"
        variant="primary"
        busy={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await net.conn.takeOver();
            setPassive(false);
          } catch {
            toast("Couldn't take control from the other tab. Try again.");
          } finally {
            setBusy(false);
          }
        }}
      >
        Take control here
      </Button>
    </div>
  );
}
