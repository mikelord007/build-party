/** Relative times under a day ("5 minutes ago"), dates after ("12 Dec") — spec 0.2. */
export function relativeTime(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return m === 1 ? "1 minute ago" : `${m} minutes ago`;
  const h = Math.round(m / 60);
  if (h < 24) return h === 1 ? "1 hour ago" : `${h} hours ago`;
  const d = new Date(at);
  return `${d.getDate()} ${d.toLocaleString("en-GB", { month: "short" })}`;
}

const KEY = "bp.recent.v1";

export interface RecentWorld {
  id: string;
  title: string;
  editedAt: number;
  people: string[];
}

export function loadRecent(): RecentWorld[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "[]") as RecentWorld[];
  } catch {
    return [];
  }
}

export function rememberWorld(w: RecentWorld): void {
  const list = [w, ...loadRecent().filter((x) => x.id !== w.id)].slice(0, 8);
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
}
