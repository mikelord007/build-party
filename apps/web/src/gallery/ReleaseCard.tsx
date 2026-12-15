/**
 * Gallery card for a published release (spec 7.7). An `article` named
 * "{title} by {creator}. {n} playing now. Played {n} times."; Play (primary, small) and Remix (quiet,
 * small, only when the creator allows remixing) are separate tab stops. The thumbnail and title also
 * link to Play (for pointer users; not extra tab stops).
 */
import type { GalleryCardDto, GalleryCardExtDto } from "@buildparty/protocol";
import { Link, navigate } from "../lib/router";
import { Button } from "../ui/primitives";
import { Icon } from "../ui/icons";
import { cardLabel, playedCopy, remixedCopy, remixedFromPrivate } from "./model";
import { Cover } from "./shared";

export function playHref(releaseId: string): string {
  return `/play/${encodeURIComponent(releaseId)}`;
}

export function ReleaseCard<C extends GalleryCardDto & Partial<Pick<GalleryCardExtDto, "remixCount" | "remixedFrom">>>({ card, onRemix }: { card: C; onRemix: (card: C) => void }) {
  const href = playHref(card.releaseId);
  const played = playedCopy(card.playCount);
  const remixed = remixedCopy(card.remixCount);
  const from = card.remixedFrom ?? null;
  return (
    <article className="gcard gal-card" aria-label={cardLabel(card)} data-testid="gallery-card" data-release-id={card.releaseId}>
      <Link href={href} className="gal-card__thumb" tabIndex={-1} aria-hidden="true">
        <Cover seed={card.releaseId} title={card.title} url={card.thumbnail?.url} look={card.look ?? null} />
        {card.currentPlayers > 0 && (
          <span className="live-badge">
            <span className="live-dot" /> {card.currentPlayers} playing
          </span>
        )}
      </Link>
      <div className="gcard__body">
        <h3 className="gcard__title">
          <Link href={href} tabIndex={-1} className="gal-card__title-link">
            {card.title}
          </Link>
        </h3>
        <p className="gcard__meta">by {card.creatorName}</p>
        {played && (
          <p className="gcard__meta">
            <Icon.Play size={14} /> {played.charAt(0).toLowerCase() + played.slice(1)}
            {remixed ? ` · ${remixed.charAt(0).toLowerCase() + remixed.slice(1)}` : ""}
          </p>
        )}
        {!played && remixed && <p className="gcard__meta">{remixed}</p>}
        {from && (
          <p className="gcard__meta" data-testid="gallery-remixed-from">
            <Icon.Share size={14} /> Remix of{" "}
            {remixedFromPrivate(from) ? "a private world" : from.releaseId ? <Link href={playHref(from.releaseId)}>{from.title}</Link> : from.title}
          </p>
        )}
        <div className="gcard__actions">
          <Button variant="primary" size="sm" aria-label={`Play ${card.title}`} onClick={() => navigate(href)} data-testid="gallery-play">
            <Icon.Play size={15} fill="currentColor" /> Play
          </Button>
          {card.remixAllowed && (
            <Button size="sm" aria-label={`Remix ${card.title}`} onClick={() => onRemix(card)} data-testid="gallery-remix">
              <Icon.Block size={16} /> Remix
            </Button>
          )}
        </div>
      </div>
    </article>
  );
}
