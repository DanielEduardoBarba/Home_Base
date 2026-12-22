/** Shared 24-unit strokes. The accompanying control supplies the accessible name. */
const paths = {
  add: 'M5 12h14M12 5v14',
  back: 'M20 12H4m7-7-7 7 7 7',
  next: 'M9 5l7 7-7 7',
  previous: 'M15 5l-7 7 7 7',
  down: 'm6 9 6 6 6-6',
  open: 'M5 19 19 5M6 5h13v13',
  close: 'M6 6l12 12M6 18 18 6',
  tiles: 'M3.5 3.5H10V10H3.5zM14 3.5h6.5V10H14zM3.5 14H10v6.5H3.5zM14 14h6.5v6.5H14z',
  list: 'M4 5.5h1M9 5.5h11M4 12h1M9 12h11M4 18.5h1M9 18.5h11',
  search: 'M16.75 10a6.75 6.75 0 1 1-13.5 0 6.75 6.75 0 0 1 13.5 0ZM15 15l6 6',
  filter: 'M3 7h4m4 0h10M3 17h10m4 0h4M7 7a2 2 0 1 1 4 0 2 2 0 1 1-4 0ZM13 17a2 2 0 1 1 4 0 2 2 0 1 1-4 0Z',
  sign: 'm4 15 12-12 4 4-12 12-5 1zM13 6l4 4M13 20h8',
  delete: 'M4 6h16m-11 0V3h6v3M6 6l1 15h10l1-15m-8 4v7m4-7v7',
  refresh: 'M20 10a8 8 0 1 0-1.5 7M20 4v6h-6',
  archive: 'M3 4h18v5H3zM5 9v11h14V9M10 13h4',
  factory: 'M12 2.5 22 8l-10 5.5L2 8zM2 12l10 5.5L22 12M2 16l10 5.5L22 16',
  work: 'M5 4.5h14A2 2 0 0 1 21 6.5v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2ZM7 9l3 3-3 3m6 0h4',
  agent: 'M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-7l-5 4v-4H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm2 6.5h.5m4.25 0h.5m4.25 0h.5',
  bots: 'M4 8h16v11H4zM2 12v3m20-3v3M12 8V4m-2 0h4m-5.5 8v2m7-2v2',
  team: 'M12 8a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0ZM2 20v-1a6.5 5 0 0 1 13 0v1m1-15a3.5 3.5 0 0 1 0 6.8M18 15a5 5 0 0 1 4 5',
  vision: 'M1.75 12S5.5 5 12 5s10.25 7 10.25 7S18.5 19 12 19 1.75 12 1.75 12Zm13.5 0a3.25 3.25 0 1 1-6.5 0 3.25 3.25 0 0 1 6.5 0Z',
  usage: 'M4 4v16h16M8.5 16v-5m5 5V5m5 11V8',
  cloud: 'M8 18H6a4 4 0 1 1 .2-8A6.25 6.25 0 0 1 18.4 9.5 4.25 4.25 0 0 1 18 18h-2m-4 2v-9m-3 3 3-3 3 3',
  settings: 'm10 2.7 4 0 .7 2.4 2.1 1.2 2.4-.5 2 3.5-1.7 1.8v2l1.7 1.7-2 3.5-2.4-.5-2.1 1.2-.7 2.4h-4L9.3 19l-2.1-1.2-2.4.5-2-3.5 1.7-1.7v-2L2.8 9.3l2-3.5 2.4.5 2.1-1.2ZM15.3 12a3.3 3.3 0 1 1-6.6 0 3.3 3.3 0 1 1 6.6 0Z',
  contingency: 'M10.5 4.4a1.7 1.7 0 0 1 3 0l8.1 14a1.6 1.6 0 0 1-1.45 2.35H3.85a1.6 1.6 0 0 1-1.45-2.35zM12 9v4.5m0 3.5v.2',
  access: 'M3 6h5m4 0h9M3 12h11m4 0h3M3 18h4m4 0h10M8 4v4h4V4zM14 10v4h4v-4zM7 16v4h4v-4z',
  shield: 'M12 2.5 20 6v5c0 5-4 8.5-8 10.5C8 19.5 4 16 4 11V6zM8.5 12l2.5 2.5 4.5-5',
  bell: 'M6 9.5a6 6 0 1 1 12 0c0 3.7 1.25 4.6 2 6a1 1 0 0 1-.9 1.5H4.9a1 1 0 0 1-.9-1.5c.75-1.4 2-2.3 2-6ZM10 20a2.5 2.5 0 0 0 4 0',
  ledger: 'M5 3.5h14v17H5zM9 8h6m-6 4h6m-6 4h3',
  spec: 'M5 20V4h9l5 5v11zM14 4v5h5M9 13h6m-6 3.5h4',
  progress: 'M3 18l5.5-6 4 3L21 6m-6 0h6v6',
  upload: 'M12 15V4m-4.5 4.5L12 4l4.5 4.5M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15',
  download: 'M12 4v11m-4.5-4.5L12 15l4.5-4.5M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15',
  more: 'M5.5 12h.01M12 12h.01M18.5 12h.01',
  rename: 'M4 20h4l10.5-10.5a2.1 2.1 0 0 0-4-4L4 16zM13.5 6.5l4 4',
  folderAdd: 'M3.5 6.5h5l2 2h10v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 2.5 18V8a1.5 1.5 0 0 1 1-1.5zM12 11.5v5m-2.5-2.5h5',
  fileAdd: 'M5 20V4h9l5 5v11zM14 4v5h5M12 11.5v5m-2.5-2.5h5',
}

export type ConsoleIconName = keyof typeof paths

export function ConsoleIcon({ name }: { name: ConsoleIconName }) {
  return (
    <svg className="hb-glyph" aria-hidden viewBox="0 0 24 24">
      <path d={paths[name]} />
    </svg>
  )
}

export function ConsoleMark() {
  return (
    <svg className="hb-mark" viewBox="0 0 32 32" fill="currentColor" aria-hidden>
      <path d="M16 1 30 9v5L16 6 2 14V9zM2 17l6-3.5V21l6 3.5v6L2 23.5zM30 17l-6-3.5V21l-6 3.5v6l12-7z" />
      <path d="m16 10 5 3v6l-5 3-5-3v-6z" opacity=".65" />
    </svg>
  )
}
