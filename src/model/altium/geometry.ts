import type { Vec, Vertex } from "./pcbDoc"

// Altium's outlines as lines and arcs, in Altium's frame (millimetres, y up, angles counter-clockwise from +x).

export type Piece = { kind: "line"; a: Vec; b: Vec } | { kind: "arc"; a: Vec; mid: Vec; b: Vec; center: Vec; radius: number }

const DEG = Math.PI / 180

/** The point of a circle at an angle in degrees. */
export const onCircle = (c: Vec, r: number, deg: number): Vec => ({ x: c.x + r * Math.cos(deg * DEG), y: c.y + r * Math.sin(deg * DEG) })

export const dist = (a: Vec, b: Vec) => Math.hypot(a.x - b.x, a.y - b.y)

/** The sweep of an arc from `start` to `end` degrees counter-clockwise, in (0, 360]. */
export function sweepOf(start: number, end: number): number {
  let s = (((end - start) % 360) + 360) % 360
  if (s < 1e-9) s = 360
  return s
}

/** An arc of a circle from `start` degrees counter-clockwise by `sweep` degrees (negative: clockwise), as its two ends and middle. */
export function arcPiece(center: Vec, radius: number, start: number, sweep: number): Extract<Piece, { kind: "arc" }> {
  return { kind: "arc", a: onCircle(center, radius, start), mid: onCircle(center, radius, start + sweep / 2), b: onCircle(center, radius, start + sweep), center, radius }
}

/**
 * The closed outline of a list of vertices, as KiCad's Altium importer reads one: a plain vertex is a corner; a round one is an arc about its
 * centre from its start angle to its end angle, run from whichever end is nearer the vertex's own point. Consecutive pieces are joined by lines,
 * and the last back to the first. Arcs shorter than 0.2 degrees are lines.
 */
export function outlinePieces(vertices: readonly Vertex[]): Piece[] {
  const nodes: ({ kind: "point"; p: Vec } | Extract<Piece, { kind: "arc" }>)[] = []
  for (const v of vertices) {
    if (v.arc && v.radius > 0) {
      const sweep = sweepOf(v.start, v.end)
      const a = onCircle(v.center, v.radius, v.start)
      const b = onCircle(v.center, v.radius, v.end)
      if (sweep < 0.2 || dist(a, b) < 0.001) {
        const [p, q] = dist(a, v) < dist(b, v) ? [a, b] : [b, a]
        nodes.push({ kind: "point", p }, { kind: "point", p: q })
      } else if (dist(a, v) < dist(b, v)) nodes.push(arcPiece(v.center, v.radius, v.start, sweep))
      else nodes.push(arcPiece(v.center, v.radius, v.end, -sweep))
    } else nodes.push({ kind: "point", p: { x: v.x, y: v.y } })
  }
  const pieces: Piece[] = []
  const startOf = (n: (typeof nodes)[number]) => (n.kind === "point" ? n.p : n.a)
  const endOf = (n: (typeof nodes)[number]) => (n.kind === "point" ? n.p : n.b)
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]
    if (n.kind === "arc") pieces.push(n)
    const next = nodes[(i + 1) % nodes.length]
    const a = endOf(n)
    const b = startOf(next)
    if (dist(a, b) > 1e-6 && nodes.length > 1) pieces.push({ kind: "line", a, b })
  }
  return pieces
}

/** Points along an arc piece, the ends included, no farther from the arc than `tolerance`. */
export function arcPoints(p: Extract<Piece, { kind: "arc" }>, tolerance = 0.005): Vec[] {
  const a0 = Math.atan2(p.a.y - p.center.y, p.a.x - p.center.x)
  const am = Math.atan2(p.mid.y - p.center.y, p.mid.x - p.center.x)
  const a1 = Math.atan2(p.b.y - p.center.y, p.b.x - p.center.x)
  // The sweep through the middle: counter-clockwise when the middle is on the way counter-clockwise.
  const norm = (x: number) => ((x % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)
  const ccw = norm(am - a0) <= norm(a1 - a0) + 1e-12
  let sweep = ccw ? norm(a1 - a0) : -norm(a0 - a1)
  if (Math.abs(sweep) < 1e-9) sweep = ccw ? 2 * Math.PI : -2 * Math.PI
  const step = p.radius > tolerance ? 2 * Math.acos(Math.max(-1, 1 - tolerance / p.radius)) : Math.PI / 2
  const n = Math.max(2, Math.ceil(Math.abs(sweep) / Math.max(step, 1e-3)))
  const out: Vec[] = []
  for (let i = 0; i <= n; i++) {
    const t = a0 + (sweep * i) / n
    out.push({ x: p.center.x + p.radius * Math.cos(t), y: p.center.y + p.radius * Math.sin(t) })
  }
  return out
}

/** A closed outline as a ring of points (the arcs flattened), the last point not repeating the first. */
export function flatten(pieces: readonly Piece[], tolerance = 0.005): Vec[] {
  const out: Vec[] = []
  const push = (p: Vec) => {
    const last = out[out.length - 1]
    if (!last || dist(last, p) > 1e-7) out.push(p)
  }
  for (const piece of pieces) {
    if (piece.kind === "line") {
      push(piece.a)
      push(piece.b)
    } else for (const p of arcPoints(piece, tolerance)) push(p)
  }
  if (out.length > 1 && dist(out[0], out[out.length - 1]) < 1e-7) out.pop()
  return out
}

/** A point turned about `c` by `deg` degrees counter-clockwise. */
export function rotateAbout(p: Vec, c: Vec, deg: number): Vec {
  const r = deg * DEG
  const cos = Math.cos(r)
  const sin = Math.sin(r)
  const dx = p.x - c.x
  const dy = p.y - c.y
  return { x: c.x + dx * cos - dy * sin, y: c.y + dx * sin + dy * cos }
}

/** The outline of a track of width `w` from `a` to `b`, round at its ends. */
export function stadium(a: Vec, b: Vec, w: number): Vec[] {
  const r = w / 2
  const ang = Math.atan2(b.y - a.y, b.x - a.x)
  const out: Vec[] = []
  const n = 8
  for (let i = 0; i <= n; i++) {
    const t = ang - Math.PI / 2 - (Math.PI * i) / n
    out.push({ x: a.x + r * Math.cos(t), y: a.y + r * Math.sin(t) })
  }
  for (let i = 0; i <= n; i++) {
    const t = ang + Math.PI / 2 - (Math.PI * i) / n
    out.push({ x: b.x + r * Math.cos(t), y: b.y + r * Math.sin(t) })
  }
  return out
}

/** The outline of an arc track of width `w`: the arc's two sides joined by round ends. */
export function arcBand(center: Vec, radius: number, start: number, sweep: number, w: number): Vec[] {
  const outer = arcPoints(arcPiece(center, radius + w / 2, start, sweep))
  const inner = radius - w / 2 > 1e-6 ? arcPoints(arcPiece(center, radius - w / 2, start, sweep)).reverse() : [center]
  return [...outer, ...inner]
}

/** Twice the signed area of a ring: positive counter-clockwise (y up). */
export function signedArea2(ring: readonly Vec[]): number {
  let s = 0
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) s += ring[j].x * ring[i].y - ring[i].x * ring[j].y
  return s
}
