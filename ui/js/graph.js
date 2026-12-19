const STEPS = 260;
const REPEL = 5200;
const PULL = 0.018;
const SPRING = 0.05;
const REST = 110;

export function linksOf(text) {
  const names = [];
  for (const m of String(text).matchAll(/\[\[([^\]\n|#]+)/g)) names.push(m[1].trim().toLowerCase());
  return names;
}
export function connect(notes) {
  const index = new Map();
  for (const n of notes) {
    index.set(n.name.toLowerCase(), n);
    const base = n.name.split("/").pop().toLowerCase();
    if (!index.has(base)) index.set(base, n);
  }
  const seen = new Set(),
    edges = [];
  for (const n of notes)
    for (const link of linksOf(n.text)) {
      const to = index.get(link) || index.get(link.split("/").pop());
      if (!to || to === n) continue;
      const key = [n.name, to.name].sort().join("\n");
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push([n.name, to.name]);
    }
  return edges;
}
export function spread(names, edges) {
  const points = new Map(
    names.map((name, i) => {
      const angle = i * 2.39996,
        r = 26 * Math.sqrt(i + 1);
      return [name, { name, x: Math.cos(angle) * r, y: Math.sin(angle) * r, degree: 0 }];
    }),
  );
  const pairs = edges.map(([a, b]) => [points.get(a), points.get(b)]).filter(([a, b]) => a && b);
  for (const [a, b] of pairs) {
    a.degree++;
    b.degree++;
  }
  const all = [...points.values()];
  for (let step = 0; step < STEPS; step++) {
    const heat = 1 - step / STEPS;
    for (const p of all) {
      p.dx = -p.x * PULL;
      p.dy = -p.y * PULL;
    }
    for (let i = 0; i < all.length; i++)
      for (let j = i + 1; j < all.length; j++) {
        const a = all[i],
          b = all[j],
          x = a.x - b.x || 0.1,
          y = a.y - b.y || 0.1,
          d2 = Math.max(60, x * x + y * y),
          f = REPEL / d2 / Math.sqrt(d2);
        a.dx += x * f;
        a.dy += y * f;
        b.dx -= x * f;
        b.dy -= y * f;
      }
    for (const [a, b] of pairs) {
      const x = b.x - a.x,
        y = b.y - a.y,
        d = Math.hypot(x, y) || 1,
        f = ((d - REST) / d) * SPRING;
      a.dx += x * f;
      a.dy += y * f;
      b.dx -= x * f;
      b.dy -= y * f;
    }
    for (const p of all) {
      const speed = Math.hypot(p.dx, p.dy),
        most = 24 * heat + 1,
        k = speed > most ? most / speed : 1;
      p.x += p.dx * k;
      p.y += p.dy * k;
    }
  }
  return { points, pairs };
}
