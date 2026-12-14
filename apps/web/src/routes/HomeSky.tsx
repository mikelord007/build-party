import { memo } from "react";

// These miniature worlds sit outside the content column. Separate view boxes let
// them move up beside the second line of the question on smaller screens.
function Pine({ x, y, scale = 1 }: { x: number; y: number; scale?: number }) {
  return (
    <g transform={`translate(${x} ${y}) scale(${scale})`}>
      <path fill="#18877e" d="M-5 1 15-6 27-3 3 3Z" />
      <path fill="#623459" d="M-3 0v-18h6V0Z" />
      <path fill="#0d6469" d="M0-53 16-15 0-9-16-15Z" />
      <path fill="#129989" d="M0-53v44l-16-6Z" />
      <path fill="#16ad8d" d="M0-61 12-29 0-24-12-29Z" />
      <path fill="#6ae4ad" d="M0-61v37l-12-5Z" />
    </g>
  );
}

function Island() {
  return (
    <g>
      {/* Faceted basalt, grass lip, then sunlit turf. */}
      <path fill="#423071" d="m17 136 33 55 53 40 36-5 41-26 27-20 15-45Z" />
      <path fill="#704fb1" d="m17 136 33 55 29 1-6-38Zm62 56 24 39 36-5-13-36Z" />
      <path fill="#a263b5" d="m17 136 33 55 6-34Z" />
      <path fill="#55378a" d="m50 191 29 1 24 39Zm29 1 47-2 29-38-82 2Z" />
      <path fill="#322356" d="m126 190 13 36 41-26 12-44Z" />
      <path fill="#9364c4" d="m79 192 22-22 25 20Z" />
      <path fill="#126573" d="m14 124 52-27 88-9 71 34-4 23-46 25-71 10-65-23-21-15Z" />
      <path fill="#169e8a" d="m14 124 27 11 64 21-1 24-65-23-21-15Z" />
      <path fill="#64cd87" d="m14 124 27 11-2 22-21-15Z" />
      <path fill="#118680" d="m105 156 72-7-2 21-71 10Z" />
      <path fill="#61d69a" d="m14 124 37-20 39-8 65-9 36 12 34 23-48 27-72 10-64-20Z" />
      <path fill="#b3ec82" d="m14 124 37-20 39-8-19 29-30 14Z" />
      <path fill="#2fbe96" d="m105 159 43-32 43-28 34 23-48 27Z" />
      <path fill="#62daa9" d="m177 149 15-26 33-1Z" />
      <path fill="#ffda69" d="m59 143 4-8 5 9Zm9-6 3-8 3 7Zm97-2 4-9 4 7Z" />
      <path fill="#167764" d="m91 149-6-8 7 3 3-6 1 10Zm102-22-2-7 6 4 4-5-1 7Z" />
      <path fill="#5c3a95" d="m40 212 13 3-5 13Zm131 9 16-5-10 17ZM74 240l6 2-3 6Z" />
      <path fill="#b474c6" d="m40 212 8 16 1-11Zm131 9 6 12 2-13Z" />
    </g>
  );
}

function Castle() {
  return (
    <svg className="home-sky__island home-sky__castle" viewBox="0 -28 240 298">
      <defs>
        <linearGradient id="home-falls" x2="0" y2="1">
          <stop stopColor="#7ffff2" />
          <stop offset="1" stopColor="#56ccff" stopOpacity="0" />
        </linearGradient>
        <g id="home-tower">
          <path fill="#fff0c5" d="M-14 0v-48h28V0L0 5Z" />
          <path fill="#c399be" d="M0 5v-53h14V0Z" />
          <path fill="#916396" d="M-14-46h28v10L0-32l-14-5Z" />
          <path fill="#73395f" d="M-9-19v-7q2-5 4 0v8Zm14 1v-8q2-5 4 0v7Z" />
          <path fill="#ff7754" d="M-19-44 0-84l19 40-19 7Z" />
          <path fill="#bb3a55" d="M0-84v47l19-7Z" />
          <path fill="#ffbc72" d="M0-84-10-41l-9-3Z" />
        </g>
      </defs>
      <Island />
      <path fill="#51d7de" d="m100 123 38-7 16 16-21 22-27 5 24-26Z" />
      <path fill="url(#home-falls)" d="m106 158 27-4 1 87-11-17-5 42-12-9Z" />
      <path fill="#c2fff5" d="m106 158 10-2-7 67Zm17 8 4-1-2 26Zm-9 61 3 2-1 8Z" />
      <Pine x={175} y={113} scale={1.12} />
      <path fill="#be87ae" d="M87 112V54l52-7 16 7v58l-38 12Z" />
      <path fill="#ffe7b7" d="M87 112V54l30 6v64Z" />
      <path fill="#fff2d6" d="M82 60V42l9 2v7l9 2v-7l9 2v7l9 2v-7l9-2v17l-11 4Z" />
      <use href="#home-tower" transform="translate(131 89) scale(1.05)" />
      <path stroke="#ffdf83" strokeWidth="2.5" d="M131 4v-25" />
      <path fill="#ffbf43" d="M132-22 165-14 132-5Z" />
      <path fill="#f57d40" d="m132-5 33-9-21 2Z" />
      <path fill="#ffda9a" d="M80 120V82l13 4v7l9 2v-7l11 2v7l10 2v-7l19 4v32l-28 7Z" />
      <path fill="#64365c" d="M99 127v-13a10 10 0 0 1 20 0v19Z" />
      <use href="#home-tower" transform="translate(78 119) scale(.88)" />
      <use href="#home-tower" transform="translate(147 125) scale(.81)" />
      <Pine x={49} y={133} scale={0.94} />
      <Pine x={32} y={132} scale={0.62} />
      <Pine x={185} y={134} scale={0.79} />
      <Pine x={206} y={126} scale={0.5} />
    </svg>
  );
}

function Windmill() {
  return (
    <svg className="home-sky__island home-sky__mill" viewBox="0 -28 240 298">
      <Island />
      <Pine x={55} y={117} scale={1.25} />
      <Pine x={187} y={113} scale={1.45} />
      <Pine x={208} y={122} scale={0.84} />
      <path fill="#ffe19b" d="m107 126 10-79h38l12 76-32 10Z" />
      <path fill="#c77375" d="m135 133 1-86h19l12 76Z" />
      <path fill="#ff7450" d="m104 48 32-34 30 33-29 13Z" />
      <path fill="#ab354a" d="m136 14 30 33-29 13Z" />
      <path fill="#75405c" d="M117 128v-14q6-10 12 0v17Zm5-37V80l6 1v12Zm26 2-1-12 6-2 1 12Z" />
      <path fill="#ffbd6d" d="m117 128 12 3-26 27-20-5Z" />
      <path fill="#ffdd86" d="m117 128-4 15-30 10Z" />
      <g transform="translate(129 55) rotate(31)">
        {[0, 90, 180, 270].map((angle) => (
          <g key={angle} transform={`rotate(${angle})`}>
            <path fill="#733858" d="M-2 0v-67h4V0Z" />
            <path fill="#fff7cd" d="M2-64h16l-7 46H2Z" />
            <path fill="#ffbf66" d="M2-34h11l-2 16H2Z" />
          </g>
        ))}
        <circle r="9" fill="#743e66" />
        <circle r="5" fill="#ffbb57" />
      </g>
      <Pine x={76} y={136} scale={1.04} />
      <Pine x={42} y={133} scale={0.65} />
      <Pine x={174} y={139} scale={0.81} />
      <path fill="#ff7951" d="m137 147 5-12 5 10Zm13-5 4-11 5 9Zm-65-1 3-9 5 7Z" />
    </svg>
  );
}

export const HomeSky = memo(function HomeSky() {
  return (
    <div className="home__backdrop" aria-hidden="true">
      <svg className="home-sky__scene" viewBox="0 0 1440 560" preserveAspectRatio="none">
        <defs>
          <path id="home-star" d="M0-8 2-2 7 0 2 2 0 8-2 2-7 0-2-2Z" />
          <pattern id="home-stars" width="379" height="208" patternUnits="userSpaceOnUse" fill="#ffede1">
            <circle cx="31" cy="83" r="1.5" />
            <circle cx="124" cy="121" r="1" />
            <circle cx="266" cy="99" r="1.5" />
            <circle cx="181" cy="181" r="2" />
            <circle cx="349" cy="57" r="1" />
            <circle cx="86" cy="24" r="1" />
          </pattern>
        </defs>
        <path fill="url(#home-stars)" opacity=".6" d="M0 0h1440v365H0Z" />
        <g fill="#ffe29b">
          <use href="#home-star" x="92" y="151" />
          <use href="#home-star" x="371" y="185" />
          <use href="#home-star" x="523" y="243" />
          <use href="#home-star" x="934" y="219" />
          <use href="#home-star" x="1107" y="127" />
          <use href="#home-star" x="1363" y="203" />
        </g>
        <path fill="#ffccbb" opacity=".34" d="M0 296h131l-22-8H87l-20-16-37 6-8 9H0Zm1440 33h-197l26-11h38l19-19 57-5 24 19h33ZM255 218h122l-18-8-39-4-14 6-32 1Zm698 85h167l-24-11h-17l-21-14-36 3-17 14Z" />
        <path fill="#a95986" d="M0 401 105 354 202 409 349 344 509 411 604 440 1090 371 1194 431 1363 349 1440 392V560H0Z" />
        <path fill="#78467d" d="M0 372 75 413 173 448 248 398 363 427 428 390 1145 441 1286 378 1375 420 1440 401V560H0Z" />
        <path fill="#51336a" d="m0 424 143 48 162-47 144 33 692 9 151-37 69 6 79-55v179H0Z" />
        <path fill="#362455" d="M0 452 64 449 224 504 345 473 1129 475 1206 494 1369 441 1440 430V560H0Z" />
        <path fill="var(--surface-page)" d="M0 472 142 491 280 528 1190 517 1350 487 1440 457V560H0Z" />
      </svg>
      <Castle />
      <Windmill />
    </div>
  );
});
