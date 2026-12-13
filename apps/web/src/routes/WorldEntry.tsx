/**
 * /w/:id and /join/:code. Invites are redeemed through the ApiClient (mock offline: only tokens
 * starting "local" exist). Real worlds need apps/server, so a world id that isn't the local
 * sandbox gets an honest card instead of a fake world.
 */
import { useEffect, useState } from "react";
import type { Role } from "@buildparty/protocol";
import { api, apiIsLocal } from "../lib/apiClient";
import { ApiError, errorCopy } from "../lib/api";
import { navigate } from "../lib/router";
import { personStore } from "../lib/identity";
import { useStore } from "../lib/store";
import { Button } from "../ui/primitives";
import { EntryError, JoinCard } from "./JoinCard";

type State = { kind: "loading" } | { kind: "invite"; worldId: string; role: Role } | { kind: "gone" } | { kind: "offline-world" } | { kind: "error"; message: string };

export default function WorldEntry({ worldId, inviteCode }: { worldId?: string; inviteCode?: string }) {
  const person = useStore(personStore);
  const [state, setState] = useState<State>({ kind: "loading" });
  useEffect(() => {
    let live = true;
    if (worldId === "wld_sandbox") {
      navigate("/sandbox", { replace: true });
      return;
    }
    if (worldId) {
      setState(apiIsLocal ? { kind: "offline-world" } : { kind: "error", message: "Joining live worlds isn't wired to the room yet." });
      return;
    }
    api.redeemInvite(inviteCode ?? "").then(
      (r) => live && setState({ kind: "invite", worldId: r.worldId, role: r.role }),
      (e) => live && setState(e instanceof ApiError && e.kind === "notFound" ? { kind: "gone" } : { kind: "error", message: errorCopy(e) }),
    );
    return () => {
      live = false;
    };
  }, [worldId, inviteCode]);

  return (
    <main className="join-page">
      <div className="join-page__backdrop" aria-hidden="true" />
      {state.kind === "loading" && <div className="route-fallback" aria-busy="true" />}
      {state.kind === "gone" && <EntryError title="This world isn't here any more" line="The link may be old, or the owner removed it." />}
      {state.kind === "error" && <EntryError title="We couldn't open this world" line={state.message} />}
      {state.kind === "offline-world" && (
        <div className="join-card" data-surface="paper" data-testid="entry-offline">
          <img className="join-card__logo" src="/brand/logo-light.svg" alt="Build Party" height={56} />
          <h1 className="join-card__world">This world lives on the server</h1>
          <p className="muted">Shared worlds need the Build Party server, which isn't connected here. You can try everything in the local sandbox.</p>
          <div className="row">
            <Button variant="primary" size="lg" onClick={() => navigate("/sandbox")}>
              Open the local sandbox
            </Button>
            <Button onClick={() => navigate("/")}>Go to Home</Button>
          </div>
        </div>
      )}
      {state.kind === "invite" && (
        <JoinCard
          worldName="Sandbox island"
          ownerName="The sandbox"
          role={state.role}
          here={[]}
          initialName={person.name}
          initialLook={person.look}
          local
          note={<p className="note">This invite was redeemed by the local mock API. You'll enter the single-player sandbox.</p>}
          onJoin={({ name, look }) => {
            personStore.set((p) => ({ ...p, name, look, role: state.role }));
            sessionStorage.setItem("bp.sandbox.joined", "1");
            navigate("/sandbox");
          }}
        />
      )}
    </main>
  );
}
