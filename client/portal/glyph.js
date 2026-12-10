// The team glyph and Home's team panel for any number of teams from 1 to 6 (PORTAL.md "How the portal
// looks"). No imports, so test-portal.mjs checks it directly.
//
// One rule everywhere: teams fill two columns in order, and an odd last team spans both. With 2, 3, or 4
// teams the cells meet at one point, the sun sits there, and each cell's corner (or edge) at that point
// is cut so the cells leave the same small diamond the tracker's four-cell light sensor has. With 1, 5,
// or 6 teams there is no single meeting point, so the cells are plain and the panel has no sun.

// Paths in a 32 grid: cells 12 wide with a 2 gap, outer corners rounded 1.5.
const FOUR = [
  'M3 4.5A1.5 1.5 0 0 1 4.5 3H15v8l-4 4H4.5A1.5 1.5 0 0 1 3 13.5z',
  'M17 3h10.5A1.5 1.5 0 0 1 29 4.5V15h-8l-4-4z',
  'M3 18.5A1.5 1.5 0 0 1 4.5 17H11l4 4v8H4.5A1.5 1.5 0 0 1 3 27.5z',
  'M21 17h8v10.5a1.5 1.5 0 0 1-1.5 1.5H17v-8z',
];
// Two halves, each cut where they meet in the middle.
const TWO = [
  'M3 4.5A1.5 1.5 0 0 1 4.5 3H15v8l-4 4v2l4 4v8H4.5A1.5 1.5 0 0 1 3 27.5z',
  'M17 3h10.5A1.5 1.5 0 0 1 29 4.5v23a1.5 1.5 0 0 1-1.5 1.5H17v-8l4-4v-2l-4-4z',
];
// The bottom row as one wide cell, cut at the middle of its top edge.
const WIDE_BOTTOM = 'M3 18.5A1.5 1.5 0 0 1 4.5 17H11l4 4h2l4-4h8v10.5a1.5 1.5 0 0 1-1.5 1.5h-23A1.5 1.5 0 0 1 3 27.5z';
const n2 = (v) => Math.round(v * 100) / 100;
const rect = (x, y, w, h, r = 1.5) => `M${n2(x + r)} ${n2(y)}h${n2(w - 2 * r)}a${r} ${r} 0 0 1 ${r} ${r}v${n2(h - 2 * r)}a${r} ${r} 0 0 1-${r} ${r}h-${n2(w - 2 * r)}a${r} ${r} 0 0 1-${r}-${r}v-${n2(h - 2 * r)}a${r} ${r} 0 0 1 ${r}-${r}z`;

// The paths for each team's cell: an array with one entry per team, each a list of paths.
export function glyphCells(n) {
  n = Math.max(1, Math.min(6, Math.floor(Number(n) || 1)));
  if (n === 1) return [FOUR.slice()];   // one team: the whole sensor is theirs
  if (n === 2) return TWO.map((d) => [d]);
  if (n === 3) return [[FOUR[0]], [FOUR[1]], [WIDE_BOTTOM]];
  if (n === 4) return FOUR.map((d) => [d]);
  const rows = Math.ceil(n / 2), h = (26 - 2 * (rows - 1)) / rows;
  return Array.from({ length: n }, (_, i) => {
    const row = Math.floor(i / 2), wide = i === n - 1 && n % 2 === 1, y = 3 + row * (h + 2);
    return [wide ? rect(3, y, 26, h) : rect(i % 2 ? 17 : 3, y, 12, h)];
  });
}

// Where each team's cell goes in a two-column grid, which cut it gets (cut-<n>-<i>, see home.css), and
// whether the sun shows. Rows and columns are CSS grid lines.
export function panelLayout(n) {
  n = Math.max(1, Math.floor(Number(n) || 1));
  const sun = n >= 2 && n <= 4;
  const cells = Array.from({ length: n }, (_, i) => {
    const wide = i === n - 1 && n % 2 === 1;
    return { row: Math.floor(i / 2) + 1, col: wide ? '1 / -1' : String((i % 2) + 1), wide, cut: sun ? `cut-${n}-${i}` : '' };
  });
  return { n, sun, cls: 'n' + n, cells };
}
