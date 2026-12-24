const dots = (axis: number[], radius: number) =>
  axis.flatMap(x => axis.map(y => `<circle cx="${x}" cy="${y}" r="${radius}"/>`)).join("");
const fill = (art: string) => `<g fill="currentColor" stroke="none">${art}</g>`;

export const marks = [
  ["Dots", fill(dots([15, 50, 85], 10))],
  ["Corners", fill(dots([15, 85], 11))],
  ["Rows", '<path d="M15 15H85M15 50H85M15 85H85"/>'],
  ["Columns", '<path d="M15 15V85M50 15V85M85 15V85"/>'],
  ["Hatch", '<path d="M15 85L85 15M15 50L50 15M50 85L85 50"/>'],
  ["Cross", '<path d="M15 15L85 85M15 85L85 15"/>'],
  ["Plus", '<path d="M15 50H85M50 15V85"/>'],
  ["Frame", '<rect x="15" y="15" width="70" height="70"/>'],
  ["Ring", '<circle cx="50" cy="50" r="35"/>'],
  ["Disc", fill('<circle cx="50" cy="50" r="20"/>')],
  ["Asterisk", '<path d="M15 50H85M50 15V85M15 15L85 85M15 85L85 15"/>'],
  ["Block", fill('<rect x="32.5" y="32.5" width="35" height="35"/>')],
] as const;

export function glyph(ids: number[]) {
  return `<g transform="translate(2 2) scale(.2)" stroke-width="15">${ids.map(i => marks[i]![1]).join("")}</g>`;
}

export const stacks = [
  [4, 8], [1, 6], [8, 9], [0], [10],
  [1, 8], [4], [7, 9], [1, 11], [3, 5],
  [5, 8], [1, 9], [2, 3], [6, 8], [4, 7],
  [1, 8, 10], [5, 7, 9], [0, 2, 3], [4, 7, 11], [1, 4],
];

export const GLYPHS = Object.fromEntries(stacks.map(ids => ["glyph-" + ids.join("-"), glyph(ids)]));
const keys = Object.keys(GLYPHS);
export function randomGlyph(previous?: string) {
  const choices = keys.filter(key => key !== previous);
  return choices[Math.floor(Math.random() * choices.length)]!;
}

export function defaultGlyph(id: string) {
  let hash = 0;
  for (const char of id) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return keys[hash % keys.length]!;
}
