import { navigate } from "../lib/router";

export function NotFound() {
  return (
    <main className="center-page">
      <div className="card" data-surface="paper">
        <img src="/brand/logo-light.svg" alt="Build Party" height={56} />
        <h1 className="card__title">There's nothing at this address</h1>
        <p className="muted">The link may be old or mistyped.</p>
        <button type="button" className="btn btn--primary btn--lg" onClick={() => navigate("/")}>
          Go to Home
        </button>
      </div>
    </main>
  );
}
