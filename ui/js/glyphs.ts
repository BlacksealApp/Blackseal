const dots = (axis: number[], radius: number) =>
  axis.flatMap(x => axis.map(y => `<circle cx="${x}" cy="${y}" r="${radius}"/>`)).join("");
const fill = (art: string) => `<g fill="currentColor" stroke="none">${art}</g>`;

export const marks: Record<number, readonly [string, string]> = {
  0: ["Dots", fill(dots([15, 50, 85], 10))],
  1: ["Corners", fill(dots([15, 85], 11))],
  2: ["Rows", '<path d="M15 15H85M15 50H85M15 85H85"/>'],
  3: ["Columns", '<path d="M15 15V85M50 15V85M85 15V85"/>'],
  4: ["Hatch", '<path d="M15 85L85 15M15 50L50 15M50 85L85 50"/>'],
  5: ["Cross", '<path d="M15 15L85 85M15 85L85 15"/>'],
  6: ["Plus", '<path d="M15 50H85M50 15V85"/>'],
  7: ["Frame", '<rect x="15" y="15" width="70" height="70"/>'],
  8: ["Ring", '<circle cx="50" cy="50" r="35"/>'],
  9: ["Disc", fill('<circle cx="50" cy="50" r="20"/>')],
  11: ["Block", fill('<rect x="32.5" y="32.5" width="35" height="35"/>')],
};

type Shape = { distance: (x: number, y: number) => number; edges?: [number, number, number][] };
const circle = (x: number, y: number, r: number, ring = false): Shape => ({
  distance: (px, py) => ring ? Math.abs(Math.hypot(px - x, py - y) - r) - 7.5 : Math.hypot(px - x, py - y) - r,
  edges: ring ? [[x, y, r - 7.5], [x, y, r + 7.5]] : [[x, y, r]],
});
const line = (ax: number, ay: number, bx: number, by: number): Shape => ({
  distance: (x, y) => {
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(x - ax - t * dx, y - ay - t * dy) - 7.5;
  },
});
const grid = (axis: number[], r: number) => axis.flatMap(x => axis.map(y => circle(x, y, r)));
const shapes: Record<number, Shape[]> = {
  0: grid([15, 50, 85], 10),
  1: grid([15, 85], 11),
  2: [15, 50, 85].map(y => line(15, y, 85, y)),
  3: [15, 50, 85].map(x => line(x, 15, x, 85)),
  4: [line(15, 85, 85, 15), line(15, 50, 50, 15), line(50, 85, 85, 50)],
  5: [line(15, 15, 85, 85), line(15, 85, 85, 15)],
  6: [line(15, 50, 85, 50), line(50, 15, 50, 85)],
  7: [line(15, 15, 85, 15), line(85, 15, 85, 85), line(85, 85, 15, 85), line(15, 85, 15, 15)],
  8: [circle(50, 50, 35, true)],
  9: [circle(50, 50, 20)],
  11: [{ distance: (x, y) => {
    const dx = Math.abs(x - 50) - 17.5, dy = Math.abs(y - 50) - 17.5;
    return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0);
  } }],
};
export const MIN_CURVE_CLEARANCE = 5;
export function isAllowedGlyph(ids: number[]) {
  if (!ids.length || ids.length > 3 || new Set(ids).size !== ids.length || ids.some(id => !marks[id])) return false;
  for (const id of ids) {
    const others = ids.filter(other => other !== id).flatMap(other => shapes[other]!);
    if (!others.length) continue;
    for (const shape of shapes[id]!) for (const [x, y, r] of shape.edges ?? []) {
      const samples = Array.from({ length: 360 }, (_, i) => {
        const angle = i * Math.PI / 180;
        return Math.min(...others.map(other => other.distance(x + Math.cos(angle) * r, y + Math.sin(angle) * r)));
      });
      const covered = samples.findIndex(d => d <= 0.05);
      if (covered < 0) {
        if (Math.max(...samples) < MIN_CURVE_CLEARANCE) return false;
        continue;
      }
      let peak = 0;
      for (let step = 1; step <= samples.length; step++) {
        const d = samples[(covered + step) % samples.length]!;
        if (d > 0.05) peak = Math.max(peak, d);
        else {
          if (peak > 0 && peak < MIN_CURVE_CLEARANCE) return false;
          peak = 0;
        }
      }
    }
  }
  return true;
}

export function glyph(ids: number[]) {
  if (!isAllowedGlyph(ids)) throw new RangeError("Glyph has unsupported marks or thin curved remnants");
  return `<g transform="translate(2 2) scale(.2)" stroke-width="15">${ids.map(i => marks[i]![1]).join("")}</g>`;
}

export const stacks = [
  [4, 8], [1, 6], [8, 9], [0], [5],
  [1, 8], [4], [7, 9], [1, 11], [3, 5],
  [5, 8], [1, 9], [2, 3], [6, 8], [4, 7],
  [7, 8], [5, 7, 9], [2, 3, 11], [4, 7, 11], [1, 4],
].filter(isAllowedGlyph);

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
