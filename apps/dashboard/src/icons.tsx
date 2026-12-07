import type { ReactNode } from "react";

const paths: Record<string, ReactNode> = {
  player: (
    <>
      <circle cx="12" cy="12" r="8" />
      <circle cx="12" cy="12" r="2.5" />
    </>
  ),
  queue: (
    <>
      <path d="M4 6h16M4 12h11M4 18h7" />
      <path d="m16 15 4 3-4 3z" />
    </>
  ),
  library: (
    <>
      <path d="M4 4v16M8 4v16M13 4v16M16 5l4 14" />
    </>
  ),
  lists: (
    <>
      <rect x="3" y="4" width="14" height="12" rx="2" />
      <path d="M8 20h11a2 2 0 0 0 2-2V9M7 8h6M7 12h4" />
    </>
  ),
  history: (
    <>
      <path d="M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l3 2" />
    </>
  ),
  stats: (
    <>
      <path d="M5 20v-8M12 20V4M19 20v-11" />
    </>
  ),
  filters: (
    <>
      <path d="M5 4v7m0 5v4m7-16v2m0 5v9m7-16v10m0 5v1" />
      <path d="M2 13h6m1-5h6m1 8h6" />
    </>
  ),
  settings: (
    <>
      <path d="M5 7h14M5 17h14" />
      <circle cx="9" cy="7" r="3" />
      <circle cx="16" cy="17" r="3" />
    </>
  ),
  shield: <path d="m12 3 8 3v6c0 4-3 7-8 9-5-2-8-5-8-9V6z" />,
  signal: <path d="M2 12h5l3-7 4 14 3-7h5" />,
  docs: (
    <>
      <rect x="5" y="3" width="14" height="18" rx="2" />
      <path d="M8 8h8M8 12h8M8 16h4" />
    </>
  ),
  arrow: <path d="M5 12h14m-6-6 6 6-6 6" />,
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2" />
    </>
  ),
  play: <path d="m8 5 11 7-11 7z" fill="currentColor" />,
  pause: (
    <>
      <path d="M8 5v14m8-14v14" strokeWidth="4" />
    </>
  ),
  previous: (
    <>
      <path d="M5 5v14m13 0L7 12l11-7z" />
    </>
  ),
  skip: (
    <>
      <path d="M19 5v14M6 5l11 7-11 7z" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  heart: (
    <path d="M20 6c-2-3-6-3-8 1-2-4-6-4-8-1-3 5 2 9 8 14 6-5 11-9 8-14z" />
  ),
  volume: (
    <>
      <path d="m4 9 4 0 5-5v16l-5-5H4zM16 9q3 3 0 6m3-9q6 6 0 12" />
    </>
  ),
  grip: (
    <>
      <path
        d="M9 6h.1M15 6h.1M9 12h.1M15 12h.1M9 18h.1M15 18h.1"
        strokeWidth="3.5"
      />
    </>
  ),
  menu: (
    <>
      <path d="M3 6h18M3 12h18M3 18h18" />
    </>
  ),
  logout: (
    <>
      <path d="M10 4H4v16h6m-2-8h13m-5-5 5 5-5 5" />
    </>
  ),
};
export function Icon({ name }: { name: string }) {
  return (
    <svg
      aria-hidden="true"
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {paths[name] ?? paths.player}
    </svg>
  );
}
