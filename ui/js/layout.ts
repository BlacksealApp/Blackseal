export interface Box {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Layout {
  boxes: Box[];
  custom: boolean;
  scroll: boolean;
  rows: number;
}
export interface Size {
  w: number;
  h: number;
}
export type Axis = "x" | "y";
export interface Edge {
  axis: Axis;
  at: number;
  before: Box[];
  after: Box[];
  from: number;
  to: number;
}
export const MIN_W = 220;
export const MIN_H = 150;
const SNAP = 7;
const CLOSE = 0.0006;
const AXIS = { x: { p: "x", s: "w", q: "y", t: "h" }, y: { p: "y", s: "h", q: "x", t: "w" } } as const;
const near = (a: number, b: number) => Math.abs(a - b) < CLOSE;
export const copyOf = <T>(value: T) => structuredClone(value);
export const fresh = (scroll = false) => ({ boxes: [] as Box[], custom: false, scroll, rows: 1 });

export function edgeOf(boxes: Box[], box: Box, axis: Axis, line = false): Edge | null {
  const { p, s, q, t } = AXIS[axis],
    at = box[p] + box[s];
  if (at > 1 - CLOSE) return null;
  const meets = (a: Box, b: Box) => Math.min(a[q] + a[t], b[q] + b[t]) - Math.max(a[q], b[q]) > (line ? -CLOSE : CLOSE);
  const before = [box],
    after: Box[] = [];
  for (let grew = true; grew; ) {
    grew = false;
    for (const b of boxes) {
      if (!after.includes(b) && near(b[p], at) && before.some((o) => meets(o, b))) {
        after.push(b);
        grew = true;
      }
      if (!before.includes(b) && near(b[p] + b[s], at) && after.some((o) => meets(o, b))) {
        before.push(b);
        grew = true;
      }
    }
  }
  if (!after.length) return null;
  return { axis, at, before, after, from: Math.min(...before.map((b) => b[q])), to: Math.max(...before.map((b) => b[q] + b[t])) };
}
export function edges(boxes: Box[]) {
  const out = new Map<string, Edge>();
  for (const axis of ["x", "y"] as const)
    for (const b of boxes) {
      const e = edgeOf(boxes, b, axis);
      if (e) out.set(axis + ":" + e.before.map((o) => o.id).sort().join("+"), e);
    }
  return out;
}
export function corners(boxes: Box[]) {
  const out: { x: number; y: number; left: string; above: string }[] = [];
  for (const b of boxes)
    for (const [x, y] of [[b.x, b.y], [b.x + b.w, b.y], [b.x, b.y + b.h], [b.x + b.w, b.y + b.h]] as const) {
      if (x < CLOSE || y < CLOSE || x > 1 - CLOSE || y > 1 - CLOSE) continue;
      if (out.some((c) => near(c.x, x) && near(c.y, y))) continue;
      const left = boxes.find((o) => near(o.x + o.w, x) && o.y < y + CLOSE && o.y + o.h > y - CLOSE),
        above = boxes.find((o) => near(o.y + o.h, y) && o.x < x + CLOSE && o.x + o.w > x - CLOSE);
      if (left && above) out.push({ x, y, left: left.id, above: above.id });
    }
  return out;
}
export function moveEdge(e: Edge, at: number, px: number, snapTo: number[] = []) {
  const { p, s } = AXIS[e.axis],
    min = (e.axis === "x" ? MIN_W : MIN_H) / px;
  const low = Math.max(...e.before.map((b) => b[p])) + min,
    high = Math.min(...e.after.map((b) => b[p] + b[s])) - min;
  if (low > high) return;
  const mate = snapTo.filter((v) => Math.abs(v - at) * px < SNAP).sort((a, b) => Math.abs(a - at) - Math.abs(b - at))[0];
  const v = Math.max(low, Math.min(high, mate ?? at));
  for (const b of e.before) b[s] = v - b[p];
  for (const b of e.after) {
    const end = b[p] + b[s];
    b[p] = v;
    b[s] = end - v;
  }
}
export function guides(boxes: Box[], e: Edge) {
  const { p, s } = AXIS[e.axis];
  return boxes
    .flatMap((b) => [e.after.includes(b) ? null : b[p], e.before.includes(b) ? null : b[p] + b[s]])
    .filter((v): v is number => v !== null && v > CLOSE && v < 1 - CLOSE);
}
export function middle(e: Edge) {
  const { p, s } = AXIS[e.axis];
  return (Math.max(...e.before.map((b) => b[p])) + Math.min(...e.after.map((b) => b[p] + b[s]))) / 2;
}
export const endOf = (e: Edge) => e.before[0]![AXIS[e.axis].p] + e.before[0]![AXIS[e.axis].s];

export function removeBox(boxes: Box[], id: string) {
  const r = boxes.find((b) => b.id === id);
  if (!r) return true;
  const rest = boxes.filter((b) => b !== r),
    sides: { p: "x" | "y"; s: "w" | "h"; end: boolean; next: Box[] }[] = [];
  for (const axis of ["y", "x"] as const) {
    const { p, s, q, t } = AXIS[axis];
    const inside = (b: Box) => b[q] > r[q] - CLOSE && b[q] + b[t] < r[q] + r[t] + CLOSE,
      touches = (b: Box) => Math.min(b[q] + b[t], r[q] + r[t]) - Math.max(b[q], r[q]) > CLOSE;
    for (const end of [false, true]) {
      const next = rest.filter((b) => near(end ? b[p] : b[p] + b[s], end ? r[p] + r[s] : r[p]) && touches(b));
      if (next.length && next.every(inside)) sides.push({ p, s, end, next });
    }
  }
  boxes.splice(boxes.indexOf(r), 1);
  if (!sides.length) return !rest.length;
  const { p, s, end, next } = sides.sort((a, b) => a.next.length - b.next.length)[0]!;
  for (const b of next) {
    if (end) b[p] = r[p];
    b[s] += r[s];
  }
  return true;
}
export function arrange(l: Layout, ids: string[]) {
  const n = ids.length;
  if (l.scroll) {
    l.rows = Math.max(1, Math.ceil(n / 2));
    l.boxes = ids.map((id, i) => {
      const alone = n % 2 === 1 && i === n - 1;
      return { id, x: i % 2 ? 0.5 : 0, y: (i >> 1) / l.rows, w: alone ? 1 : 0.5, h: 1 / l.rows };
    });
    return;
  }
  const across = n <= 2 ? n : n <= 4 ? 2 : 3,
    columns = Array.from({ length: across }, (): string[] => []);
  if (n === 3) {
    columns[0] = [ids[0]!];
    columns[1] = [ids[1]!, ids[2]!];
  } else ids.forEach((id, i) => columns[i % across]!.push(id));
  const widths = n === 3 ? [0.575, 0.425] : columns.map(() => 1 / across);
  let x = 0;
  l.boxes = columns.flatMap((column, i) => {
    const at = x;
    x += widths[i]!;
    return column.map((id, row) => ({ id, x: at, y: row / column.length, w: widths[i]!, h: 1 / column.length }));
  });
}
export function addBox(l: Layout, id: string, size: Size) {
  const last = l.boxes.find((b) => b.x < CLOSE && b.w > 1 - CLOSE && b.y + b.h > 1 - CLOSE);
  if (l.scroll && !last) {
    const share = l.rows / (l.rows + 1);
    for (const b of l.boxes) {
      b.y *= share;
      b.h *= share;
    }
    l.boxes.push({ id, x: 0, y: share, w: 1, h: 1 - share });
    l.rows++;
    return;
  }
  const host = (l.scroll && last) || l.boxes.reduce((best, b) => (b.w * b.h > best.w * best.h + CLOSE ? b : best));
  if (l.scroll || host.w * size.w >= host.h * size.h) {
    host.w /= 2;
    l.boxes.push({ ...host, id, x: host.x + host.w });
  } else {
    host.h /= 2;
    l.boxes.push({ ...host, id, y: host.y + host.h });
  }
}
export const readingOrder = (boxes: Box[]) =>
  [...boxes].sort((a, b) => (Math.abs(a.y - b.y) > 0.02 ? a.y - b.y : a.x - b.x)).map((b) => b.id);
export function fit(l: Layout, ids: string[], size: Size) {
  const kept = l.boxes.filter((b) => ids.includes(b.id)).length;
  if (!l.custom || !kept) {
    l.custom = false;
    arrange(l, ids);
    return ids;
  }
  const gone = l.boxes.map((b) => b.id).filter((id) => !ids.includes(id));
  if (!gone.every((id) => removeBox(l.boxes, id))) {
    arrange(l, ids);
    return ids;
  }
  for (const id of ids) if (!l.boxes.some((b) => b.id === id)) addBox(l, id, size);
  if (l.scroll) l.rows = Math.min(l.rows, Math.max(1, Math.ceil(ids.length / 2)));
  return readingOrder(l.boxes);
}
export function dropped(from: Box[], id: string, targetId: string, zone: string, size: Size) {
  const boxes = copyOf(from),
    me = boxes.find((b) => b.id === id),
    it = boxes.find((b) => b.id === targetId);
  if (!me || !it) return null;
  if (zone === "replace") {
    me.id = targetId;
    it.id = id;
    return boxes;
  }
  if (!removeBox(boxes, id)) return null;
  const x = zone === "left" || zone === "right",
    { p, s } = AXIS[x ? "x" : "y"];
  it[s] /= 2;
  if (it[s] * (x ? size.w : size.h) < (x ? MIN_W : MIN_H)) return null;
  const mine = { ...it, id };
  if (zone === "left") it[p] += it[s];
  else mine[p] += mine[s];
  boxes.push(mine);
  return boxes;
}
export function crowd(boxes: Box[], axis: Axis) {
  const { q, t } = AXIS[axis];
  return Math.max(1, ...boxes.map((b) => boxes.filter((o) => o[q] < b[q] + b[t] / 2 && o[q] + o[t] > b[q] + b[t] / 2).length));
}
