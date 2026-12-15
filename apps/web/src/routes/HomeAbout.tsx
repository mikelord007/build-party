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
  );
}
