/**
 * 20px, 2px-stroke, round-cap line icons (paths adapted from Lucide, ISC licence:
 * https://lucide.dev/license). Tool icons with a world counterpart (flag, block, tree) are filled
 * and faceted per spec 0.5. All icons are decorative (`aria-hidden`); controls carry the names.
 */
import type { SVGProps } from "react";

type P = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 20, children, ...rest }: P) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" {...rest}>
      {children}
    </svg>
  );
}

export const Icon = {
  Pencil: (p: P) => (
    <Svg {...p}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </Svg>
  ),
  Play: (p: P) => (
    <Svg {...p}>
      <path d="m6 3 14 9-14 9Z" />
    </Svg>
  ),
  Cursor: (p: P) => (
    <Svg {...p}>
      <path d="m4 4 7 17 2.5-7.5L21 11Z" />
    </Svg>
  ),
  Flag: (p: P) => (
    <Svg {...p} fill="currentColor" stroke="none">
      <path d="M5 3h2v18H5z" />
      <path d="M7 4l12 4-12 5z" opacity="0.9" />
      <path d="M7 4l12 4H7z" />
    </Svg>
  ),
  Brush: (p: P) => (
    <Svg {...p}>
      <path d="m9.1 11.1 8.4-8.4a2 2 0 1 1 2.8 2.8l-8.4 8.4" />
      <path d="M7 14c-1.7 0-3 1.3-3 3 0 1.3-1.3 2-2 2 1 1.5 2.7 2 4 2 2.2 0 4-1.8 4-4a3 3 0 0 0-3-3Z" />
    </Svg>
  ),
  Group: (p: P) => (
    <Svg {...p}>
      <path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2" />
      <rect x="8" y="8" width="8" height="8" rx="1" />
    </Svg>
  ),
  Undo: (p: P) => (
    <Svg {...p}>
      <path d="M9 14 4 9l5-5" />
      <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
    </Svg>
  ),
  Redo: (p: P) => (
    <Svg {...p}>
      <path d="m15 14 5-5-5-5" />
      <path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />
    </Svg>
  ),
  Share: (p: P) => (
    <Svg {...p}>
      <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
      <path d="m16 6-4-4-4 4M12 2v13" />
    </Svg>
  ),
  Settings: (p: P) => (
    <Svg {...p}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" />
    </Svg>
  ),
  Volume: (p: P) => (
    <Svg {...p}>
      <path d="M11 5 6 9H2v6h4l5 4Z" />
      <path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14" />
    </Svg>
  ),
  Mute: (p: P) => (
    <Svg {...p}>
      <path d="M11 5 6 9H2v6h4l5 4Z" />
      <path d="m22 9-6 6M16 9l6 6" />
    </Svg>
  ),
  Chevron: (p: P) => (
    <Svg {...p}>
      <path d="m6 9 6 6 6-6" />
    </Svg>
  ),
  ChevronUp: (p: P) => (
    <Svg {...p}>
      <path d="m18 15-6-6-6 6" />
    </Svg>
  ),
  X: (p: P) => (
    <Svg {...p}>
      <path d="M18 6 6 18M6 6l12 12" />
    </Svg>
  ),
  Help: (p: P) => (
    <Svg {...p}>
      <circle cx="12" cy="12" r="10" />
      <path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01" />
    </Svg>
  ),
  /** Horseshoe magnet (Snapping). */
  Magnet: (p: P) => (
    <Svg {...p}>
      <path d="M5 3h4v8a3 3 0 0 0 6 0V3h4v8a7 7 0 0 1-14 0Z" />
      <path d="M5 7h4M15 7h4" />
    </Svg>
  ),
  /** A small hill on the ground line (Terrain brush). */
  Hill: (p: P) => (
    <Svg {...p}>
      <path d="M2 19h20" />
      <path d="M3.5 19c2.5-6 5-9 8.5-9s6 3 8.5 9" />
      <path d="M9 13.5l1.5 1.5M14 12.5l1 1" />
    </Svg>
  ),
  Snowflake: (p: P) => (
    <Svg {...p}>
      <path d="M12 2v20M4.9 6.5l14.2 11M19.1 6.5 4.9 17.5" />
      <path d="m9 3.5 3 2.5 3-2.5M9 20.5l3-2.5 3 2.5" />
    </Svg>
  ),
  Anchor: (p: P) => (
    <Svg {...p}>
      <circle cx="12" cy="5" r="2.5" />
      <path d="M12 7.5V21M8 11h8" />
      <path d="M4 14a8 8 0 0 0 16 0" />
    </Svg>
  ),
  Copy: (p: P) => (
    <Svg {...p}>
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </Svg>
  ),
  Trash: (p: P) => (
    <Svg {...p}>
      <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    </Svg>
  ),
  Palette: (p: P) => (
    <Svg {...p}>
      <circle cx="13.5" cy="6.5" r="1" />
      <circle cx="17.5" cy="10.5" r="1" />
      <circle cx="8.5" cy="7.5" r="1" />
      <circle cx="6.5" cy="12.5" r="1" />
      <path d="M12 2a10 10 0 0 0 0 20c.9 0 1.7-.8 1.7-1.7 0-.4-.2-.8-.4-1.1-.3-.3-.4-.7-.4-1.1 0-.9.8-1.7 1.7-1.7h2A5.6 5.6 0 0 0 22 11c0-5-4.5-9-10-9Z" />
    </Svg>
  ),
  Move: (p: P) => (
    <Svg {...p}>
      <path d="M5 9l-3 3 3 3M9 5l3-3 3 3M15 19l-3 3-3-3M19 9l3 3-3 3M2 12h20M12 2v20" />
    </Svg>
  ),
  Rotate: (p: P) => (
    <Svg {...p}>
      <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
      <path d="M21 3v5h-5" />
    </Svg>
  ),
  Scale: (p: P) => (
    <Svg {...p}>
      <path d="M21 3 14 10M21 3h-6M21 3v6M3 21l7-7M3 21h6M3 21v-6" />
    </Svg>
  ),
  Send: (p: P) => (
    <Svg {...p}>
      <path d="m22 2-7 20-4-9-9-4Z" />
      <path d="M22 2 11 13" />
    </Svg>
  ),
  Spark: (p: P) => (
    <Svg {...p}>
      <path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6" />
    </Svg>
  ),
  Eye: (p: P) => (
    <Svg {...p}>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
      <circle cx="12" cy="12" r="3" />
    </Svg>
  ),
  Check: (p: P) => (
    <Svg {...p}>
      <path d="M20 6 9 17l-5-5" />
    </Svg>
  ),
  Block: (p: P) => (
    <Svg {...p} fill="currentColor" stroke="none">
      <path d="M12 2 3 7v10l9 5 9-5V7z" opacity="0.55" />
      <path d="M12 2 3 7l9 5 9-5z" />
      <path d="M12 12v10l9-5V7z" opacity="0.8" />
    </Svg>
  ),
  Tree: (p: P) => (
    <Svg {...p} fill="currentColor" stroke="none">
      <path d="M12 2 5 13h14z" />
      <path d="M12 2 12 13h7z" opacity="0.75" />
      <path d="M11 13h2v8h-2z" />
    </Svg>
  ),
  Users: (p: P) => (
    <Svg {...p}>
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8" />
    </Svg>
  ),
  Find: (p: P) => (
    <Svg {...p}>
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </Svg>
  ),
  Menu: (p: P) => (
    <Svg {...p}>
      <path d="M4 6h16M4 12h16M4 18h16" />
    </Svg>
  ),
  Up: (p: P) => (
    <Svg {...p}>
      <path d="m18 15-6-6-6 6" />
    </Svg>
  ),
  Hand: (p: P) => (
    <Svg {...p}>
      <path d="M18 11V6a2 2 0 0 0-4 0M14 10V4a2 2 0 0 0-4 0v2M10 10.5V6a2 2 0 0 0-4 0v8" />
      <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.9-5.9-2.4L3.3 16.8a2 2 0 0 1 2.8-2.8L8 15" />
    </Svg>
  ),
  Down: (p: P) => (
    <Svg {...p}>
      <path d="m6 9 6 6 6-6" />
    </Svg>
  ),
  Image: (p: P) => (
    <Svg {...p}>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <circle cx="9" cy="9" r="2" />
      <path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21" />
    </Svg>
  ),
  More: (p: P) => (
    <Svg {...p}>
      <circle cx="12" cy="5" r="1" />
      <circle cx="12" cy="12" r="1" />
      <circle cx="12" cy="19" r="1" />
    </Svg>
  ),
  LogOut: (p: P) => (
    <Svg {...p}>
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <path d="m16 17 5-5-5-5M21 12H9" />
    </Svg>
  ),
};
