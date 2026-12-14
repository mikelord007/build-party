/**
 * Link previews (Open Graph / Twitter cards) for the built web app's index.html, served by
 * scripts/serve.ts. Pure functions: no I/O, so they are unit-testable and cheap per request.
 *
 * - Every page gets ABSOLUTE og:image / og:url built from APP_ORIGIN (crawlers ignore relative URLs).
 * - `/play/:releaseId` of a live PUBLIC or LINK release gets its title, description and cover.
 *   Private, unpublished, deleted or unknown releases get the generic tags (same answer for all, so
 *   the page reveals nothing about whether a private release exists).
 * - Invite links (`/join`, `/join#token`, legacy `/join/:code`) get a generic "Join me" card and never
 *   the world's name (the token lives in the URL fragment, which the server never sees anyway).
 * The output depends only on the path and public release data, never on cookies, so it is cache-safe.
 */

export interface ReleasePreview {
  title: string;
  description: string;
  creatorName: string | null;
  /** The release has a cover image (served at /api/releases/:id/thumbnail to signed-out crawlers). */
  hasCover: boolean;
}

export interface PreviewMeta {
  title: string;
  description: string;
  url: string;
  image: string;
  imageAlt: string;
  /** Generic 1200x630 brand image (dimensions known) vs. a release cover (dimensions unknown). */
  genericImage: boolean;
}

export const GENERIC_TITLE = "Build Party";
export const GENERIC_DESCRIPTION = "Build worlds together. Friends open one link, walk around a low-poly island and tell their own agents what to build.";
export const INVITE_TITLE = "Join me in Build Party";
export const INVITE_DESCRIPTION = "You're invited to build a world together. Open the link to join, no download needed.";
export const OG_IMAGE_PATH = "/brand/og-image.png";

const RELEASE_ID = /^[A-Za-z0-9_-]{1,80}$/;

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Collapse whitespace / control characters and cap the length (preview cards truncate anyway). */
function clean(s: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** The release id of a `/play/:releaseId` path, or null. */
export function releaseIdFromPath(pathname: string): string | null {
  const m = /^\/play\/([^/]+)\/?$/.exec(pathname);
  if (!m) return null;
  let id: string;
  try {
    id = decodeURIComponent(m[1]!);
  } catch {
    return null;
  }
  return RELEASE_ID.test(id) ? id : null;
}

export function isInvitePath(pathname: string): boolean {
  return pathname === "/join" || pathname === "/join/" || /^\/join\/[^/]+\/?$/.test(pathname);
}

/** Normalise APP_ORIGIN to `scheme://host[:port]` (no trailing slash). */
export function originOf(appOrigin: string): string {
  return new URL(appOrigin).origin;
}

export function previewFor(pathname: string, appOrigin: string, release: ReleasePreview | null, releaseId: string | null = null): PreviewMeta {
  const origin = originOf(appOrigin);
  const generic: PreviewMeta = {
    title: GENERIC_TITLE,
    description: GENERIC_DESCRIPTION,
    url: `${origin}/`,
    image: `${origin}${OG_IMAGE_PATH}`,
    imageAlt: "Build Party. Build worlds together",
    genericImage: true,
  };
  if (isInvitePath(pathname)) return { ...generic, title: INVITE_TITLE, description: INVITE_DESCRIPTION, url: `${origin}/join` };
  if (release && releaseId) {
    const title = clean(release.title, 120) || "A Build Party game";
    const by = release.creatorName ? clean(release.creatorName, 40) : "";
    const description = clean(release.description, 300) || (by ? `A game by ${by}. Play it in your browser, made with Build Party.` : "Play it in your browser, made with Build Party.");
    return {
      title,
      description,
      url: `${origin}/play/${encodeURIComponent(releaseId)}`,
      image: release.hasCover ? `${origin}/api/releases/${encodeURIComponent(releaseId)}/thumbnail` : generic.image,
      imageAlt: release.hasCover ? `${title}, a game made in Build Party` : generic.imageAlt,
      genericImage: !release.hasCover,
    };
  }
  return generic;
}

const STRIP = [
  /<title>[\s\S]*?<\/title>\s*/gi,
  /<meta\s+[^>]*(?:property|name)\s*=\s*"(?:og:[^"]*|twitter:[^"]*|description)"[^>]*>\s*/gi,
];

/** Replace the title, description and every og:* / twitter:* tag of `html` with tags for `meta`. */
export function renderIndex(html: string, meta: PreviewMeta): string {
  let out = html;
  for (const re of STRIP) out = out.replace(re, "");
  const e = escapeHtml;
  const tags = [
    `<title>${meta.title === GENERIC_TITLE ? e(GENERIC_TITLE) : `${e(meta.title)} · Build Party`}</title>`,
    `<meta name="description" content="${e(meta.description)}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="Build Party" />`,
    `<meta property="og:title" content="${e(meta.title)}" />`,
    `<meta property="og:description" content="${e(meta.description)}" />`,
    `<meta property="og:url" content="${e(meta.url)}" />`,
    `<meta property="og:image" content="${e(meta.image)}" />`,
    ...(meta.genericImage ? [`<meta property="og:image:width" content="1200" />`, `<meta property="og:image:height" content="630" />`] : []),
    `<meta property="og:image:alt" content="${e(meta.imageAlt)}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${e(meta.title)}" />`,
    `<meta name="twitter:description" content="${e(meta.description)}" />`,
    `<meta name="twitter:image" content="${e(meta.image)}" />`,
    `<meta name="twitter:image:alt" content="${e(meta.imageAlt)}" />`,
  ].join("\n    ");
  const i = out.search(/<\/head>/i);
  return i < 0 ? `${tags}\n${out}` : `${out.slice(0, i)}    ${tags}\n  ${out.slice(i)}`;
}
