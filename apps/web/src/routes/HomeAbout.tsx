/**
 * Home "How it works", "Safety" and "Privacy" (the footer links' targets). Every claim here is
 * checked against the code and docs/security/REPORT.md:
 * - worlds are private by default (worlds.visibility DEFAULT 'private');
 * - removed members are disconnected at once (REPORT 2.e), roles are enforced on the server (2.a);
 * - scores are server-authoritative (REPORT 1), AI edits use the same checked tools (5.e);
 * - uploads are validated (REPORT 4); the sign-in cookie is HttpOnly (6.b1);
 * - the audit log stores a hashed IP (audit_log.ip_hash), not the address;
 * - there are no analytics or third-party trackers in apps/web or apps/server (grep: no gtag,
 *   plausible, posthog, segment, sentry, mixpanel, hotjar, matomo or sendBeacon).
 */
import { Icon } from "../ui/icons";

const STEPS = [
  {
    icon: Icon.Spark,
    title: "Describe it",
    text: "Type the game or place you want. The AI builds the island step by step while you watch, or start empty and build it yourself.",
  },
  {
    icon: Icon.Users,
    title: "Bring friends",
    text: "Share a link. You choose whether each person can build, play or just watch. Everyone sees the same world live.",
  },
  {
    icon: Icon.Flag,
    title: "Play and publish",
    text: "Switch to play mode to run the game. When it's ready, publish a release others can play, and remix if you let them.",
  },
] as const;

export function HomeAbout() {
  return (
    <>
      <section
        id="how"
        className="home__section home-about"
        aria-labelledby="how-title"
        tabIndex={-1}
      >
        <div className="section-head">
          <h2 id="how-title">How it works</h2>
        </div>
        <ol className="home-steps">
          {STEPS.map((s, i) => (
            <li key={s.title} className="home-step">
              <span className="home-step__num" aria-hidden="true">
                {i + 1}
              </span>
              <s.icon size={24} />
              <h3 className="home-step__title">{s.title}</h3>
              <p>{s.text}</p>
            </li>
          ))}
        </ol>
      </section>

      <section
        id="safety"
        className="home__section home-about"
        aria-labelledby="safety-title"
        tabIndex={-1}
      >
        <div className="section-head">
          <h2 id="safety-title">Safety</h2>
        </div>
        <ul className="home-facts">
          <li>
            New worlds are private. Only people you invite can get in, and the
            server checks their role on every change.
          </li>
          <li>
            Turn off an invite link or remove someone at any time. Someone you
            remove is disconnected straight away.
          </li>
          <li>
            Every change is saved as a version, so anything can be undone or
            brought back from History.
          </li>
          <li>
            Scores and game rules run on the server, so nobody can award
            themselves a win from their browser.
          </li>
          <li>
            The AI builds with the same checked tools and limits as everyone
            else, and uploaded models and pictures are checked before they're
            used.
          </li>
        </ul>
      </section>

      <section
        id="privacy"
        className="home__section home-about"
        aria-labelledby="privacy-title"
        tabIndex={-1}
      >
        <div className="section-head">
          <h2 id="privacy-title">Privacy</h2>
        </div>
        <ul className="home-facts">
          <li>No ads, no analytics and no third-party trackers.</li>
          <li>
            You play as a guest: no email, no password. One sign-in cookie that
            page scripts can't read keeps you signed in.
          </li>
          <li>
            This browser remembers your name, look, settings and recent worlds
            so you can pick up where you left off.
          </li>
          <li>
            When AI building is on, what you type in a prompt is sent to the AI
            model provider to build your world.
          </li>
          <li>
            For security, the server keeps a record of account actions like
            invites and role changes, with a scrambled form of your IP address
            rather than the address itself.
          </li>
          <li>
            Deleting a world takes it away for everyone in it. Signing out ends
            your session on this browser; only a recovery link brings that guest
            back.
          </li>
        </ul>
      </section>
    </>
  );
}
