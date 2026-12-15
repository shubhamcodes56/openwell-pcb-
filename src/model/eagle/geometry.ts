import { Clipper, EndType, JoinType, type Path64 } from "@countertype/clipper2-ts"
import type { Rot } from "./read"

// Geometry shared by the board and schematic writers: EAGLE's placements, its arcs given by a sweep
// angle, and the polygon offsets an EAGLE pen width implies. Points are millimetres in EAGLE's frame
// (y up) unless a name says KiCad's.

export interface Pt {
  x: number
  y: number
}

const RAD = Math.PI / 180

/** Angle in degrees normalised to [0, 360), with a hair below 360 taken as 0. */
export function normDeg(a: number): number {
  const r = ((a % 360) + 360) % 360
  return Math.abs(r - 360) < 1e-9 ? 0 : r
}

export function rotatePt(p: Pt, deg: number): Pt {
  if (deg === 0) return p
  const quarter = Math.round(deg / 90)
  if (Math.abs(deg - quarter * 90) < 1e-12) {
    switch (((quarter % 4) + 4) % 4) {
      case 1:
        return { x: -p.y, y: p.x }
      case 2:
        return { x: -p.x, y: -p.y }
      case 3:
        return { x: p.y, y: -p.x }
      default:
        return p
    }
  }
  const c = Math.cos(deg * RAD)
  const s = Math.sin(deg * RAD)
  return { x: p.x * c - p.y * s, y: p.x * s + p.y * c }
}

/**
 * Where a point of a package or symbol lands when its part is placed at `at` with `rot`. EAGLE turns the
 * object first and then mirrors it left to right, so a mirrored part turned a quarter turn is the mirror
 * of the turned part, not the turn of the mirrored one (KiCad's EAGLE importer reads it the same way).
 */
export function place(local: Pt, at: Pt, rot: Rot): Pt {
  const r = rotatePt(local, rot.angle)
  return { x: at.x + (rot.mirror ? -r.x : r.x), y: at.y + r.y }
}

/** The centre of the arc from `a` to `b` that sweeps `curve` degrees (counterclockwise when positive, y up). */
export function arcCenter(a: Pt, b: Pt, curve: number): Pt {
  const mx = (a.x + b.x) / 2
  const my = (a.y + b.y) / 2
  const dx = b.x - a.x
  const dy = b.y - a.y
  const chord = Math.hypot(dx, dy)
  const d = chord / 2 / Math.tan((curve * RAD) / 2)
  // the left normal of a->b
  return { x: mx - (dy / chord) * d, y: my + (dx / chord) * d }
}

/** The point halfway along the arc from `a` that sweeps `curve` degrees to `b`. */
export function arcMid(a: Pt, b: Pt, curve: number): Pt {
  const c = arcCenter(a, b, curve)
  const r = rotatePt({ x: a.x - c.x, y: a.y - c.y }, curve / 2)
  return { x: c.x + r.x, y: c.y + r.y }
}

/** The arc as points, `a` first and `b` last, no further than `tolerance` from the true arc. */
export function arcPoints(a: Pt, b: Pt, curve: number, tolerance = 0.005): Pt[] {
  const c = arcCenter(a, b, curve)
  const r = Math.hypot(a.x - c.x, a.y - c.y)
  const step = r > tolerance ? 2 * Math.acos(Math.max(-1, 1 - tolerance / r)) / RAD : 360
  const n = Math.max(2, Math.ceil(Math.abs(curve) / Math.max(step, 1)))
  const out: Pt[] = [a]
  for (let i = 1; i < n; i++) {
    const v = rotatePt({ x: a.x - c.x, y: a.y - c.y }, (curve * i) / n)
    out.push({ x: c.x + v.x, y: c.y + v.y })
  }
  out.push(b)
  return out
}

/** A ring of vertices with EAGLE's per-vertex sweeps made straight: each curved edge becomes short lines. */
export function flattenRing(vertices: { x: number; y: number; curve: number }[], tolerance = 0.005): Pt[] {
  const out: Pt[] = []
  for (let i = 0; i < vertices.length; i++) {
    const a = vertices[i]
    const b = vertices[(i + 1) % vertices.length]
    if (a.curve && (a.x !== b.x || a.y !== b.y)) out.push(...arcPoints(a, b, a.curve, tolerance).slice(0, -1))
    else out.push({ x: a.x, y: a.y })
  }
  return out
}

/** A circle as a ring of points. */
export function circlePoints(c: Pt, r: number, tolerance = 0.005): Pt[] {
  const step = r > tolerance ? 2 * Math.acos(Math.max(-1, 1 - tolerance / r)) / RAD : 90
  const n = Math.max(8, Math.ceil(360 / Math.max(step, 1)))
  return Array.from({ length: n }, (_, i) => ({ x: c.x + r * Math.cos((2 * Math.PI * i) / n), y: c.y + r * Math.sin((2 * Math.PI * i) / n) }))
}

const NM = 1e6
const toPath = (pts: Pt[]): Path64 => pts.map((p) => ({ x: Math.round(p.x * NM), y: Math.round(p.y * NM) }))
const fromPath = (p: Path64): Pt[] => p.map((q) => ({ x: Number(q.x) / NM, y: Number(q.y) / NM }))

/**
 * A closed ring grown by `delta` (round corners, as EAGLE's round pen draws them), as the rings of the
 * result: one for a simple ring, more when growing joins or splits it. Holes come back too, wound the
 * other way; callers that cannot hold a hole drop them.
 */
export function inflateRing(ring: Pt[], delta: number, tolerance = 0.005): Pt[][] {
  // EAGLE's vertices may run either way round; Clipper grows a counterclockwise ring and shrinks a clockwise one (a hole), so every ring is made counterclockwise first.
  const ccw = ringArea(ring) < 0 ? [...ring].reverse() : ring
  if (delta <= 0) return [ccw]
  return Clipper.inflatePaths([toPath(ccw)], delta * NM, JoinType.Round, EndType.Polygon, 2, tolerance * NM).map(fromPath)
}

/** The outline a pen of width `width` leaves along an open chain of points (round ends): a milled slot, a keepout drawn as a line. */
export function strokeOutline(chain: Pt[], width: number, tolerance = 0.005): Pt[][] {
  if (width <= 0 || chain.length < 2) return []
  return Clipper.inflatePaths([toPath(chain)], (width / 2) * NM, JoinType.Round, EndType.Round, 2, tolerance * NM).map(fromPath)
}

/** The signed area of a ring (positive counterclockwise, y up). */
export function ringArea(ring: Pt[]): number {
  let a = 0
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i]
    const q = ring[(i + 1) % ring.length]
    a += p.x * q.y - q.x * p.y
  }
  return a / 2
}

export const samePt = (a: Pt, b: Pt, eps = 1e-6) => Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps
