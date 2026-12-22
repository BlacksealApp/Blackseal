export interface Point {
  name: string;
  degree: number;
  x?: number;
  y?: number;
}
export function linksOf(text: unknown) {
  const names: string[] = [];
  for (const m of String(text).matchAll(/\[\[([^\]\n|#]+)/g)) names.push(m[1]!.trim().toLowerCase());
  return names;
}
export function connect(notes: { name: string; text?: string }[]) {
  const index = new Map<string, { name: string; text?: string }>();
  for (const n of notes) {
    index.set(n.name.toLowerCase(), n);
    const base = n.name.split("/").pop()!.toLowerCase();
    if (!index.has(base)) index.set(base, n);
  }
  const seen = new Set(),
    edges: [string, string][] = [];
  for (const n of notes)
    for (const link of linksOf(n.text)) {
      const to = index.get(link) || index.get(link.split("/").pop()!);
      if (!to || to === n) continue;
      const key = [n.name, to.name].sort().join("\n");
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push([n.name, to.name]);
    }
  return edges;
}
export function spread(names: string[], edges: [string, string][]) {
  const points = new Map(names.map(name => [name, { name, degree: 0 } as Point]));
  const pairs = edges.map(([a, b]) => [points.get(a), points.get(b)]).filter(([a, b]) => a && b) as [Point, Point][];
  for (const [a, b] of pairs) {
    a.degree++;
    b.degree++;
  }
  const notes: Point[] = [], other: Point[] = [];
  for (const p of points.values()) (p.name.startsWith("Notes/") ? notes : other).push(p);
  notes.sort((a, b) => b.degree - a.degree);
  other.sort((a, b) => a.name.localeCompare(b.name));
  const groups = [notes, other].filter(g => g.length);
  const cols = Math.max(4, Math.ceil(Math.sqrt(names.length / 2)));
  let left = 0;
  const split = Math.min(cols - 1, Math.max(1, Math.round(cols * notes.length / names.length)));
  for (const group of groups) {
    const width = groups.length === 1 ? cols : group === notes ? split : cols - split;
    const rows = Math.ceil(group.length / width);
    group.forEach((p, i) => {
      const n = Math.min(width, group.length - Math.floor(i / width) * width);
      const x = (i % width) - (n - 1) / 2;
      p.x = (left + width / 2) * 180 + x * 180;
      p.y = (Math.floor(i / width) - (rows - 1) / 2) * Math.min(104, Math.max(54, 280 / rows)) + (i % width % 2) * 18;
    });
    if (group === notes && width >= 3 && notes.length >= 3 && notes.length <= 7) {
      group.forEach((p, i) => {
        const angle = (i - 1) * 2 * Math.PI / (notes.length - 1) - Math.PI / 2;
        p.x = width * 90 + (i ? Math.cos(angle) * 180 : 0);
        p.y = i ? Math.sin(angle) * 122 : 0;
      });
    }
    left += width;
  }
  return { points, pairs };
}
