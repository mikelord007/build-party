/**
 * Routes. The 3D engine (playcanvas) is only reachable through lazy imports, so Home stays light.
 *   /                Home
 *   /sandbox         Offline single-player sandbox (internal dev route; join card first)
 *   /w/:id           World entry (no server yet: explains and offers the local sandbox)
 *   /join/:code      Invite redemption via the API client (mock offline)
 *   /dev/components  Static component gallery with fixtures
 */
import { Component, type ReactNode, Suspense, lazy, useEffect } from "react";
import { match, useLocation } from "./lib/router";
import { Announcer } from "./lib/announcer";
import { Toaster } from "./ui/primitives";
import { Home } from "./routes/Home";
import { NotFound } from "./routes/NotFound";

const SandboxRoute = lazy(() => import("./routes/SandboxRoute"));
const WorldEntry = lazy(() => import("./routes/WorldEntry"));
const DevComponents = lazy(() => import("./routes/DevComponents"));

class Boundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  override render() {
    if (this.state.error)
      return (
        <main className="center-page" data-surface="paper">
          <div className="card">
            <img src="/brand/logo-light.svg" alt="Build Party" height={56} />
            <h1 className="card__title">Something broke on this page</h1>
            <p className="muted">Reloading usually fixes it. Your worlds are not affected.</p>
            <button className="btn btn--primary btn--lg" type="button" onClick={() => window.location.reload()}>
              Reload
            </button>
          </div>
        </main>
      );
    return this.props.children;
  }
}

function useTitle(path: string) {
  useEffect(() => {
    document.title = path === "/" ? "Build Party" : path.startsWith("/dev") ? "Components · Build Party" : "Build Party";
  }, [path]);
}

export function App() {
  const { path } = useLocation();
  useTitle(path);
  let page: ReactNode;
  let m: Record<string, string> | null;
  if (path === "/") page = <Home />;
  else if (path === "/sandbox") page = <SandboxRoute />;
  else if ((m = match("/w/:id", path))) page = <WorldEntry worldId={m.id!} />;
  else if ((m = match("/join/:code", path))) page = <WorldEntry inviteCode={m.code!} />;
  else if (path === "/dev/components") page = <DevComponents />;
  else page = <NotFound />;
  return (
    <Boundary>
      <Suspense fallback={<div className="route-fallback" aria-busy="true" />}>{page}</Suspense>
      <Announcer />
      <Toaster />
    </Boundary>
  );
}
