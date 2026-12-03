import type { CSSProperties } from 'react';
const paths = {
  film: 'M3 5h18v14H3z M7 5v14M17 5v14M3 9h4m-4 5h4m10-5h4m-4 5h4',
  folder: 'M3 7V5a1 1 0 0 1 1-1h5l2 3h8a2 2 0 0 1 2 2v10H3z',
  layers: 'm12 3 9 5-9 5-9-5z M3 12l9 5 9-5 M3 16l9 5 9-5',
  cc: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z M10.4 10a2.7 2.7 0 1 0 0 4m7-4a2.7 2.7 0 1 0 0 4',
  sliders: 'M4 7h6m4 0h6M4 17h10m4 0h2 M10 4v6m4 4v6',
  spark:
    'm12 3 1.85 5.25L19 10l-5.15 1.8L12 17l-1.9-5.2L5 10l5.1-1.75z M19 15l.9 2.3L22 18l-2.1.75L19 21l-.85-2.25L16 18l2.15-.7z',
  wave: 'M3 10v4m3-7v10m3-13v16m3-12v8m3-11v14m3-9v4m3-6v8',
  plus: 'M12 5v14M5 12h14',
  chev: 'm8 10 4 4 4-4',
  right: 'm9 6 6 6-6 6',
  up: 'M12 19V5m-6 6 6-6 6 6',
  export: 'M12 15V3m-4 4 4-4 4 4 M4 13v6a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-6',
  keyboard: 'M3 5h18v14H3z M6 9h.5m3.4 0h.5m3.4 0h.5m3.4 0h.5M6 12h.5m3.4 0h.5m3.4 0h.5m3.4 0h.5M8 15h8',
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.5M3 12h.5M3 18h.5',
  check: 'm4 12 5 5L20 6',
  x: 'm6 6 12 12M18 6 6 18',
  clock: 'M12 3a9 9 0 1 0 .1 0m0 4v5l3 2',
  disk: 'M4 4h13l3 3v13H4z M8 4v6h8V4M8 20v-6h8v6',
  play: 'm7 4 13 8-13 8z',
  panel: 'M3 4h18v16H3z M9 4v16',
  cut: 'm4 4 15 15 M4 20 19 5 M6 7a2.5 2.5 0 1 0-.1 0m.1 10a2.5 2.5 0 1 1-.1 0',
  trash: 'M4 6h16m-12 0V3h8v3M6 6l1 14h10l1-14m-8 3v7m4-7v7',
  arrowleft: 'm12 5-7 7 7 7M5 12h15',
  arrowright: 'm12 5 7 7-7 7m7-7H4',
  help: 'M12 3a9 9 0 1 0 .1 0 M9 9a3 3 0 0 1 6 0c0 2-3 2.5-3 5m0 3h.1',
  laptop: 'M4 4h16v12H4z M2 20h20',
  volume: 'M3 9h4l5-4v14l-5-4H3z M16 8a6 6 0 0 1 0 8',
  focus: 'M4 9V4h5 M15 4h5v5 M20 15v5h-5 M9 20H4v-5 M9 9h6v6H9z',
  agent: 'M12 3v3 M6 8h12v10H6z M9.5 12h.01 M14.5 12h.01 M3 12v3 M21 12v3',
} satisfies Record<string, string>;
export type IconName = keyof typeof paths;
export function Icon({ name, size = 18, style }: { name: IconName; size?: number; style?: CSSProperties }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={style}
    >
      <path d={paths[name]} />
    </svg>
  );
}
export function Brand() {
  return (
    <div className="ed-brand" aria-label="Theia">
      <svg viewBox="0 0 36 36" width="16" height="16" aria-hidden="true" fill="currentColor">
        <path d="m5 5 9 .1-6 9.4H.6zM18 5h13.3l-6 9.5H12zM4 18h28v9a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4z" />
      </svg>
      <b>Theia</b>
    </div>
  );
}
