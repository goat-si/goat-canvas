import type { ReactNode } from "react";

/** One grid (16), one line (1.5), square geometry. */
const PATHS = {
  play: <path d="M4 2.5 13 8l-9 5.5z" />,
  component: <path d="m8 1 2.5 2.5L8 6 5.5 3.5zM3.5 5.5 6 8l-2.5 2.5L1 8zM12.5 5.5 15 8l-2.5 2.5L10 8zM8 10l2.5 2.5L8 15l-2.5-2.5z" />,
  instance: <path d="m8 1.5 6.5 6.5L8 14.5 1.5 8z" />,
  select: <path d="M3.5 2.5 12.5 7 8.6 8.6 7 12.5z" />,
  hand: <path d="M5 8V4a1 1 0 0 1 2 0v3-4.5a1 1 0 0 1 2 0V7 3.5a1 1 0 0 1 2 0V8 5.500a1 1 0 0 1 2 0V9.500a4.500 4.500 0 0 1-4.500 4.500C6 14 5 13 4 11L2.700 8.700a1 1 0 0 1 1.700-1z" />,
  frame: <path d="M4.500 1.500v13M11.500 1.500v13M1.500 4.500h13M1.500 11.500h13" />,
  box: <rect x="2.500" y="2.500" width="11" height="11" rx="1.500" />,
  text: <path d="M3 4.500v-2h10v2M8 2.500v11M6 13.500h4" />,
  comment: <path d="M2.500 2.500h11v8.500H8l-3 2.800V11H2.500z" />,
  undo: <path d="M5.500 2.500 2.500 5.500l3 3M2.500 5.500h7a4 4 0 0 1 0 8H6" />,
  redo: <path d="m10.500 2.500 3 3-3 3M13.500 5.500h-7a4 4 0 0 0 0 8H10" />,
  sun: <><circle cx="8" cy="8" r="2.750" /><path d="M8 1.250v1.500M8 13.250v1.500M1.250 8h1.500M13.250 8h1.500M3.230 3.230l1.060 1.060M11.710 11.710l1.060 1.060M12.770 3.230l-1.060 1.060M4.290 11.710l-1.060 1.060" /></>,
  moon: <path d="M13.500 9.500A6 6 0 0 1 6.500 2.500a6 6 0 1 0 7 7z" />,
  system: <><rect x="1.750" y="2.500" width="12.500" height="8.500" rx="1" /><path d="M5.500 13.500h5" /></>,
  eye: <><path d="M1.500 8S4 3.500 8 3.500 14.500 8 14.500 8 12 12.500 8 12.500 1.500 8 1.500 8z" /><circle cx="8" cy="8" r="1.750" /></>,
  eyeOff: <path d="M1.500 8S4 3.500 8 3.500 14.500 8 14.500 8 12 12.500 8 12.500 1.500 8 1.500 8zM2.500 13.500l11-11" />,
  lock: <><rect x="3" y="7" width="10" height="6.500" rx="1" /><path d="M5.250 7V5a2.750 2.750 0 0 1 5.500 0v2" /></>,
  unlock: <><rect x="3" y="7" width="10" height="6.500" rx="1" /><path d="M5.250 7V5a2.750 2.750 0 0 1 5.300-1" /></>,
  chevron: <path d="m6 4 4 4-4 4" />,
  plus: <path d="M8 3v10M3 8h10" />,
  minus: <path d="M3 8h10" />,
  close: <path d="m4 4 8 8M12 4l-8 8" />,
  search: <><circle cx="7" cy="7" r="4.250" /><path d="m10.250 10.250 3.250 3.250" /></>,
  up: <path d="M8 13V3M4 7l4-4 4 4" />,
  down: <path d="M8 3v10M4 9l4 4 4-4" />,
  copy: <><rect x="5.500" y="5.500" width="8" height="8" rx="1" /><path d="M3.500 10.500h-1v-8h8v1" /></>,
  trash: <path d="M2.500 4.500h11M6 4.500v-2h4v2M4 4.500l.500 9h7l.500-9" />,
  code: <path d="M5 4.500 1.500 8 5 11.500M11 4.500 14.500 8 11 11.500" />,
  send: <path d="M8 13.500v-11M3.500 7 8 2.500 12.500 7" />,
  image: <><rect x="2" y="2.500" width="12" height="11" rx="1" /><path d="m2 11 3.500-3.500 3 3 2-2 3.500 3.500M10.500 5.500h.010" /></>,
  layers: <path d="m8 2 6 3.250-6 3.250-6-3.250zM2 8.750 8 12l6-3.250" />,
  sliders: <path d="M2 4.500h6M11.500 4.500H14M2 11.500h2.500M8 11.500h6M9.750 2.750v3.500M6.250 9.750v3.500" />,
  row: <path d="M2.500 3.500v9M6.500 5.500h3v5h-3zM13.500 3.500v9" />,
  check: <path d="m3 8.500 3.250 3.250L13 5" />,
  alignLeft: <path d="M2.500 2v12M5.500 5.250h8M5.500 10.750h5" />,
  alignCenter: <path d="M8 2v12M3.500 5.250h9M5 10.750h6" />,
  alignRight: <path d="M13.500 2v12M2.500 5.250h8M5.500 10.750h5" />,
  alignTop: <path d="M2 2.500h12M5.250 5.500v8M10.750 5.500v5" />,
  alignMiddle: <path d="M2 8h12M5.250 3.500v9M10.750 5v6" />,
  alignBottom: <path d="M2 13.500h12M5.250 2.500v8M10.750 5.500v5" />,
  spreadX: <path d="M2.500 2.500v11M13.500 2.500v11M8 5v6" />,
  spreadY: <path d="M2.500 2.500h11M2.500 13.500h11M5 8h6" />,
  textLeft: <path d="M2.500 4h11M2.500 8h6.500M2.500 12h9" />,
  textCenter: <path d="M2.500 4h11M4.750 8h6.500M3.500 12h9" />,
  textRight: <path d="M2.500 4h11M7 8h6.500M4.500 12h9" />,
  textJustify: <path d="M2.500 4h11M2.500 8h11M2.500 12h11" />,
  corners: <path d="M2.500 6V5A2.500 2.500 0 0 1 5 2.500h1M10 2.500h1A2.500 2.500 0 0 1 13.500 5v1M13.500 10v1a2.500 2.500 0 0 1-2.500 2.500h-1M6 13.500H5A2.500 2.500 0 0 1 2.500 11v-1" />,
  download: <path d="M8 2.500v7.500M4.750 6.750 8 10l3.250-3.250M2.500 13.500h11" />,
  file: <path d="M3.500 1.750h5.500l3.500 3.500v9h-9zM9 1.750v3.500h3.500" />,
  pencil: <path d="M10.750 2.750l2.500 2.500-7.750 7.750-3 .5.5-3z" />,
  command: <path d="M6 6h4v4H6zM6 6H4.500A1.750 1.750 0 1 1 6 4.500zM10 6V4.500A1.750 1.750 0 1 1 11.500 6zM10 10h1.500A1.750 1.750 0 1 1 10 11.500zM6 10v1.500A1.750 1.750 0 1 1 4.500 10z" />,
  block: <path d="M2.500 2.500h11v4h-11zM2.500 9.500h4v4h-4zM9.500 9.500h4v4h-4z" />,
  link: <path d="M6.500 9.500 9.500 6.500M7 4.500l1.500-1.500a2.830 2.830 0 0 1 4 4L11 8.500M9 11.500 7.500 13a2.830 2.830 0 0 1-4-4L5 7.500" />,
  map: <><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" /><path d="M5 6h4v4H5zM12 6v1" /></>,
  fit: <path d="M2.500 5.500v-3h3M10.500 2.500h3v3M13.500 10.500v3h-3M5.500 13.500h-3v-3" />,
  more: <><circle cx="3.25" cy="8" r="1.15" fill="currentColor" stroke="none" /><circle cx="8" cy="8" r="1.15" fill="currentColor" stroke="none" /><circle cx="12.75" cy="8" r="1.15" fill="currentColor" stroke="none" /></>,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof PATHS;

export function Icon({ name }: { readonly name: IconName }) {
  return (
    <svg className="icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {PATHS[name]}
    </svg>
  );
}
