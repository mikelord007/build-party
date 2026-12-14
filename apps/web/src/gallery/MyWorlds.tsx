/**
 * Home "Your worlds" (spec 1.1 item 3, replaces the old "Jump back in" list): the worlds this person
 * can open on the server (GET /api/worlds), a "Published" mark for worlds with a live release
 * (GET /api/me/releases), the world's cover picture and who is in it now (`thumbnail`,
 * `currentPlayers` from GET /api/worlds), plus the local sandbox tile when this device has used it. Does not create a
 * session: with no session and no sandbox the section is omitted (spec 1.3 first visit).
 */
import { Suspense, lazy, useEffect, useState } from "react";
import type { ReleaseDto } from "@buildparty/protocol";
import type { WorldSummary } from "../branching/api";
import { Link } from "../lib/router";
import { loadRecent, relativeTime } from "../lib/time";
import { Badge } from "../ui/primitives";
import { publishedWorlds } from "./model";
import { Cover, loadApiClient, loadBranching } from "./shared";
import type { ApiClient } from "../lib/api";
import { TileMenu } from "./TileMenu";

const RenameWorldDialog = lazy(() =>
  import("./WorldManage").then((m) => ({ default: m.RenameWorldDialog })),
);
const DeleteWorldDialog = lazy(() =>
  import("./WorldManage").then((m) => ({ default: m.DeleteWorldDialog })),
);

interface Tile {
  id: string;
  title: string;
  at: number;
  meta: string;
  href: string;
  revision: number | null;
  /** The world's latest picture, when the server lists one. */
  cover: string | null;
  published: ReleaseDto["visibility"] | null;
  /** People in the world's live room right now (0 = nobody / unknown). */
  players: number;
  local: boolean;
  /** This person owns it: the tile gets a Rename / Delete menu. */
  owner: boolean;
}

type State =
  | { kind: "loading" }
  | { kind: "none" }
  | { kind: "ready"; tiles: Tile[]; signedIn: boolean };

const VIS_WORD = {
  public: "Published",
  link: "Published, link only",
  private: "Published, private",
} as const;

function toTiles(
  worlds: WorldSummary[],
  published: Map<string, ReleaseDto["visibility"]>,
): Tile[] {
  const server: Tile[] = worlds.map((w) => ({
    id: w.worldId,
    title: w.title,
    at: Date.parse(w.lastOpenedAt ?? w.updatedAt),
    meta: w.role === "owner" ? "Yours" : `By ${w.ownerName}`,
    href: `/w/${encodeURIComponent(w.worldId)}`,
    revision: w.headRevision,
    cover: w.thumbnail?.url ?? null,
    published: published.get(w.worldId) ?? null,
    players:
      typeof w.currentPlayers === "number" && w.currentPlayers > 0
        ? w.currentPlayers
        : 0,
    local: false,
    owner: w.role === "owner",
  }));
  const sandbox: Tile[] = loadRecent()
    .filter((w) => w.id === "wld_sandbox")
    .map((w) => ({
      id: w.id,
      title: w.title,
      at: w.editedAt,
      meta: "Local sandbox",
      href: "/sandbox",
      revision: null,
      cover: null,
      published: null,
      players: 0,
      local: true,
      owner: false,
    }));
  return [...server, ...sandbox].sort(
    (a, b) =>
      (Number.isFinite(b.at) ? b.at : 0) - (Number.isFinite(a.at) ? a.at : 0),
  );
}

export function MyWorlds() {
  const [s, setS] = useState<State>({ kind: "loading" });
  const [manage, setManage] = useState<{
    kind: "rename" | "delete";
    tile: Tile;
    api: ApiClient;
  } | null>(null);
  const openManage = (kind: "rename" | "delete", tile: Tile) => {
    void loadApiClient().then(({ api }) => setManage({ kind, tile, api }));
  };
  const patchTiles = (f: (tiles: Tile[]) => Tile[]) =>
    setS((st) => (st.kind === "ready" ? { ...st, tiles: f(st.tiles) } : st));
  useEffect(() => {
    let live = true;
    (async () => {
      const [{ api }, { branchingApi }] = await Promise.all([
        loadApiClient(),
        loadBranching(),
      ]);
      const session = await api.session().catch(() => null);
      if (!session) return { tiles: toTiles([], new Map()), signedIn: false };
      const [worlds, releases] = await Promise.all([
        branchingApi.listWorlds(),
        branchingApi.myReleases().catch(() => [] as ReleaseDto[]),
      ]);
      return {
        tiles: toTiles(worlds, publishedWorlds(releases)),
        signedIn: true,
      };
    })().then(
      (r) =>
        live &&
        setS(
          r.tiles.length || r.signedIn
            ? { kind: "ready", ...r }
            : { kind: "none" },
        ),
      () => {
        if (!live) return;
        const tiles = toTiles([], new Map());
        setS(
          tiles.length
            ? { kind: "ready", tiles, signedIn: false }
            : { kind: "none" },
        );
      },
    );
    return () => {
      live = false;
    };
  }, []);

  if (s.kind === "none") return null;
  return (
    <section
      id="recent"
      className="home__section"
      aria-labelledby="recent-title"
      aria-busy={s.kind === "loading" || undefined}
      data-testid="my-worlds"
    >
      <div className="section-head">
        <h2 id="recent-title">Your worlds</h2>
      </div>
      {s.kind === "loading" && (
        <ul className="tiles" aria-label="Loading your worlds">
          {[0, 1, 2, 3].map((i) => (
            <li
              key={i}
              className="skeleton gal-skeleton gal-skeleton--tile"
              aria-hidden="true"
            />
          ))}
        </ul>
      )}
      {s.kind === "ready" && s.tiles.length === 0 && (
        <div className="empty">
          <p>No worlds yet. Describe one above, or Start Empty.</p>
        </div>
      )}
      {s.kind === "ready" && s.tiles.length > 0 && (
        <ul className="tiles">
          {s.tiles.slice(0, 12).map((w) => {
            const opened = Number.isFinite(w.at) ? relativeTime(w.at) : null;
            const label = [
              w.title,
              w.players > 0 ? `${w.players} in it now` : null,
              opened ? `opened ${opened}` : null,
              w.meta,
              w.published ? VIS_WORD[w.published] : null,
            ]
              .filter(Boolean)
              .join(", ");
            return (
              <li key={w.id} className={w.owner ? "tile-wrap" : undefined}>
                <Link
                  className="tile gal-tile"
                  href={w.href}
                  aria-label={label}
                  data-testid="my-world"
                  data-world-id={w.id}
                >
                  <span className="gal-tile__thumb">
                    <Cover seed={w.id} title={w.title} url={w.cover} />
                    {w.published && (
                      <span className="live-badge gal-tile__pub">
                        {VIS_WORD[w.published]}
                      </span>
                    )}
                    {w.players > 0 && (
                      <span
                        className="live-badge gal-tile__live"
                        data-testid="my-world-players"
                      >
                        <span className="live-dot" /> {w.players} in it now
                      </span>
                    )}
                  </span>
                  <span className="tile__title">{w.title}</span>
                  {opened && (
                    <span className="tile__meta">Opened {opened}</span>
                  )}
                  <span className="tile__meta">
                    {w.meta}
                    {w.revision !== null && w.revision > 0 && (
                      <> · Version {w.revision}</>
                    )}
                    {w.local && (
                      <>
                        {" "}
                        <Badge kind="local">Local</Badge>
                      </>
                    )}
                  </span>
                </Link>
                {w.owner && (
                  <TileMenu
                    title={w.title}
                    onRename={() => openManage("rename", w)}
                    onDelete={() => openManage("delete", w)}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
      <Suspense fallback={null}>
        {manage?.kind === "rename" && (
          <RenameWorldDialog
            api={manage.api}
            worldId={manage.tile.id}
            title={manage.tile.title}
            onClose={() => setManage(null)}
            onRenamed={(title) =>
              patchTiles((tiles) =>
                tiles.map((t) =>
                  t.id === manage.tile.id ? { ...t, title } : t,
                ),
              )
            }
          />
        )}
        {manage?.kind === "delete" && (
          <DeleteWorldDialog
            api={manage.api}
            worldId={manage.tile.id}
            title={manage.tile.title}
            onClose={() => setManage(null)}
            onDeleted={() => {
              patchTiles((tiles) =>
                tiles.filter((t) => t.id !== manage.tile.id),
              );
              setManage(null);
            }}
          />
        )}
      </Suspense>
    </section>
  );
}

export default MyWorlds;
