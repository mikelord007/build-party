/**
 * Safety and Privacy. Every claim here is
 * checked against the code and docs/security/REPORT.md:
 * - worlds are private by default (worlds.visibility DEFAULT 'private');
 * - removed members are disconnected at once (REPORT 2.e), roles are enforced on the server (2.a);
 * - scores are server-authoritative (REPORT 1), AI edits use the same checked tools (5.e);
 * - uploads are validated (REPORT 4); the sign-in cookie is HttpOnly (6.b1);
 * - the audit log stores a hashed IP (audit_log.ip_hash), not the address;
 * - there are no analytics or third-party trackers in apps/web or apps/server (grep: no gtag,
 *   plausible, posthog, segment, sentry, mixpanel, hotjar, matomo or sendBeacon).
 */
import { useEffect, useRef } from "react";
import { Link } from "../lib/router";
import { HomeSky } from "./HomeSky";

const SAFETY = [
  ["Who can join", "New worlds are private. Only people you invite can get in, and the server checks their role on every change."],
  ["Removing access", "Turn off an invite link or remove someone at any time. Someone you remove is disconnected straight away."],
  ["Undoing changes", "Every change is saved as a version, so anything can be undone or brought back from History."],
  ["Fair play", "Scores and game rules run on the server, so nobody can award themselves a win from their browser."],
  ["AI and uploads", "The AI builds with the same checked tools and limits as everyone else, and uploaded models and pictures are checked before they're used."],
] as const;

const PRIVACY = [
  ["Tracking", "No ads, no analytics and no third-party trackers."],
  ["Guest sign-in", "You play as a guest: no email, no password. One sign-in cookie that page scripts can't read keeps you signed in."],
  ["On this device", "This browser remembers your name, look, settings and recent worlds so you can pick up where you left off."],
  ["AI prompts", "When AI building is on, what you type in a prompt is sent to the AI model provider to build your world."],
  ["Security records", "For security, the server keeps a record of account actions like invites and role changes, with a scrambled form of your IP address rather than the address itself."],
  ["Deleting and signing out", "Deleting a world takes it away for everyone in it. Signing out ends your session on this browser; only a recovery link brings that guest back."],
] as const;

export function InfoPage({ path }: { path: "/privacy" | "/safety" }) {
  const privacy = path === "/privacy";
  const id = privacy ? "privacy" : "safety";
  const main = useRef<HTMLElement>(null);

  useEffect(() => {
    window.scrollTo(0, 0);
    main.current?.focus({ preventScroll: true });
  }, [path]);

  return (
    <div className="home home-info">
      <HomeSky />
      <header className="home__header">
        <Link href="/" aria-label="Build Party home" className="home__logo">
          <img src="/brand/logo-dark.svg" alt="" />
        </Link>
        <Link href="/" className="home-info__back"><span aria-hidden="true">←</span> Back to Home</Link>
      </header>
      <main ref={main} className="home__main" id={id} aria-labelledby={id + "-title"} tabIndex={-1}>
        <h1 id={id + "-title"}>{privacy ? "Privacy" : "Safety"}</h1>
        <ul className="home-facts">
          {(privacy ? PRIVACY : SAFETY).map(([topic, text], i) => (
            <li key={topic}>
              <span aria-hidden="true">0{i + 1}</span>
              <div>
                <h2>{topic}</h2>
                <p>{text}</p>
              </div>
            </li>
          ))}
        </ul>
      </main>
      <footer className="home__footer">
        <Link href="/">Build Party</Link>
        <Link href={privacy ? "/safety" : "/privacy"}>{privacy ? "Safety" : "Privacy"}</Link>
      </footer>
    </div>
  );
}
