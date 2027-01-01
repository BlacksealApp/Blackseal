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
function folderKey(name: string) {
  const slash = name.indexOf("/");
  return slash > 0 ? name.slice(0, slash) : "Other";
}
export function spread(names: string[], edges: [string, string][]) {
  const points = new Map(names.map(name => [name, { name, degree: 0, x: 0, y: 0 } as Point]));
  const pairs = edges.map(([a, b]) => [points.get(a), points.get(b)]).filter(([a, b]) => a && b) as [Point, Point][];
  for (const [a, b] of pairs) {
    a.degree++;
    b.degree++;
  }
  const all = [...points.values()].sort((a, b) => a.name.localeCompare(b.name));
  const n = all.length;
  if (!n) return { points, pairs };
  if (n === 1) return { points, pairs };
  const folders = [...new Set(all.map(p => folderKey(p.name)))];
  const anchors = new Map<string, [number, number]>();
  const ringR = Math.max(120, Math.sqrt(n) * 48);
  folders.forEach((f, i) => {
    const a = (i / Math.max(1, folders.length)) * Math.PI * 2 - Math.PI / 2;
    anchors.set(f, folders.length === 1 ? [0, 0] : [Math.cos(a) * ringR * 0.55, Math.sin(a) * ringR * 0.42]);
  });
  const byFolder = new Map<string, number>();
  all.forEach((p, idx) => {
    const fk = folderKey(p.name);
    const local = byFolder.get(fk) || 0;
    byFolder.set(fk, local + 1);
    const [ax, ay] = anchors.get(fk)!;
    const angle = local * 2.399963229728653 + idx * 0.01;
    const r = 28 + Math.sqrt(local + 1) * 34;
    p.x = ax + Math.cos(angle) * r;
    p.y = ay + Math.sin(angle) * r;
  });
  const disp = new Map(all.map(p => [p, { x: 0, y: 0 }]));
  const ideal = Math.max(92, Math.min(148, 460 / Math.sqrt(n)));
  const repel = ideal * ideal * 1.15;
  const iterations = Math.min(200, Math.max(120, n * 4));
  for (let step = 0; step < iterations; step++) {
    const temp = Math.max(1.5, (1 - step / iterations) * 36);
    for (const p of all) {
      const d = disp.get(p)!;
      d.x = 0;
      d.y = 0;
    }
    for (let i = 0; i < n; i++) {
      const a = all[i]!;
      const da = disp.get(a)!;
      for (let j = i + 1; j < n; j++) {
        const b = all[j]!;
        const db = disp.get(b)!;
        let dx = a.x! - b.x!;
        let dy = a.y! - b.y!;
        let dist = Math.hypot(dx, dy);
        if (dist < 0.01) {
          dx = Math.cos(i + j) * 0.5;
          dy = Math.sin(i + j) * 0.5;
          dist = 0.5;
        }
        const weight = 1 + Math.min(a.degree + b.degree, 8) * 0.14;
        const f = (repel * weight) / (dist * dist);
        const fx = (dx / dist) * f;
        const fy = (dy / dist) * f;
        da.x += fx;
        da.y += fy;
        db.x -= fx;
        db.y -= fy;
      }
    }
    for (const [a, b] of pairs) {
      const dx = b.x! - a.x!;
      const dy = b.y! - a.y!;
      const dist = Math.max(0.01, Math.hypot(dx, dy));
      const f = ((dist - ideal * 0.92) / ideal) * 2.4;
      const fx = (dx / dist) * f;
      const fy = (dy / dist) * f;
      const da = disp.get(a)!;
      const db = disp.get(b)!;
      da.x += fx;
      da.y += fy;
      db.x -= fx;
      db.y -= fy;
    }
    for (const p of all) {
      const d = disp.get(p)!;
      const [ax, ay] = anchors.get(folderKey(p.name))!;
      const anchorPull = p.degree ? 0.018 : 0.045;
      d.x += (ax - p.x!) * anchorPull - p.x! * 0.014;
      d.y += (ay - p.y!) * anchorPull - p.y! * 0.022;
      const len = Math.hypot(d.x, d.y);
      if (len > 0.001) {
        const move = Math.min(len, temp);
        p.x = p.x! + (d.x / len) * move;
        p.y = p.y! + (d.y / len) * move;
      }
    }
  }
  const minGap = 62;
  for (let pass = 0; pass < 18; pass++) {
    for (let i = 0; i < n; i++) {
      const a = all[i]!;
      for (let j = i + 1; j < n; j++) {
        const b = all[j]!;
        let dx = b.x! - a.x!;
        let dy = b.y! - a.y!;
        const dist = Math.hypot(dx, dy);
        if (dist >= minGap) continue;
        if (dist < 0.01) {
          dx = Math.cos(i * 1.7 + j);
          dy = Math.sin(i * 1.7 + j);
        }
        const push = (minGap - dist) * 0.5;
        const nx = dx / Math.max(0.01, dist);
        const ny = dy / Math.max(0.01, dist);
        a.x = a.x! - nx * push;
        a.y = a.y! - ny * push;
        b.x = b.x! + nx * push;
        b.y = b.y! + ny * push;
      }
    }
  }
  let cx = 0, cy = 0;
  for (const p of all) {
    cx += p.x!;
    cy += p.y!;
  }
  cx /= n;
  cy /= n;
  for (const p of all) {
    p.x = Math.round((p.x! - cx) * 10) / 10;
    p.y = Math.round((p.y! - cy) * 10) / 10;
  }
  return { points, pairs };
}
