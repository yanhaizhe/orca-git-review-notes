// Only these static paths are used in the isolated editor. The host panel uses Orca's icons.
const paths = {
  file: 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z M14 3v6h6 M8 13h8 M8 17h6',
  note: 'M6 3.5h12a3 3 0 0 1 3 3V15a3 3 0 0 1-3 3H8l-5 3v-14.5a3 3 0 0 1 3-3z',
  add: 'M6 3.5h12a3 3 0 0 1 3 3V15a3 3 0 0 1-3 3H8l-5 3v-14.5a3 3 0 0 1 3-3z M9 11h6 M12 8v6',
  filter: 'M3 6h4 M11 6h10 M7 4v4 M3 12h10 M17 12h4 M17 10v4 M3 18h6 M13 18h8 M9 16v4',
  refresh: 'M20 9a8 8 0 0 0-14-3L3 9m0-5v5h5 M4 15a8 8 0 0 0 14 3l3-3m0 5v-5h-5',
  reply: 'M10 5 3 12l7 7v-4c5 0 8 0 11 4-1-8-5-10-11-10z',
  check: 'M4 12.5 9 17.5 20 6.5',
  reopen: 'M4 10V4 M4 10h6 M4 10a8 8 0 1 1 2 8',
  edit: 'm4 16-1 5 5-1L20 8a2.8 2.8 0 0 0-4-4z M14 6l4 4',
  trash: 'M3 6h18 M9 6V3h6v3 M6 6l1 14h10l1-14 M10 10v6 M14 10v6',
  history: 'M3 11a9 9 0 1 1 2 7 M3 5v6h6 M12 7v5l3 2',
  enter: 'M20 5v6a3 3 0 0 1-3 3H4m5-5-5 5 5 5',
  down: 'm6 9 6 6 6-6'
}

export type IconName = keyof typeof paths

export function icon(name: IconName): string {
  return `<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`
}
