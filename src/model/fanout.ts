import { pointSegmentDistance, segmentSegmentDistance } from "../lib/geometry"
import { uid } from "../lib/id"
import { fromKicad, kicadHoleClearance } from "./checkRules"
import { computeConnectivity, pinKey } from "./connectivity"
import { pcbPads, type WorldPad } from "./instances"
import { classValues, pairClearance } from "./netClasses"
import { pointPadDistance, segmentPadDistance } from "./padDistance"
import { edgeDistance } from "./pcb"
import { onBoard } from "./partFlags"
import { resolvedComponents } from "./ruleAreas"
import { copperLayers } from "./stack"
import type { CopperLayer, Project, Trace, Vec2, Via } from "./types"

/**
 * BGA fan-out ("dogbones"), before routing: each ball of a ball grid array on a net gets a short trace, diagonally, to the middle of the
 * four balls around it, and a through via there. A grid router cannot get a track out from between the balls of a dense array on the
 * balls' own layer; from the via, every inner layer reaches it. Freerouting and KiCadRoutingTools both escape a BGA's pins before they
 * route anything else, and on a 6-layer FPGA and DDR3 board every connection our router left open ended at a ball.
 *
 * Each ball tries the diagonal pointing away from the array's centre first (so the arrays' four quadrants fan outward), then the other
 * three. A via and its trace are laid only where they keep the board's own rules from everything already there: the net classes'
 * clearance between nets, KiCad's hole clearance from the via's hole, and the vias and traces laid before it. The outer `keepRings` rings
 * of balls (one by default) are left alone: they leave the array on their own layer between the balls of the outer ring.
 */

export interface FanoutResult {
  project: Project
  /** Vias laid, one per ball fanned out. */
  vias: number
  /** Balls that wanted a via and had no legal place for one. */
  skipped: number
  /** The arrays fanned out, by designator. */
  parts: string[]
  /** Each via laid with its trace and net, by id: what `pruneFanout` takes back where routing left one unused. */
  pairs: { via: string; trace: string; net: string }[]
}

/**
 * Take back the fan-out a routing did not use: a via no other copper of its net reaches is a stub to nowhere (an antenna, and a drill to
 * pay for), so it goes with its trace. A via of a net a zone pours stays: the pour reaches it on another layer, which is what it is for.
 */
export function pruneFanout(project: Project, pairs: FanoutResult["pairs"]): Project {
  if (!pairs.length) return project
  const poured = new Set(project.zones.filter((z) => z.net && !z.keepout && !z.teardrop).map((z) => z.net))
  const viaById = new Map(project.vias.map((v) => [v.id, v]))
  const dropV = new Set<string>()
  const dropT = new Set<string>()
  for (const pair of pairs) {
    const v = viaById.get(pair.via)
    if (!v || poured.has(pair.net)) continue
    const used = project.traces.some(
      (t) => t.id !== pair.trace && [t.points[0], t.points[t.points.length - 1]].some((q) => Math.hypot(q.x - v.x, q.y - v.y) < v.diameter / 2),
    )
    if (used) continue
    dropV.add(pair.via)
    dropT.add(pair.trace)
  }
  if (!dropV.size) return project
  return { ...project, traces: project.traces.filter((t) => !dropT.has(t.id)), vias: project.vias.filter((v) => !dropV.has(v.id)) }
}

/**
 * A part's pads as a ball grid: its pitch, each ball's row and column, and which pads are balls; null for anything else. The pitch is the
 * commonest distance from a pad to its nearest neighbour, and the grid's origin the commonest position of a pad modulo the pitch, so a
 * few pads off the grid (a BGA footprint's mechanical or thermal pads) do not stop it being read as one; they are left out of `balls`.
 */
function ballGrid(pads: WorldPad[]): { pitch: number; at: (p: WorldPad) => { i: number; j: number }; rows: number; cols: number; centre: Vec2; balls: Set<WorldPad> } | null {
  if (pads.length < 16) return null
  const mode = (values: number[]) => {
    const count = new Map<number, number>()
    for (const v of values) count.set(v, (count.get(v) ?? 0) + 1)
    let best = NaN
    let n = 0
    for (const [v, k] of count) if (k > n) [best, n] = [v, k]
    return best
  }
  const near = pads.map((p) => {
    let d = Infinity
    for (const q of pads) if (q !== p) d = Math.min(d, Math.hypot(q.x - p.x, q.y - p.y))
    return Math.round(d * 50) / 50
  })
  const pitch = mode(near)
  if (!(pitch >= 0.35 && pitch <= 1.6)) return null
  const minX = Math.min(...pads.map((p) => p.x))
  const minY = Math.min(...pads.map((p) => p.y))
  const frac = (v: number) => Math.round((((v % pitch) + pitch) % pitch) * 50) / 50
  const ox = minX + frac(mode(pads.map((p) => frac(p.x - minX))))
  const oy = minY + frac(mode(pads.map((p) => frac(p.y - minY))))
  const onGrid = (p: WorldPad) => {
    const fi = (p.x - ox) / pitch
    const fj = (p.y - oy) / pitch
    return Math.abs(fi - Math.round(fi)) < 0.1 && Math.abs(fj - Math.round(fj)) < 0.1
  }
  // Round or small balls on the grid: a QFP's pads lie on lines, not on a grid, and are long.
  const balls = new Set(pads.filter((p) => onGrid(p) && Math.max(p.width, p.height) <= pitch * 0.8 && !p.holeDiameter))
  if (balls.size < 16 || pads.length - balls.size > Math.max(4, pads.length * 0.05)) return null
  const list = [...balls]
  const is = list.map((p) => Math.round((p.x - ox) / pitch))
  const js = list.map((p) => Math.round((p.y - oy) / pitch))
  const i0 = Math.min(...is)
  const j0 = Math.min(...js)
  const cols = Math.max(...is) - i0 + 1
  const rows = Math.max(...js) - j0 + 1
  if (cols < 4 || rows < 4) return null
  return {
    pitch,
    at: (p) => ({ i: Math.round((p.x - ox) / pitch) - i0, j: Math.round((p.y - oy) / pitch) - j0 }),
    cols,
    rows,
    centre: { x: ox + (i0 + (cols - 1) / 2) * pitch, y: oy + (j0 + (rows - 1) / 2) * pitch },
    balls,
  }
}

export function bgaFanout(project: Project, options: { keepRings?: number } = {}): FanoutResult {
  const keepRings = options.keepRings ?? 1
  const rules = project.rules
  const layers = copperLayers(project.board)
  const sch = computeConnectivity(project)
  const netName = new Map(sch.nets.map((n) => [n.id, n.name]))
  const holeNeed = fromKicad(project) ? kicadHoleClearance(project) : 0

  // Every pad on the board with its net's name; how many pads each net has.
  const parts = resolvedComponents(project).filter((c) => onBoard(c) && !!c.footprint && c.pcb.placed)
  const allPads: { pad: WorldPad; net: string | null; part: string }[] = []
  const padsOfNet = new Map<string, number>()
  for (const c of parts) {
    for (const pad of pcbPads(c, layers.length)) {
      const id = pad.pin ? sch.pinNet.get(pinKey(c.id, pad.pin)) : undefined
      const net = id ? (netName.get(id) ?? null) : null
      allPads.push({ pad, net, part: c.id })
      if (net) padsOfNet.set(net, (padsOfNet.get(net) ?? 0) + 1)
    }
  }
  // What a new via or trace has to keep clear of, besides the pads: the board's vias and traces, and what this fan-out lays.
  const vias: { at: Vec2; diameter: number; drill: number; net: string | null }[] = project.vias.map((v) => ({ at: { x: v.x, y: v.y }, diameter: v.diameter, drill: v.drill, net: v.routedNet ?? v.net ?? null }))
  const segs: { a: Vec2; b: Vec2; width: number; layer: CopperLayer; net: string | null }[] = []
  for (const t of project.traces) for (let k = 1; k < t.points.length; k++) segs.push({ a: t.points[k - 1], b: t.points[k], width: t.width, layer: t.layer, net: t.net ?? null })

  const gap = (a: string | null, b: string | null) => pairClearance(rules, a, b)
  // Copper keeps the edge clearance from the board's edge, as the router's cells do (`markEdge`): a BGA a placement left over the
  // edge had vias fanned out past it (Schoko, placed by annealing: 80 edge-clearance errors).
  const onBoardBy = (at: Vec2, half: number) => edgeDistance(project.board, at) >= rules.edgeClearance + half
  const viaFits = (at: Vec2, d: number, drill: number, net: string): boolean => {
    if (!onBoardBy(at, d / 2)) return false
    for (const { pad, net: other } of allPads) {
      const e = pointPadDistance(at, pad)
      if (other === net) {
        if (e < d / 2) return false // never in a pad of its own net: that is via in pad, a fab's call
        continue
      }
      if (e - d / 2 < gap(net, other)) return false
      if (holeNeed && e - drill / 2 < holeNeed) return false
    }
    for (const v of vias) {
      const c = Math.hypot(v.at.x - at.x, v.at.y - at.y)
      if (c - d / 2 - v.diameter / 2 < (v.net === net ? 0 : gap(net, v.net))) return false
      if (holeNeed && c - drill / 2 - v.diameter / 2 < holeNeed) return false
      if (holeNeed && c - d / 2 - v.drill / 2 < holeNeed) return false
    }
    for (const s of segs) {
      if (s.net === net) continue
      const e = pointSegmentDistance(at, s.a, s.b) - s.width / 2
      if (e - d / 2 < gap(net, s.net)) return false
      if (holeNeed && e - drill / 2 < holeNeed) return false
    }
    return true
  }
  const traceFits = (a: Vec2, b: Vec2, width: number, layer: CopperLayer, net: string, own: WorldPad): boolean => {
    // A stub is under a millimetre: its ends and every 0.05 mm between are near enough to its edge distance.
    const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 0.05))
    for (let k = 0; k <= steps; k++) if (!onBoardBy({ x: a.x + ((b.x - a.x) * k) / steps, y: a.y + ((b.y - a.y) * k) / steps }, width / 2)) return false
    for (const { pad, net: other } of allPads) {
      if (pad === own || other === net || !pad.layers.includes(layer)) continue
      if (segmentPadDistance(a, b, pad) - width / 2 < gap(net, other)) return false
    }
    for (const s of segs) {
      if (s.layer !== layer || s.net === net) continue
      if (segmentSegmentDistance(a, b, s.a, s.b) - width / 2 - s.width / 2 < gap(net, s.net)) return false
    }
    for (const v of vias) {
      if (v.net === net) continue
      const e = pointSegmentDistance(v.at, a, b) - width / 2
      if (e - v.diameter / 2 < gap(net, v.net)) return false
      if (holeNeed && e - v.drill / 2 < holeNeed) return false
    }
    return true
  }

  const newTraces: Trace[] = []
  const newVias: Via[] = []
  const pairs: FanoutResult["pairs"] = []
  const fanned: string[] = []
  let skipped = 0
  for (const c of parts) {
    const own = allPads.filter((p) => p.part === c.id)
    const grid = ballGrid(own.map((p) => p.pad))
    if (!grid) continue
    let laidHere = 0
    // Inner balls first: they have the fewest ways out, and the outer ones still have room to go round.
    const order = [...own].sort((p, q) => {
      const ring = (x: WorldPad) => {
        const { i, j } = grid.at(x)
        return Math.min(i, grid.cols - 1 - i, j, grid.rows - 1 - j)
      }
      return ring(q.pad) - ring(p.pad)
    })
    for (const { pad, net } of order) {
      if (!net || (padsOfNet.get(net) ?? 0) < 2 || !grid.balls.has(pad)) continue
      const { i, j } = grid.at(pad)
      if (Math.min(i, grid.cols - 1 - i, j, grid.rows - 1 - j) < keepRings) continue
      const layer = pad.layers.find((l) => layers.includes(l))
      if (!layer) continue
      const v = classValues(rules, net)
      const sx = pad.x >= grid.centre.x ? 1 : -1
      const sy = pad.y >= grid.centre.y ? 1 : -1
      const dirs: [number, number][] = [
        [sx, sy],
        [sx, -sy],
        [-sx, sy],
        [-sx, -sy],
      ]
      let done = false
      for (const [dx, dy] of dirs) {
        const at = { x: pad.x + (dx * grid.pitch) / 2, y: pad.y + (dy * grid.pitch) / 2 }
        if (!viaFits(at, v.viaDiameter, v.viaDrill, net)) continue
        if (!traceFits({ x: pad.x, y: pad.y }, at, v.traceWidth, layer, net, pad)) continue
        const viaId = uid("v")
        const traceId = uid("t")
        newVias.push({ id: viaId, x: at.x, y: at.y, diameter: v.viaDiameter, drill: v.viaDrill, routedNet: net })
        newTraces.push({ id: traceId, layer, width: v.traceWidth, points: [{ x: pad.x, y: pad.y }, at], net })
        pairs.push({ via: viaId, trace: traceId, net })
        vias.push({ at, diameter: v.viaDiameter, drill: v.viaDrill, net })
        segs.push({ a: { x: pad.x, y: pad.y }, b: at, width: v.traceWidth, layer, net })
        laidHere++
        done = true
        break
      }
      if (!done) skipped++
    }
    if (laidHere) fanned.push(c.ref)
  }
  return {
    project: newVias.length ? { ...project, traces: [...project.traces, ...newTraces], vias: [...project.vias, ...newVias] } : project,
    vias: newVias.length,
    skipped,
    parts: fanned,
    pairs,
  }
}
