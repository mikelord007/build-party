/**
 * /sandbox: the offline single-player sandbox (internal dev route). Join card first (skipped with
 * ?skipJoin=1 or once joined in this tab), then the world. Query: empty=1 (Start Empty),
 * weather=snow|rain|fog, time=<hour>.
 */
import { Suspense, lazy, useEffect, useState } from "react";
import { useLocation } from "../lib/router";
import { personStore } from "../lib/identity";
import { useStore } from "../lib/store";
import { JoinCard } from "./JoinCard";

const WorldScreen = lazy(() => import("../world/WorldScreen"));
const JOINED = "bp.sandbox.joined";

export default function SandboxRoute() {
  const { query } = useLocation();
  const person = useStore(personStore);
  const empty = query.get("empty") === "1";
  const skip = query.get("skipJoin") === "1";
  const [joined, setJoined] = useState(() => skip || sessionStorage.getItem(JOINED) === "1");
  useEffect(() => {
    // Start loading the engine chunk while the join card is up.
    void import("../world/WorldScreen");
  }, []);
  const worldName = empty ? "Empty island" : "Sandbox island";
  const weather = query.get("weather");
  const time = query.get("time");
  if (!joined)
    return (
      <main className="join-page">
        <div className="join-page__backdrop" aria-hidden="true" />
        <JoinCard
          worldName={worldName}
          ownerName="You"
          role="owner"
          here={[]}
          initialName={person.name}
          initialLook={person.look}
          local
          note={<p className="note">Local sandbox: single player, nothing leaves this tab. The two walkers you'll meet are demo bots.</p>}
          onJoin={({ name, look }) => {
            personStore.set((p) => ({ ...p, name, look }));
            sessionStorage.setItem(JOINED, "1");
            setJoined(true);
          }}
        />
      </main>
    );
  return (
    <Suspense fallback={<div className="route-fallback" aria-busy="true" />}>
      <WorldScreen
        key={empty ? "empty" : "full"}
        person={{ ...person, name: person.name || "You" }}
        worldName={worldName}
        empty={empty}
        weather={weather === "snow" || weather === "rain" || weather === "fog" ? weather : undefined}
        timeOfDay={time ? Number(time) : undefined}
      />
    </Suspense>
  );
}
