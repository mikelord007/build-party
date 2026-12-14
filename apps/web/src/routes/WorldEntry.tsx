/**
 * Entry routes for shared worlds (all against the real server):
 *   /w/:id       open a world you're a member of (guest session on first visit; name/look picker once)
 *   /join#token  inspect an invite, pick name / colour / look, redeem, enter
 *   /recover#t   owner recovery link: sign back in on this browser
 * Secrets travel in the URL fragment (never sent to the server in a request line or Referer) and are
 * dropped from the address bar as soon as they're read.
 */
import { Suspense, lazy, useEffect, useState } from "react";
import type { Role } from "@buildparty/protocol";
import { api } from "../lib/apiClient";
import { ApiError, type PublicConfig, errorCopy } from "../lib/api";
import { navigate } from "../lib/router";
import { type LocalPerson, personStore } from "../lib/identity";
import { useStore } from "../lib/store";
import { toast } from "../ui/primitives";
import { adoptSession, ensurePerson, hasPickedProfile, markProfilePicked, saveProfile } from "../net/identity";
import { EntryError, JoinCard } from "./JoinCard";

const WorldScreen = lazy(() => import("../world/WorldScreen"));

function takeFragment(): string {
  const raw = typeof location !== "undefined" ? location.hash.replace(/^#/, "") : "";
  if (raw && typeof history !== "undefined") history.replaceState(history.state, "", location.pathname + location.search);
  return decodeURIComponent(raw);
}

function goneCopy(e: unknown): { title: string; line: string } {
  if (e instanceof ApiError) {
    if (e.code === "inviteExpired") return { title: "This invite has expired", line: "Ask whoever sent it for a new link." };
    if (e.code === "inviteRevoked") return { title: "This invite was turned off", line: "Ask whoever sent it for a new link." };
    if (e.code === "inviteUsedUp") return { title: "This invite has been used up", line: "Ask whoever sent it for a new link." };
    if (e.kind === "notFound") return { title: "This invite isn't valid", line: "Check you copied the whole link, or ask for a new one." };
  }
  return { title: "We couldn't open this invite", line: errorCopy(e) };
}

// ------------------------------------------------------------------------------------------ /w/:id

type WorldState =
  | { kind: "loading" }
  | { kind: "pick"; title: string; ownerName: string; role: Role }
  | { kind: "enter"; title: string; role: Role; config: PublicConfig | null; worldId: string }
  | { kind: "error"; title: string; line: string };

export default function WorldRoute({ worldId }: { worldId: string }) {
  const person = useStore(personStore);
  const [state, setState] = useState<WorldState>({ kind: "loading" });
  const [config, setConfig] = useState<PublicConfig | null>(null);

  useEffect(() => {
    let live = true;
    void import("../world/WorldScreen");
    (async () => {
      try {
        await ensurePerson(api);
        const [info, cfg] = await Promise.all([api.world(worldId), api.publicConfig().catch(() => null)]);
        if (!live) return;
        setConfig(cfg);
        const role = info.world.role;
        if (!hasPickedProfile()) setState({ kind: "pick", title: info.world.title, ownerName: role === "owner" ? "You" : "the owner", role });
        else setState({ kind: "enter", title: info.world.title, role, config: cfg, worldId });
      } catch (e) {
        if (!live) return;
        if (e instanceof ApiError && (e.kind === "notFound" || e.kind === "forbidden")) setState({ kind: "error", title: "You don't have access to this world", line: "It may have been deleted, or you need an invite link from its owner." });
        else setState({ kind: "error", title: "We couldn't open this world", line: errorCopy(e) });
      }
    })();
    return () => {
      live = false;
    };
  }, [worldId]);

  // The header name comes from this world's own record (review P1-18): after a fork the route is
  // reused for the new id, so never enter with the previous world's state.
  if (state.kind === "enter" && state.worldId === worldId)
    return (
      <Suspense fallback={<div className="route-fallback" aria-busy="true" />}>
        <WorldScreen key={worldId} person={{ ...person, role: state.role }} worldName={state.title} net={{ api, worldId, config: state.config }} />
      </Suspense>
    );
  return (
    <main className="join-page">
      <div className="join-page__backdrop" aria-hidden="true" />
      {(state.kind === "loading" || state.kind === "enter") && <div className="route-fallback" aria-busy="true" />}
      {state.kind === "error" && <EntryError title={state.title} line={state.line} />}
      {state.kind === "pick" && (
        <JoinCard
          worldName={state.title}
          ownerName={state.ownerName}
          role={state.role}
          here={[]}
          initialName={person.name === "Guest" ? "" : person.name}
          initialLook={person.look}
          onJoin={async ({ name, look }) => {
            try {
              await saveProfile(api, name, look);
              markProfilePicked();
              setState({ kind: "enter", title: state.title, role: state.role, config, worldId });
            } catch (e) {
              toast(errorCopy(e));
            }
          }}
        />
      )}
    </main>
  );
}

// ------------------------------------------------------------------------------------------ /join

type JoinState =
  | { kind: "loading" }
  | { kind: "card"; token: string; worldId: string; title: string; ownerName: string; role: Role }
  | { kind: "error"; title: string; line: string };

export function JoinRoute({ legacyCode }: { legacyCode?: string }) {
  const person = useStore(personStore);
  const [state, setState] = useState<JoinState>({ kind: "loading" });
  useEffect(() => {
    let live = true;
    const token = legacyCode ?? takeFragment();
    if (!token) {
      setState({ kind: "error", title: "This invite link is incomplete", line: "Check you copied the whole link, or ask for a new one." });
      return;
    }
    void import("../world/WorldScreen");
    // Inspecting needs a session (the server rate-limits and audits per person): a guest is made first.
    ensurePerson(api)
      .then(() => api.inspectInvite(token))
      .then(
      (i) => live && setState({ kind: "card", token, worldId: i.worldId, title: i.worldTitle, ownerName: i.ownerName ?? "the owner", role: i.role }),
      (e) => live && setState({ kind: "error", ...goneCopy(e) }),
    );
    return () => {
      live = false;
    };
  }, [legacyCode]);

  return (
    <main className="join-page">
      <div className="join-page__backdrop" aria-hidden="true" />
      {state.kind === "loading" && <div className="route-fallback" aria-busy="true" />}
      {state.kind === "error" && <EntryError title={state.title} line={state.line} />}
      {state.kind === "card" && (
        <JoinCard
          worldName={state.title}
          ownerName={state.ownerName}
          role={state.role}
          here={[]}
          initialName={person.name === "Guest" ? "" : person.name}
          initialLook={person.look}
          onJoin={async ({ name, look }) => {
            try {
              personStore.set((p: LocalPerson) => ({ ...p, name, look }));
              const { fresh } = await ensurePerson(api);
              if (!fresh) await saveProfile(api, name, look);
              markProfilePicked();
              const r = await api.redeemInvite(state.token);
              navigate(`/w/${r.worldId}`, { replace: true });
            } catch (e) {
              const g = goneCopy(e);
              if (e instanceof ApiError && (e.kind === "gone" || e.kind === "notFound")) setState({ kind: "error", ...g });
              else toast(errorCopy(e));
            }
          }}
        />
      )}
    </main>
  );
}

// --------------------------------------------------------------------------------------- /recover

export function RecoverRoute() {
  const [error, setError] = useState<{ title: string; line: string } | null>(null);
  useEffect(() => {
    const token = takeFragment();
    if (!token) {
      setError({ title: "This recovery link is incomplete", line: "Check you copied the whole link." });
      return;
    }
    api.recover(token).then(
      (s) => {
        adoptSession(s);
        markProfilePicked();
        toast(`Welcome back, ${s.identity.displayName}.`);
        navigate("/", { replace: true });
      },
      (e) => setError(e instanceof ApiError && (e.kind === "gone" || e.kind === "notFound" || e.kind === "unauthorised") ? { title: "This recovery link doesn't work any more", line: "Recovery links work once and expire. Make a new one from a browser where you're still signed in." } : { title: "We couldn't sign you back in", line: errorCopy(e) }),
    );
  }, []);
  return (
    <main className="join-page">
      <div className="join-page__backdrop" aria-hidden="true" />
      {error ? <EntryError title={error.title} line={error.line} /> : <div className="route-fallback" aria-busy="true" />}
    </main>
  );
}
