/**
 * Placement benchmark: which way of placing parts gives the best board, measured on real KiCad boards.
 *
 * Skipped unless PLACE_BENCH_DIR is set (a folder of project files, `<id>.json`). For each board:
 *   1. Fixed parts (connectors, mounting holes, switches, antenna modules, logos) stay where the human put them,
 *      as an enclosure would fix them. Every other part comes off the board, and all traces and vias go.
 *   2. Each way places the loose parts:
 *      - human: the author's own placement (the reference)
 *      - D: today's `layout_pcb` (autoPlacePcb)
 *      - A: areas first: the board is cut into one placement area per function (schematic sheet, or chip
 *           cluster on a flat design) with `set_pour places`, then `layout_pcb` packs each area
 *      - B: most important first: parts one at a time, biggest-connected first, each at the spot nearest
 *           the pads it connects to among the parts already placed
 *      - C: all at once: simulated annealing moves every part together, then a legalising pass
 *   3. The same router (autoroute, same time limit) routes each, and KiCad's default checks are run.
 *
 *   PLACE_BENCH_DIR=<boards> PLACE_BENCH_OUT=<results> [PLACE_BENCH_BOARDS=a,b] [PLACE_BENCH_WAYS=human,D,A,B,C]
 *   [PLACE_BENCH_ROUTE_MS=30000] npx vitest run tests/placement-bench.test.ts
 */
import { AsyncLocalStorage } from "node:async_hooks"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "vitest"
import { writeKicadBoard } from "../src/export/kicadBoard"
import { fromSpecctraSession, toSpecctra } from "../src/export/specctra"
import { importKicadBoard } from "../src/model/kicad/board/import"
import { TOOL_SPECS } from "../src/ai/tools"
import type { Box } from "../src/lib/geometry"
import { autoPlacePcb, boardObstacles } from "../src/model/autoplace"
import { autoroute } from "../src/model/autoroute"
import { computeConnectivity, pinKey } from "../src/model/connectivity"
import { registerProjectParts } from "../src/model/customParts"
import { pcbCourtyard, pcbPads } from "../src/model/instances"
import { onBoard } from "../src/model/partFlags"
import { partSheet } from "../src/model/placementAreas"
import { parseProjectFile, serializeProject } from "../src/model/projectFile"
import { resolvedComponents } from "../src/model/ruleAreas"
import { inScope, useScopeStorage, type Scope } from "../src/model/scope"
import type { ComponentInstance, CopperLayer, Project, Trace, Via } from "../src/model/types"
import { padOutline } from "../src/model/padDistance"
import { classIndex } from "../src/model/netClasses"
import { copperLayers } from "../src/model/stack"
import { getPcbAnalysis } from "../src/store/analysis"

const DIR = process.env.PLACE_BENCH_DIR
const OUT = process.env.PLACE_BENCH_OUT ?? (DIR ? join(DIR, "..", "results") : "")
const ROUTE_MS = Number(process.env.PLACE_BENCH_ROUTE_MS ?? 30_000)
const WAYS = (process.env.PLACE_BENCH_WAYS ?? "human,D,A,B,C").split(",").map((s) => s.trim()).filter(Boolean)
const ONLY = process.env.PLACE_BENCH_BOARDS?.split(",").map((s) => s.trim()).filter(Boolean)

useScopeStorage(new AsyncLocalStorage<Scope>())

// ─── geometry helpers ───────────────────────────────────────────────────────

const EDGE = 1.5
const HIGH_FANOUT = 24
const overlaps = (a: Box, b: Box) => a.minX < b.maxX - 1e-9 && a.maxX > b.minX + 1e-9 && a.minY < b.maxY - 1e-9 && a.maxY > b.minY + 1e-9
const inflate = (b: Box, d: number): Box => ({ minX: b.minX - d, minY: b.minY - d, maxX: b.maxX + d, maxY: b.maxY + d })
const shift = (b: Box, x: number, y: number): Box => ({ minX: b.minX + x, minY: b.minY + y, maxX: b.maxX + x, maxY: b.maxY + y })
const inside = (a: Box, o: Box) => a.minX >= o.minX - 1e-9 && a.maxX <= o.maxX + 1e-9 && a.minY >= o.minY - 1e-9 && a.maxY <= o.maxY + 1e-9
const area = (b: Box) => Math.max(0, b.maxX - b.minX) * Math.max(0, b.maxY - b.minY)
const interArea = (a: Box, b: Box) => Math.max(0, Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX)) * Math.max(0, Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY))

function mulberry32(seed: number) {
  return () => {
    seed |= 0
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A uniform grid of boxes, for "does this box hit anything" in a big board. */
class BoxGrid {
  private cells = new Map<string, Box[]>()
  constructor(private cell = 5) {}
  private keys(b: Box) {
    const out: string[] = []
    for (let i = Math.floor(b.minX / this.cell); i <= Math.floor(b.maxX / this.cell); i++)
      for (let j = Math.floor(b.minY / this.cell); j <= Math.floor(b.maxY / this.cell); j++) out.push(`${i},${j}`)
    return out
  }
  add(b: Box) {
    for (const k of this.keys(b)) (this.cells.get(k) ?? this.cells.set(k, []).get(k)!).push(b)
  }
  hits(b: Box) {
    for (const k of this.keys(b)) for (const o of this.cells.get(k) ?? []) if (overlaps(b, o)) return true
    return false
  }
}

// ─── the board as the bench sees it ─────────────────────────────────────────

const FIXED_LIB = /^(Connector|MountingHole|Button_Switch|Fiducial|Symbol|RF_Module|RF_Antenna|Battery|Display|Buzzer_Beeper|Jumper_Connector)/i
const FIXED_REF = /^(J|CN|CON|USB|H|MH|SW|BT|FID|LOGO|ANT|AE|MK)\d/i

interface Shape {
  rot: number
  box: Box
  pads: { x: number; y: number; net: string | undefined }[]
}

interface Bench {
  id: string
  base: Project
  /** The project with loose parts off the board, no copper, KiCad's default checks. */
  stripped: Project
  fixedIds: Set<string>
  looseIds: string[]
  netOf: (c: ComponentInstance, pin: string | null | undefined) => string | undefined
  netSize: Map<string, number>
  area: Box
}

const FIXED_NAME = /EDGE|CONN|USB|HDMI|RJ45|JACK|HEADER|SOCKET|SWITCH|BUTTON|SD_?CARD|MICRO_?SD|SIM|ANTENNA|MOUNT|HOLE/i

/** A part the enclosure decides: a connector, a hole, a switch, an antenna; or anything at the board's edge. */
function isFixed(c: ComponentInstance, board: Box): boolean {
  if (c.pcb.locked) return true
  const lib = (c.fpid ?? "").split(":")[0]
  if (FIXED_LIB.test(lib) || FIXED_LIB.test(c.footprint ?? "")) return true
  if (FIXED_NAME.test(c.fpid ?? "") || FIXED_NAME.test(c.footprint ?? "")) return true
  if (FIXED_REF.test(c.ref)) return true
  const pads = pcbPads(c)
  if (!pads.length) return true
  // Edge fingers, castellations, edge-mounted parts: a pad within 1 mm of the edge, or a courtyard over it.
  const near = (x: number, y: number) => x - board.minX < 1 || board.maxX - x < 1 || y - board.minY < 1 || board.maxY - y < 1
  if (pads.some((p) => near(p.x, p.y))) return true
  const cy = pcbCourtyard(c)
  return !!cy && !inside(cy, board)
}

function prepare(id: string, text: string): Bench {
  const parsed = parseProjectFile(text, { id })
  registerProjectParts(parsed)
  // KiCad's own default severities: the community copies had every rule switched off.
  const base: Project = { ...parsed, kicad: parsed.kicad ? { ...parsed.kicad, checks: undefined } : parsed.kicad }
  const physical = resolvedComponents(base).filter((c) => onBoard(c) && !!c.footprint && c.pcb.placed)
  const bb = base.board
  const boardBox: Box = { minX: bb.x - bb.width / 2, maxX: bb.x + bb.width / 2, minY: bb.y - bb.height / 2, maxY: bb.y + bb.height / 2 }
  const fixedIds = new Set(physical.filter((c) => isFixed(c, boardBox)).map((c) => c.id))
  const looseIds = physical.filter((c) => !fixedIds.has(c.id)).map((c) => c.id)
  const loose = new Set(looseIds)
  const stripped: Project = {
    ...base,
    traces: [],
    vias: [],
    // A teardrop is the routing's (KiCad makes one per pad or track end): it goes with the tracks. Kept, it was stale copper
    // where tracks had been, and hundreds of zones to fill on every analysis (Corne 897, ESP32-PoE 608, ESP32-EVB 333).
    zones: base.zones.filter((z) => !z.teardrop).map((z) => {
      const { kept: _kept, ...rest } = z as typeof z & { kept?: unknown }
      return rest
    }),
    components: base.components.map((c) => (loose.has(c.id) ? { ...c, pcb: { ...c.pcb, placed: false, locked: false } } : c)),
  }
  const sch = computeConnectivity(stripped)
  const netOf = (c: ComponentInstance, pin: string | null | undefined) => (pin ? sch.pinNet.get(pinKey(c.id, pin)) : undefined)
  const netSize = new Map<string, number>()
  for (const c of physical) for (const p of pcbPads({ ...c, pcb: { ...c.pcb, placed: true } })) {
    const n = netOf(c, p.pin)
    if (n) netSize.set(n, (netSize.get(n) ?? 0) + 1)
  }
  const b = base.board
  const area: Box = { minX: b.x - b.width / 2 + EDGE, maxX: b.x + b.width / 2 - EDGE, minY: b.y - b.height / 2 + EDGE, maxY: b.y + b.height / 2 - EDGE }
  return { id, base, stripped, fixedIds, looseIds, netOf, netSize, area }
}

function shapesOf(bench: Bench, c: ComponentInstance): Shape[] {
  return [0, 90, 180, 270].map((rot) => {
    const at = { ...c, pcb: { ...c.pcb, x: 0, y: 0, rot, placed: true } }
    const pads = pcbPads(at).map((p) => ({ x: p.x, y: p.y, net: bench.netOf(c, p.pin) }))
    let box = pcbCourtyard(at)
    if (!box) {
      box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
      for (const p of pads) box = { minX: Math.min(box.minX, p.x - 0.5), minY: Math.min(box.minY, p.y - 0.5), maxX: Math.max(box.maxX, p.x + 0.5), maxY: Math.max(box.maxY, p.y + 0.5) }
      if (!Number.isFinite(box.minX)) box = { minX: -0.5, minY: -0.5, maxX: 0.5, maxY: 0.5 }
    }
    return { rot, box, pads }
  })
}

function withPositions(p: Project, pos: Map<string, { x: number; y: number; rot: number; side?: "top" | "bottom" }>): Project {
  return {
    ...p,
    components: p.components.map((c) => {
      const q = pos.get(c.id)
      return q ? { ...c, pcb: { ...c.pcb, x: Math.round(q.x * 100) / 100, y: Math.round(q.y * 100) / 100, rot: q.rot, ...(q.side && { side: q.side }), placed: true } } : c
    }),
  }
}

// ─── two sides ──────────────────────────────────────────────────────────────
//
// Every part stays on the side its designer put it on (the same for every way). A surface-mount part only
// collides with parts on its own side; a through-hole part takes its place on both.

const thtCache = new Map<string, boolean>()
function isTht(c: ComponentInstance): boolean {
  let v = thtCache.get(c.id)
  if (v === undefined) {
    v = c.flags?.mount === "through_hole" || pcbPads({ ...c, pcb: { ...c.pcb, placed: true } }).some((p) => !!p.holeDiameter)
    thtCache.set(c.id, v)
  }
  return v
}
type Side = "top" | "bottom"
const SIDES: Side[] = ["top", "bottom"]
/** The sides a part takes room on. */
const sidesOf = (c: ComponentInstance): Side[] => (isTht(c) ? SIDES : [c.pcb.side as Side])

/**
 * Run a one-plane placer (today's layout_pcb packs both sides as one) once per side: for each side, the surface-mount
 * parts of the other side are taken off the board while it places that side's loose parts, then put back.
 */
function placeBothSides(p: Project, loose: Set<string>, place: (view: Project, only: Set<string>) => Project): Project {
  let cur = p
  for (const side of SIDES) {
    const mine = new Set(cur.components.filter((c) => loose.has(c.id) && c.pcb.side === side).map((c) => c.id))
    if (!mine.size) continue
    const hidden = new Map(cur.components.filter((c) => c.pcb.side !== side && !c.flags?.notOnBoard && !isTht(c)).map((c) => [c.id, c.flags]))
    const view: Project = { ...cur, components: cur.components.map((c) => (hidden.has(c.id) ? { ...c, flags: { ...c.flags, notOnBoard: true } } : c)) }
    const out = place(view, mine)
    cur = { ...out, components: out.components.map((c) => (hidden.has(c.id) ? { ...c, flags: hidden.get(c.id) } : c)) }
  }
  return cur
}

/** Boxes (by side) and pads of what is placed and stays: the fixed parts, and the board's own obstacles. */
function standing(bench: Bench, p: Project) {
  const obstacles = boardObstacles(p)
  const boxesBySide: Record<Side, Box[]> = { top: [...obstacles], bottom: [...obstacles] }
  const boxes: Box[] = [...obstacles]
  const padsByNet = new Map<string, { x: number; y: number }[]>()
  for (const c of resolvedComponents(p).filter((c) => onBoard(c) && !!c.footprint && c.pcb.placed)) {
    const box = pcbCourtyard(c)
    if (box) {
      boxes.push(box)
      for (const s of sidesOf(c)) boxesBySide[s].push(box)
    }
    for (const pad of pcbPads(c)) {
      const n = bench.netOf(c, pad.pin)
      if (n) (padsByNet.get(n) ?? padsByNet.set(n, []).get(n)!).push({ x: pad.x, y: pad.y })
    }
  }
  return { boxes, boxesBySide, padsByNet }
}

/** One collision grid per side. */
function sideGrids(boxesBySide: Record<Side, Box[]>) {
  const grids: Record<Side, BoxGrid> = { top: new BoxGrid(), bottom: new BoxGrid() }
  for (const s of SIDES) for (const b of boxesBySide[s]) grids[s].add(b)
  return {
    hits: (b: Box, sides: Side[]) => sides.some((s) => grids[s].hits(b)),
    add: (b: Box, sides: Side[]) => sides.forEach((s) => grids[s].add(b)),
  }
}

// ─── B: most important first ────────────────────────────────────────────────

function nearestCost(shape: Shape, ox: number, oy: number, padsByNet: Map<string, { x: number; y: number }[]>) {
  let cost = 0
  for (const p of shape.pads) {
    if (!p.net) continue
    const list = padsByNet.get(p.net)
    if (!list?.length) continue
    let best = Infinity
    const x = p.x + ox
    const y = p.y + oy
    for (const q of list) {
      const d = Math.abs(q.x - x) + Math.abs(q.y - y)
      if (d < best) best = d
    }
    cost += best
  }
  return cost
}

/** The best legal spot for one part among what stands, near `target`, by `costAt`. */
function bestSpot(
  shapes: Shape[],
  target: { x: number; y: number },
  legal: (b: Box) => boolean,
  costAt: (s: Shape, x: number, y: number) => number,
  limits: Box,
  radius: number,
): { x: number; y: number; shape: Shape } | null {
  let best: { x: number; y: number; shape: Shape; c: number } | null = null
  const scan = (cx: number, cy: number, r: number, step: number) => {
    for (let dx = -r; dx <= r + 1e-9; dx += step) {
      for (let dy = -r; dy <= r + 1e-9; dy += step) {
        const x = Math.round((cx + dx) * 4) / 4
        const y = Math.round((cy + dy) * 4) / 4
        for (const s of shapes) {
          const b = shift(s.box, x, y)
          if (!inside(b, limits) || !legal(b)) continue
          const c = costAt(s, x, y) + 0.02 * (Math.abs(x - target.x) + Math.abs(y - target.y))
          if (!best || c < best.c) best = { x, y, shape: s, c }
        }
      }
    }
  }
  scan(target.x, target.y, radius, 1)
  if (!best) {
    const w = Math.max(limits.maxX - limits.minX, limits.maxY - limits.minY)
    scan((limits.minX + limits.maxX) / 2, (limits.minY + limits.maxY) / 2, w / 2, 1)
  }
  if (!best) return null
  const b0 = best as { x: number; y: number; shape: Shape; c: number }
  scan(b0.x, b0.y, 1, 0.25)
  const b1 = best as { x: number; y: number; shape: Shape; c: number }
  return { x: b1.x, y: b1.y, shape: b1.shape }
}

/**
 * Way AB, areas and then most important first: the areas of way A (`sectorRects`), and each part placed as way B places it, but in its own
 * sector's area (aimed at the area's middle before any of its nets has a pad down), and anywhere on the board only when its area is full.
 */
function placeAreasImportant(bench: Bench, gap: number, sideMode?: SideMode): { project: Project; overflow: number; sectors: number } {
  const plan = sectorRects(bench)
  const areaOf = new Map<string, Box>()
  if (plan.items) for (const it of plan.items) for (const id of it.ids) areaOf.set(id, plan.rects.get(it.name)!)
  const r = placeImportantFirst(bench, gap, (id) => areaOf.get(id), sideMode)
  return { ...r, sectors: plan.items ? plan.items.length : plan.count }
}

/**
 * Which sides B and AB put the surface-mount parts on: none, the side each was on (the designer's); `top`, all on top (one side); `auto`, on
 * top where there is room and on the bottom where there is none (two sides), as `layout_pcb sides auto` does.
 */
type SideMode = "top" | "auto"

function placeImportantFirst(bench: Bench, gap: number, areaFor?: (id: string) => Box | undefined, sideMode?: SideMode): { project: Project; overflow: number } {
  const p = bench.stripped
  const { boxesBySide, padsByNet } = standing(bench, p)
  const grid = sideGrids(boxesBySide)
  const byId = new Map(resolvedComponents(p).map((c) => [c.id, c]))
  const loose = bench.looseIds.map((id) => byId.get(id)!).filter(Boolean)
  // With a side mode, a surface-mount part starts on top; a through-hole one keeps both.
  const onSide = (c: ComponentInstance, side: Side): ComponentInstance => ({ ...c, pcb: { ...c.pcb, side } })
  const smd = (c: ComponentInstance) => !!sideMode && !isTht(c)
  const shapes = new Map(loose.map((c) => [c.id, shapesOf(bench, smd(c) ? onSide(c, "top") : c)]))
  // Importance: how many connected pads (small nets count more), then size.
  const importance = (c: ComponentInstance) => {
    const s = shapes.get(c.id)![0]
    let score = 0
    for (const pad of s.pads) if (pad.net) score += (bench.netSize.get(pad.net) ?? 0) <= HIGH_FANOUT ? 1 : 0.25
    return score * 1000 + area(s.box)
  }
  const order = [...loose].sort((a, b) => importance(b) - importance(a))
  const pos = new Map<string, { x: number; y: number; rot: number; side?: Side }>()
  const centre = { x: (bench.area.minX + bench.area.maxX) / 2, y: (bench.area.minY + bench.area.maxY) / 2 }
  let overflow = 0
  let overflowY = bench.area.maxY
  for (const c of order) {
    const sh = shapes.get(c.id)!
    // Where its pads would like to be: the nearest placed pad of each of its nets.
    let tx = 0
    let ty = 0
    let n = 0
    for (const pad of sh[0].pads) {
      const list = pad.net ? padsByNet.get(pad.net) : undefined
      if (!list?.length || (bench.netSize.get(pad.net!) ?? 0) > HIGH_FANOUT) continue
      let best = list[0]
      for (const q of list) if (Math.hypot(q.x - centre.x, q.y - centre.y) < Math.hypot(best.x - centre.x, best.y - centre.y)) best = q
      tx += best.x - pad.x
      ty += best.y - pad.y
      n++
    }
    const home = areaFor?.(c.id)
    const target = n ? { x: tx / n, y: ty / n } : home ? { x: (home.minX + home.maxX) / 2, y: (home.minY + home.maxY) / 2 } : centre
    let sides: Side[] = smd(c) ? ["top"] : sidesOf(c)
    const cost = (s: Shape, x: number, y: number) => nearestCost(s, x, y, padsByNet)
    // In its sector's area first (way AB), anywhere on the board when that is full.
    const find = (shs: Shape[], on: Side[]) => {
      const legal = (b: Box) => !grid.hits(inflate(b, gap), on)
      return (home ? bestSpot(shs, target, legal, cost, home, 25) : null) ?? bestSpot(shs, target, legal, cost, bench.area, 25)
    }
    let spot = find(sh, sides)
    let side: Side | undefined = smd(c) ? "top" : undefined
    // Two sides: a surface-mount part with no room on top goes on the bottom.
    if (!spot && sideMode === "auto" && smd(c)) {
      spot = find(shapesOf(bench, onSide(c, "bottom")), ["bottom"])
      if (spot) {
        sides = ["bottom"]
        side = "bottom"
      }
    }
    if (!spot) {
      overflow++
      const s = sh[0]
      const x = bench.area.maxX + EDGE + 5 - s.box.minX
      const y = overflowY - s.box.maxY
      overflowY -= s.box.maxY - s.box.minY + 1
      pos.set(c.id, { x, y, rot: c.pcb.rot, ...(side && { side }) })
      continue
    }
    pos.set(c.id, { x: spot.x, y: spot.y, rot: spot.shape.rot, ...(side && { side }) })
    grid.add(shift(spot.shape.box, spot.x, spot.y), sides)
    for (const pad of spot.shape.pads) if (pad.net) (padsByNet.get(pad.net) ?? padsByNet.set(pad.net, []).get(pad.net)!).push({ x: pad.x + spot.x, y: pad.y + spot.y })
  }
  return { project: withPositions(p, pos), overflow }
}

// ─── C: all at once (simulated annealing, then legalise) ────────────────────

function placeAllAtOnce(bench: Bench, gap: number, seed = 1): { project: Project; overflow: number } {
  const p = bench.stripped
  const rnd = mulberry32(seed)
  const { boxesBySide, padsByNet: fixedPads } = standing(bench, p)
  const byId = new Map(resolvedComponents(p).map((c) => [c.id, c]))
  const loose = bench.looseIds.map((id) => byId.get(id)!).filter(Boolean)
  const n = loose.length
  const shapes = loose.map((c) => shapesOf(bench, c))
  const partSides = loose.map(sidesOf)
  const share = (i: number, k: number) => partSides[i].some((s) => partSides[k].includes(s))
  // What stands in the way of each part: the fixed parts and obstacles on its side(s).
  const fixedFor = partSides.map((ss) => (ss.length === 2 ? [...new Set([...boxesBySide.top, ...boxesBySide.bottom])] : boxesBySide[ss[0]]))
  const A = bench.area
  const W = A.maxX - A.minX
  const H = A.maxY - A.minY
  // Nets: small ones by half-perimeter over all their pads; big ones (ground, supplies) by each pad's nearest fixed pad.
  const netIds = new Map<string, number>()
  const nets: { fixed: Box; members: { part: number; pad: number }[] }[] = []
  const bigPads: { part: number; pad: number; net: string }[][] = loose.map(() => [])
  shapes.forEach((sh, i) => {
    sh[0].pads.forEach((pad, k) => {
      if (!pad.net) return
      if ((bench.netSize.get(pad.net) ?? 0) > HIGH_FANOUT) {
        bigPads[i].push({ part: i, pad: k, net: pad.net })
        return
      }
      let id = netIds.get(pad.net)
      if (id === undefined) {
        id = nets.length
        netIds.set(pad.net, id)
        const fx = fixedPads.get(pad.net) ?? []
        const fb = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
        for (const q of fx) {
          fb.minX = Math.min(fb.minX, q.x)
          fb.maxX = Math.max(fb.maxX, q.x)
          fb.minY = Math.min(fb.minY, q.y)
          fb.maxY = Math.max(fb.maxY, q.y)
        }
        nets.push({ fixed: fb, members: [] })
      }
      nets[id].members.push({ part: i, pad: k })
    })
  })
  const netsOf = shapes.map(() => new Set<number>())
  nets.forEach((net, j) => net.members.forEach((m) => netsOf[m.part].add(j)))
  const x = new Float64Array(n)
  const y = new Float64Array(n)
  const r = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    x[i] = A.minX + rnd() * W
    y[i] = A.minY + rnd() * H
    r[i] = Math.floor(rnd() * 4)
  }
  const padAt = (i: number, k: number) => {
    const pad = shapes[i][r[i]].pads[k]
    return { x: pad.x + x[i], y: pad.y + y[i] }
  }
  const netCost = (j: number) => {
    const net = nets[j]
    let minX = net.fixed.minX
    let maxX = net.fixed.maxX
    let minY = net.fixed.minY
    let maxY = net.fixed.maxY
    for (const m of net.members) {
      const q = padAt(m.part, m.pad)
      if (q.x < minX) minX = q.x
      if (q.x > maxX) maxX = q.x
      if (q.y < minY) minY = q.y
      if (q.y > maxY) maxY = q.y
    }
    return maxX - minX + (maxY - minY)
  }
  const bigCost = (i: number) => {
    let c = 0
    for (const b of bigPads[i]) {
      const list = fixedPads.get(b.net)
      if (!list?.length) continue
      const q = padAt(i, b.pad)
      let best = Infinity
      for (const f of list) best = Math.min(best, Math.abs(f.x - q.x) + Math.abs(f.y - q.y))
      c += 0.3 * best
    }
    return c
  }
  const boxOf = (i: number) => shift(shapes[i][r[i]].box, x[i], y[i])
  let wOv = 0.5
  const partPenalty = (i: number) => {
    const b = inflate(boxOf(i), gap / 2)
    let pen = 0
    for (let k = 0; k < n; k++) if (k !== i && share(i, k)) pen += interArea(b, inflate(boxOf(k), gap / 2))
    for (const o of fixedFor[i]) pen += interArea(boxOf(i), o) + 0.25 * interArea(b, o)
    const bb = boxOf(i)
    const out = Math.max(0, A.minX - bb.minX) + Math.max(0, bb.maxX - A.maxX) + Math.max(0, A.minY - bb.minY) + Math.max(0, bb.maxY - A.maxY)
    return pen + 20 * out
  }
  const netCosts = nets.map((_, j) => netCost(j))
  const bigs = loose.map((_, i) => bigCost(i))
  const iterations = Math.min(2_000_000, 3000 * n)
  const diag = Math.hypot(W, H)
  let T = diag / 4
  const Tend = 0.01
  const alpha = Math.pow(Tend / T, 1 / iterations)
  for (let it = 0; it < iterations; it++) {
    wOv = 0.5 + 40 * (it / iterations) ** 2
    const i = Math.floor(rnd() * n)
    const move = rnd()
    let j2 = move >= 0.15 && move < 0.25 && n > 1 ? Math.floor(rnd() * n) : -1
    if (j2 === i) j2 = -1
    const touched2 = j2 >= 0 ? [...new Set([...netsOf[i], ...netsOf[j2]])] : [...netsOf[i]]
    // The cost of what the move touches, before it.
    const before = touched2.reduce((s, j) => s + netCosts[j], 0) + bigs[i] + (j2 >= 0 ? bigs[j2] : 0) + wOv * (partPenalty(i) + (j2 >= 0 ? partPenalty(j2) : 0))
    const ox = x[i]
    const oy = y[i]
    const or = r[i]
    const ox2 = j2 >= 0 ? x[j2] : 0
    const oy2 = j2 >= 0 ? y[j2] : 0
    if (move < 0.15) r[i] = (r[i] + 1 + Math.floor(rnd() * 3)) % 4
    else if (j2 >= 0) {
      x[j2] = ox
      y[j2] = oy
      x[i] = ox2
      y[i] = oy2
    } else {
      const reach = Math.max(0.5, Math.min(diag / 2, T * 2))
      x[i] = Math.min(A.maxX, Math.max(A.minX, ox + (rnd() * 2 - 1) * reach))
      y[i] = Math.min(A.maxY, Math.max(A.minY, oy + (rnd() * 2 - 1) * reach))
    }
    const newNet = touched2.map((j) => netCost(j))
    const newBigI = bigCost(i)
    const newBigJ = j2 >= 0 ? bigCost(j2) : 0
    const after = newNet.reduce((s, c) => s + c, 0) + newBigI + newBigJ + wOv * (partPenalty(i) + (j2 >= 0 ? partPenalty(j2) : 0))
    const delta = after - before
    if (delta <= 0 || rnd() < Math.exp(-delta / Math.max(T, 1e-6))) {
      touched2.forEach((j, k) => (netCosts[j] = newNet[k]))
      bigs[i] = newBigI
      if (j2 >= 0) bigs[j2] = newBigJ
    } else {
      x[i] = ox
      y[i] = oy
      r[i] = or
      if (j2 >= 0) {
        x[j2] = ox2
        y[j2] = oy2
      }
    }
    T *= alpha
  }
  // Legalise: biggest first, each kept where it is if it fits, else moved to the nearest spot that does.
  const grid = sideGrids(boxesBySide)
  const order = [...Array(n).keys()].sort((a, b) => area(shapes[b][0].box) - area(shapes[a][0].box))
  const pos = new Map<string, { x: number; y: number; rot: number }>()
  let overflow = 0
  let overflowY = A.maxY
  for (const i of order) {
    const sh = shapes[i]
    const here = shift(sh[r[i]].box, x[i], y[i])
    const ss = partSides[i]
    let spot: { x: number; y: number; shape: Shape } | null =
      inside(here, A) && !grid.hits(inflate(here, gap), ss) ? { x: x[i], y: y[i], shape: sh[r[i]] } : null
    if (!spot) spot = bestSpot([sh[r[i]], ...sh.filter((_, k) => k !== r[i])], { x: x[i], y: y[i] }, (b) => !grid.hits(inflate(b, gap), ss), () => 0, A, 15)
    if (!spot) {
      overflow++
      const s = sh[0]
      pos.set(loose[i].id, { x: A.maxX + EDGE + 5 - s.box.minX, y: overflowY - s.box.maxY, rot: 0 })
      overflowY -= s.box.maxY - s.box.minY + 1
      continue
    }
    pos.set(loose[i].id, { x: spot.x, y: spot.y, rot: spot.shape.rot })
    grid.add(shift(spot.shape.box, spot.x, spot.y), ss)
  }
  return { project: withPositions(p, pos), overflow }
}

// ─── A: areas first ─────────────────────────────────────────────────────────

/** Groups of loose parts: schematic sheets when the design has several, else each chip with what hangs off it. */
function sectorsOf(bench: Bench): { by: "sheet" | "class"; groups: Map<string, string[]> } {
  const p = bench.stripped
  const byId = new Map(resolvedComponents(p).map((c) => [c.id, c]))
  const loose = bench.looseIds.map((id) => byId.get(id)!)
  const sheets = new Map<string, string[]>()
  for (const c of loose) {
    const s = partSheet(p, c)
    ;(sheets.get(s) ?? sheets.set(s, []).get(s)!).push(c.id)
  }
  const big = [...sheets].filter(([, ids]) => ids.length >= 3)
  if (big.length >= 3 && Math.max(...big.map(([, ids]) => ids.length)) <= 0.6 * loose.length) return { by: "sheet", groups: new Map(big) }
  // Flat design: each chip (8+ pads) anchors a cluster; every other part joins the chip it shares most small nets with.
  const shapes = new Map(loose.map((c) => [c.id, shapesOf(bench, c)[0]]))
  const chips = loose.filter((c) => shapes.get(c.id)!.pads.length >= 8)
  const netsOfPart = (id: string) => new Set(shapes.get(id)!.pads.map((pd) => pd.net).filter((nn): nn is string => !!nn && (bench.netSize.get(nn) ?? 0) <= HIGH_FANOUT))
  const chipNets = new Map(chips.map((c) => [c.id, netsOfPart(c.id)]))
  const groups = new Map<string, string[]>(chips.map((c) => [`bench_${c.ref}`, [c.id]]))
  for (const c of loose) {
    if (chipNets.has(c.id)) continue
    const mine = netsOfPart(c.id)
    let best: string | null = null
    let bestN = 0
    for (const chip of chips) {
      let k = 0
      for (const nn of mine) if (chipNets.get(chip.id)!.has(nn)) k++
      if (k > bestN) {
        bestN = k
        best = chip.ref
      }
    }
    if (best) groups.get(`bench_${best}`)!.push(c.id)
  }
  for (const [k, ids] of groups) if (ids.length < 3) groups.delete(k)
  return { by: "class", groups }
}

/** How much bigger than its parts' courtyards (each grown 0.6 mm) a sector's area is: room for the packer and the router. */
const AREA_SLACK = 2.2

/**
 * The board cut into one area a sector (`sectorsOf`), each sized to its parts and placed toward the fixed pads its small nets reach, by
 * recursive bisection inside a block as small as the parts need: what way A draws with set_pour and AB places into. Null with under two sectors.
 */
function sectorRects(bench: Bench): { by: "sheet" | "class"; items: { name: string; ids: string[] }[]; rects: Map<string, Box> } | { by: "sheet" | "class"; items: null; rects: null; count: number } {
  const p = bench.stripped
  const { by, groups } = sectorsOf(bench)
  if (groups.size < 2) return { by, items: null, rects: null, count: groups.size }
  const byId = new Map(resolvedComponents(p).map((c) => [c.id, c]))
  const { padsByNet } = standing(bench, p)
  const centre = { x: (bench.area.minX + bench.area.maxX) / 2, y: (bench.area.minY + bench.area.maxY) / 2 }
  // Each sector's size (its parts' courtyards) and where it wants to be (the fixed pads its small nets reach).
  const items = [...groups].map(([name, ids]) => {
    let demand = 0
    let px = 0
    let py = 0
    let k = 0
    for (const id of ids) {
      const s = shapesOf(bench, byId.get(id)!)[0]
      demand += area(inflate(s.box, 0.6))
      for (const pad of s.pads) {
        if (!pad.net || (bench.netSize.get(pad.net) ?? 0) > HIGH_FANOUT) continue
        for (const q of padsByNet.get(pad.net) ?? []) {
          px += q.x
          py += q.y
          k++
        }
      }
    }
    return { name, ids, demand, pref: k ? { x: px / k, y: py / k } : centre }
  })
  // Recursive bisection: cut the board along its long side, each half sized to the sectors on it.
  const rects = new Map<string, Box>()
  const split = (box: Box, list: typeof items) => {
    if (list.length === 1) {
      rects.set(list[0].name, box)
      return
    }
    const horizontal = box.maxX - box.minX >= box.maxY - box.minY
    const sorted = [...list].sort((a, b) => (horizontal ? a.pref.x - b.pref.x : a.pref.y - b.pref.y))
    const total = sorted.reduce((s, it) => s + it.demand, 0)
    let acc = 0
    let k = 1
    let bestD = Infinity
    for (let i = 1; i < sorted.length; i++) {
      acc += sorted[i - 1].demand
      const d = Math.abs(acc - total / 2)
      if (d < bestD) {
        bestD = d
        k = i
      }
    }
    const left = sorted.slice(0, k)
    const right = sorted.slice(k)
    const f = left.reduce((s, it) => s + it.demand, 0) / total
    if (horizontal) {
      const cut = box.minX + f * (box.maxX - box.minX)
      split({ ...box, maxX: cut }, left)
      split({ ...box, minX: cut }, right)
    } else {
      const cut = box.minY + f * (box.maxY - box.minY)
      split({ ...box, maxY: cut }, left)
      split({ ...box, minY: cut }, right)
    }
  }
  // As small as the parts need (their courtyards plus room to route), centred where the sectors want to be.
  const total = items.reduce((s, it) => s + it.demand, 0)
  const A0 = bench.area
  const s = Math.sqrt(Math.min(1, (total * AREA_SLACK) / area(A0)))
  const w = (A0.maxX - A0.minX) * s
  const h = (A0.maxY - A0.minY) * s
  const cx = items.reduce((acc, it) => acc + it.pref.x * it.demand, 0) / total
  const cy = items.reduce((acc, it) => acc + it.pref.y * it.demand, 0) / total
  const x0 = Math.min(Math.max(cx - w / 2, A0.minX), A0.maxX - w)
  const y0 = Math.min(Math.max(cy - h / 2, A0.minY), A0.maxY - h)
  split({ minX: x0, minY: y0, maxX: x0 + w, maxY: y0 + h }, items)
  return { by, items, rects }
}

function placeAreasFirst(bench: Bench): { project: Project; sectors: number; by: string } {
  let p = bench.stripped
  const packBothSides = (q: Project) => placeBothSides(q, new Set(bench.looseIds), (v, only) => autoPlacePcb(v, false, { only }))
  const plan = sectorRects(bench)
  const by = plan.by
  if (!plan.items) return { project: packBothSides(p), sectors: plan.count, by }
  const { items, rects } = plan
  // Our EDA's own tool draws each area: set_pour with places, as Sakura or an assistant would.
  if (by === "class") {
    const classOf = new Map<string, string>()
    for (const it of items) for (const id of it.ids) classOf.set(id, it.name)
    p = { ...p, components: p.components.map((c) => (classOf.has(c.id) ? { ...c, classes: [...(c.classes ?? []), classOf.get(c.id)!] } : c)) }
  }
  const setPour = TOOL_SPECS.find((t) => t.name === "set_pour")!
  const before = new Set(p.zones.map((z) => z.id))
  for (const it of items) {
    const r = rects.get(it.name)!
    const out = setPour.run(p, { layer: "both", polygon: [r.minX, r.minY, r.maxX, r.minY, r.maxX, r.maxY, r.minX, r.maxY], places: `${by}:${it.name}` }) as { project: Project; isError: boolean; result: string }
    if (out.isError) throw new Error(`set_pour refused ${it.name}: ${out.result}`)
    p = out.project
  }
  const placed = packBothSides(p)
  // The areas were scaffolding: take them off before routing, so nothing else differs from the other ways.
  const cleaned = { ...placed, zones: placed.zones.filter((z) => before.has(z.id)), components: placed.components.map((c) => (c.classes?.some((k) => k.startsWith("bench_")) ? { ...c, classes: c.classes.filter((k) => !k.startsWith("bench_")) } : c)) }
  return { project: cleaned, sectors: items.length, by }
}

// ─── measuring ──────────────────────────────────────────────────────────────

function hpwl(bench: Bench, p: Project) {
  const pads = new Map<string, Box>()
  for (const c of resolvedComponents(p).filter((c) => onBoard(c) && !!c.footprint && c.pcb.placed)) {
    for (const pad of pcbPads(c)) {
      const n = bench.netOf(c, pad.pin)
      if (!n || (bench.netSize.get(n) ?? 0) > HIGH_FANOUT) continue
      const b = pads.get(n) ?? { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
      pads.set(n, { minX: Math.min(b.minX, pad.x), minY: Math.min(b.minY, pad.y), maxX: Math.max(b.maxX, pad.x), maxY: Math.max(b.maxY, pad.y) })
    }
  }
  let sum = 0
  for (const b of pads.values()) sum += b.maxX - b.minX + (b.maxY - b.minY)
  return sum
}

/** Loose parts not on the board: the editor doesn't check a KiCad board for it (it is not one of KiCad's rules). */
function offBoard(bench: Bench, p: Project) {
  const loose = new Set(bench.looseIds)
  const b = p.board
  const board: Box = { minX: b.x - b.width / 2, maxX: b.x + b.width / 2, minY: b.y - b.height / 2, maxY: b.y + b.height / 2 }
  return resolvedComponents(p).filter((c) => loose.has(c.id) && (!c.pcb.placed || !inside(pcbCourtyard(c) ?? { minX: c.pcb.x, maxX: c.pcb.x, minY: c.pcb.y, maxY: c.pcb.y }, board))).length
}

function footprintArea(bench: Bench, p: Project) {
  const loose = new Set(bench.looseIds)
  const bd = p.board
  const board: Box = { minX: bd.x - bd.width / 2, maxX: bd.x + bd.width / 2, minY: bd.y - bd.height / 2, maxY: bd.y + bd.height / 2 }
  const all = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
  for (const c of resolvedComponents(p).filter((c) => loose.has(c.id) && c.pcb.placed)) {
    const b = pcbCourtyard(c)
    if (!b || !inside(b, board)) continue
    all.minX = Math.min(all.minX, b.minX)
    all.minY = Math.min(all.minY, b.minY)
    all.maxX = Math.max(all.maxX, b.maxX)
    all.maxY = Math.max(all.maxY, b.maxY)
  }
  return Number.isFinite(all.minX) ? area(all) : 0
}

/**
 * What the unrouted board says about how hard it will be to route, with no router and no clock: the length of its
 * ratsnest, how many ratsnest lines cross, and how crowded the busiest places are (RUDY: each line's length spread over
 * its box, on a 1 mm grid; the 95th percentile and the top of the cells anything reaches).
 */
function routability(p: Project) {
  const lines = getPcbAnalysis(p).ratsnest.map((r) => ({ a: r.a, b: r.b }))
  let len = 0
  for (const l of lines) len += Math.hypot(l.b.x - l.a.x, l.b.y - l.a.y)
  const cross = (p1: { x: number; y: number }, p2: { x: number; y: number }, p3: { x: number; y: number }, p4: { x: number; y: number }) => {
    const d = (a: { x: number; y: number }, b: { x: number; y: number }, c: { x: number; y: number }) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
    const d1 = d(p3, p4, p1)
    const d2 = d(p3, p4, p2)
    const d3 = d(p1, p2, p3)
    const d4 = d(p1, p2, p4)
    return d1 * d2 < -1e-9 && d3 * d4 < -1e-9
  }
  let crossings = 0
  for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) if (cross(lines[i].a, lines[i].b, lines[j].a, lines[j].b)) crossings++
  const grid = new Map<string, number>()
  for (const l of lines) {
    const minX = Math.floor(Math.min(l.a.x, l.b.x))
    const maxX = Math.floor(Math.max(l.a.x, l.b.x))
    const minY = Math.floor(Math.min(l.a.y, l.b.y))
    const maxY = Math.floor(Math.max(l.a.y, l.b.y))
    const cells = (maxX - minX + 1) * (maxY - minY + 1)
    const w = Math.hypot(l.b.x - l.a.x, l.b.y - l.a.y) / cells
    for (let x = minX; x <= maxX; x++) for (let y = minY; y <= maxY; y++) grid.set(`${x},${y}`, (grid.get(`${x},${y}`) ?? 0) + w)
  }
  const vals = [...grid.values()].sort((a, b) => a - b)
  const pct = (q: number) => (vals.length ? Math.round(vals[Math.min(vals.length - 1, Math.floor(q * vals.length))] * 100) / 100 : 0)
  return { ratsMm: Math.round(len), crossings, rudyP95: pct(0.95), rudyMax: pct(0.999) }
}

const REPS = Number(process.env.PLACE_BENCH_REPS ?? 2)

function measure(bench: Bench, way: string, placed: Project, placeMs: number, extra: Record<string, unknown>) {
  const pre = getPcbAnalysis(placed)
  const connections = pre.ratsnest.length
  const proxies = routability(placed)
  // The router stops on a clock, so the same board routes differently from run to run: route it REPS times and keep each count.
  const t0 = performance.now()
  const runs: { open: number; project: Project; vias: number }[] = []
  let crashed: string | undefined
  for (let k = 0; k < REPS; k++) {
    try {
      const r = autoroute(placed, { timeLimitMs: ROUTE_MS })
      runs.push({ open: getPcbAnalysis(r.project).ratsnest.length, project: r.project, vias: r.project.vias.length })
    } catch (error) {
      // A router crash is a result of its own (nothing routed), not the end of the run.
      crashed = String((error as Error).message)
      runs.push({ open: connections, project: placed, vias: 0 })
    }
  }
  const routeMs = (performance.now() - t0) / REPS
  runs.sort((a, b) => a.open - b.open)
  const res = { project: runs[0].project }
  const after = getPcbAnalysis(res.project)
  const pctOf = (open: number) => (connections ? Math.round((1000 * (connections - open)) / connections) / 10 : 100)
  const routedRuns = runs.map((r) => pctOf(r.open))
  const routedMean = Math.round((10 * routedRuns.reduce((s, v) => s + v, 0)) / routedRuns.length) / 10
  const kinds: Record<string, number> = {}
  let errors = 0
  for (const v of after.violations) {
    if (v.severity !== "error") continue
    errors++
    kinds[v.kind] = (kinds[v.kind] ?? 0) + 1
  }
  let track = 0
  for (const t of res.project.traces) for (let i = 1; i < t.points.length; i++) track += Math.hypot(t.points[i].x - t.points[i - 1].x, t.points[i].y - t.points[i - 1].y)
  const pv = pre.violations
  const row = {
    board: bench.id,
    way,
    parts: bench.looseIds.length,
    fixed: bench.fixedIds.size,
    placeMs: Math.round(placeMs),
    routeMs: Math.round(routeMs),
    overlapsBefore: pv.filter((v) => v.kind === "overlap").length,
    offBoard: offBoard(bench, placed),
    hpwl: Math.round(hpwl(bench, placed)),
    usedArea: Math.round(footprintArea(bench, placed)),
    boardArea: Math.round(bench.base.board.width * bench.base.board.height),
    ...proxies,
    connections,
    open: after.ratsnest.length,
    routedPct: routedMean,
    routedRuns,
    ...(crashed ? { routerCrash: crashed } : {}),
    vias: res.project.vias.length,
    trackMm: Math.round(track),
    errors,
    errorKinds: kinds,
    ...extra,
  }
  return { row, routed: res.project }
}

// ─── the run ────────────────────────────────────────────────────────────────

// ─── routers: the same human placement through every router ────────────────
//
//   ROUTER_BENCH=ours30,ours300,freerouting,krt ROUTER_TOOLS=<tools dir> ROUTER_OURS30=<placement results dir>
//   [ROUTER_LIMIT_S=600] with PLACE_BENCH_DIR and PLACE_BENCH_OUT as above.
//
// Scored on signal connections only (nets no zone pours): every tool joins a pour its own way, so pours would score how
// each fills a plane, not how it routes. Each result comes back into the editor and our own checks count what is open.

const ROUTERS = (process.env.ROUTER_BENCH ?? "").split(",").map((s) => s.trim()).filter(Boolean)
const PLACEMENTS = (process.env.ROUTER_PLACEMENTS ?? "human").split(",").map((s) => s.trim()).filter(Boolean)
const TOOLS = process.env.ROUTER_TOOLS ?? ""
const LIMIT_S = Number(process.env.ROUTER_LIMIT_S ?? 600)

/** Nets a real pour covers. Not a teardrop: KiCad keeps those as zones too, one per pad or track end, on nearly every net. */
function pouredNets(p: Project): Set<string> {
  return new Set(p.zones.filter((z) => z.net && !z.keepout && !z.teardrop).map((z) => z.net))
}

/** Open signal connections: the ratsnest of every net no zone pours. */
function openSignals(p: Project, poured: Set<string>): number {
  const a = getPcbAnalysis(p)
  const nameOf = new Map(computeConnectivity(p).nets.map((n) => [n.id, n.name]))
  return a.ratsnest.filter((r) => !poured.has(nameOf.get(r.netId) ?? "")).length
}

/** tscircuit's layer names: top, inner1..., bottom. */
const tsLayer = (l: string) => (l === "top" || l === "bottom" ? l : `inner${l.replace(/^in/, "")}`)
const fromTsLayer = (l: string): CopperLayer => (l === "top" || l === "bottom" ? l : (`in${l.replace(/^inner/, "")}` as CopperLayer))

/** The board as tscircuit's autorouter reads it (SimpleRouteJson): every pad a rectangle, each signal net a connection. */
function toSimpleRouteJson(p: Project, poured: Set<string>) {
  const layers = copperLayers(p.board)
  const all = layers.map(tsLayer)
  const sch = computeConnectivity(p)
  const nameOf = new Map(sch.nets.map((n) => [n.id, n.name]))
  const pins = new Map<string, { x: number; y: number; layers: string[] }[]>()
  const pads: { box: Box; layers: string[]; net: string | undefined }[] = []
  const bd = p.board
  // A pad off the board (a part a placer left beside it) is left out: tscircuit refuses a whole board for one point outside it.
  const onTheBoard = (x: number, y: number) => Math.abs(x - bd.x) <= bd.width / 2 && Math.abs(y - bd.y) <= bd.height / 2
  for (const c of resolvedComponents(p).filter((c) => onBoard(c) && !!c.footprint && c.pcb.placed)) {
    for (const pad of pcbPads(c, layers.length)) {
      if (!onTheBoard(pad.x, pad.y)) continue
      const ring = padOutline(pad)[0] ?? []
      const box = ring.length ? { minX: Math.min(...ring.map((q) => q.x)), maxX: Math.max(...ring.map((q) => q.x)), minY: Math.min(...ring.map((q) => q.y)), maxY: Math.max(...ring.map((q) => q.y)) } : { minX: pad.x - pad.width / 2, maxX: pad.x + pad.width / 2, minY: pad.y - pad.height / 2, maxY: pad.y + pad.height / 2 }
      const on = pad.holeDiameter ? all : pad.layers.filter((l) => layers.includes(l)).map(tsLayer)
      const id = pad.pin ? sch.pinNet.get(pinKey(c.id, pad.pin)) : undefined
      const net = id && !poured.has(nameOf.get(id) ?? "") ? id : undefined
      pads.push({ box, layers: on.length ? on : all, net })
      if (net) (pins.get(net) ?? pins.set(net, []).get(net)!).push({ x: pad.x, y: pad.y, layers: on.length ? on : all })
    }
  }
  const conn = new Map<string, string>()
  for (const [net, list] of pins) if (list.length >= 2) conn.set(net, `N${conn.size + 1}`)
  const b = p.board
  const r = p.rules
  const srj = {
    layerCount: layers.length,
    minTraceWidth: r.minTraceWidth || r.traceWidth,
    nominalTraceWidth: r.traceWidth,
    minViaPadDiameter: r.viaDiameter,
    minViaHoleDiameter: r.viaDrill,
    // One margin for the whole board: the strictest class's, the only one that keeps every net legal.
    defaultObstacleMargin: Math.max(r.clearance, classIndex(r).worst, r.minClearance ?? 0),
    minBoardEdgeClearance: Math.max(r.edgeClearance ?? 0, 0.1),
    bounds: { minX: b.x - b.width / 2, maxX: b.x + b.width / 2, minY: b.y - b.height / 2, maxY: b.y + b.height / 2 },
    obstacles: pads.map((pd) => ({
      type: "rect",
      layers: pd.layers,
      center: { x: (pd.box.minX + pd.box.maxX) / 2, y: (pd.box.minY + pd.box.maxY) / 2 },
      width: pd.box.maxX - pd.box.minX,
      height: pd.box.maxY - pd.box.minY,
      connectedTo: pd.net && conn.has(pd.net) ? [conn.get(pd.net)!] : [],
    })),
    connections: [...conn].map(([net, name]) => ({
      name,
      pointsToConnect: pins.get(net)!.map((q) => (q.layers.length === 1 ? { x: q.x, y: q.y, layer: q.layers[0] } : { x: q.x, y: q.y, layers: q.layers })),
    })),
  }
  return { srj, connections: conn.size }
}

type TsRoute = { route_type: "wire"; x: number; y: number; width: number; layer: string } | { route_type: "via"; x: number; y: number; from_layer: string; to_layer: string }

/** tscircuit's routed traces as ours: each run of wire points on one layer is a trace, each via a via. */
function fromTsTraces(traces: { route: TsRoute[] }[], p: Project): { traces: Trace[]; vias: Via[] } {
  const outT: Trace[] = []
  const outV: Via[] = []
  let k = 0
  for (const t of traces) {
    let run: { layer: string; width: number; points: { x: number; y: number }[] } | null = null
    const flush = () => {
      if (run && run.points.length >= 2) outT.push({ id: `ts${k++}`, layer: fromTsLayer(run.layer), width: run.width, points: run.points })
      run = null
    }
    for (const step of t.route) {
      if (step.route_type === "via") {
        if (run) run.points.push({ x: step.x, y: step.y })
        flush()
        outV.push({ id: `tsv${k++}`, x: step.x, y: step.y, diameter: p.rules.viaDiameter, drill: p.rules.viaDrill })
        continue
      }
      if (!run || run.layer !== step.layer) {
        flush()
        run = { layer: step.layer, width: step.width, points: [] }
      }
      run.points.push({ x: step.x, y: step.y })
    }
    flush()
  }
  return { traces: outT, vias: outV }
}

function runTool(cmd: string, args: string[], cwd: string, logPath: string, env: Record<string, string> = {}) {
  const t0 = performance.now()
  const r = spawnSync(cmd, args, { cwd, env: { ...process.env, ...env }, timeout: LIMIT_S * 1000, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })
  writeFileSync(logPath, `${r.stdout ?? ""}\n--- stderr ---\n${r.stderr ?? ""}\n--- status ${r.status} signal ${r.signal} error ${r.error?.message ?? ""}`)
  return { seconds: Math.round((performance.now() - t0) / 100) / 10, timedOut: r.signal === "SIGTERM" || /ETIMEDOUT/.test(r.error?.message ?? ""), status: r.status }
}

describe.skipIf(!DIR || !ROUTERS.length)("router benchmark", () => {
  const files = DIR ? readdirSync(DIR).filter((f) => f.endsWith(".json")) : []
  const all = files.map((f) => f.replace(/\.json$/, ""))
  const ids = ONLY ? ONLY.filter((id) => all.includes(id)) : all
  for (const id of ids) {
    it(id, { timeout: 4 * 3_600_000 }, async () => {
      await inScope(async () => {
        const out = join(OUT, "routers")
        mkdirSync(out, { recursive: true })
        const bench = prepare(id, readFileSync(join(DIR!, `${id}.json`), "utf8"))
        const prior = join(out, `${id}.json`)
        const rows: Record<string, unknown>[] = existsSync(prior) ? JSON.parse(readFileSync(prior, "utf8")) : []
        const done = new Set(rows.map((r) => r.router))
        // Each placement routed: the designer's ("human"), or a way of the placement bench, from its saved placed project.
        for (const way of PLACEMENTS) {
        let placed: Project
        if (way === "human") placed = { ...bench.base, traces: [], vias: [], zones: bench.stripped.zones }
        else {
          const file = join(process.env.ROUTER_OURS30 ?? OUT, `${id}.${way}.placed.json`)
          if (!existsSync(file)) continue
          const theirs = parseProjectFile(readFileSync(file, "utf8"), { id })
          registerProjectParts(theirs)
          placed = { ...theirs, traces: [], vias: [], zones: bench.stripped.zones, kicad: theirs.kicad ? { ...theirs.kicad, checks: undefined } : theirs.kicad }
        }
        const poured = pouredNets(placed)
        const total = openSignals(placed, poured)
        /** A row's name: the router, with the placement after an @ unless it is the designer's. */
        const keyOf = (router: string) => (way === "human" ? router : `${router}@${way}`)
        const save = (router: string, open: number | null, extra: Record<string, unknown>) => {
          const row = { board: id, router: keyOf(router), placement: way, signalConnections: total, open, routedPct: open === null ? null : total ? Math.round((1000 * (total - open)) / total) / 10 : 100, ...extra }
          rows.push(row)
          writeFileSync(prior, JSON.stringify(rows, null, 2))
          console.log(JSON.stringify(row))
        }
        // Rule breaks in each router's copper, by our own checks and the board's own rules: shorts and clearances between
        // nets, copper too close to a hole or the edge. Counted for every saved result that has none yet.
        const BREAKS = ["short", "clearance", "hole-clearance", "edge-clearance"]
        const ruleBreaks = (routed: Project) => {
          const out: Record<string, number> = {}
          for (const v of getPcbAnalysis(routed).violations) {
            if (v.severity !== "error" || !BREAKS.includes(v.kind)) continue
            // KiCad's hole clearance (copper to a drilled hole) is reported as a clearance: told apart by its message.
            const kind = v.kind === "clearance" && /^Hole clearance/.test(v.message) ? "hole-clearance" : v.kind
            out[kind] = (out[kind] ?? 0) + 1
          }
          return out
        }
        const baseline = ruleBreaks(placed)
        const scoreBreaks = () => {
          for (const row of rows) {
            if (row.breaks || row.open === null || ((row.placement as string | undefined) ?? "human") !== way) continue
            const file = row.router === keyOf("ours30") ? join(process.env.ROUTER_OURS30 ?? OUT, `${id}.${way}.routed.json`) : join(out, `${id}.${row.router}`, "routed.json")
            if (!existsSync(file)) continue
            const routed = parseProjectFile(readFileSync(file, "utf8"), { id })
            const counts = ruleBreaks({ ...placed, traces: routed.traces, vias: routed.vias })
            // Less what the board has with no copper at all (its own parts too close, say): only what the routing added.
            row.breaks = Object.fromEntries(BREAKS.map((k) => [k, Math.max(0, (counts[k] ?? 0) - (baseline[k] ?? 0))]))
            writeFileSync(prior, JSON.stringify(rows, null, 2))
          }
        }
        scoreBreaks()
        for (const router of ROUTERS) {
          if (done.has(keyOf(router))) continue
          const dir = join(out, `${id}.${keyOf(router)}`)
          mkdirSync(dir, { recursive: true })
          if (router === "ours30" && existsSync(join(process.env.ROUTER_OURS30 ?? OUT, `${id}.${way}.routed.json`))) {
            // Already routed by the placement bench (30 s): read it back.
            const path = join(process.env.ROUTER_OURS30 ?? OUT, `${id}.${way}.routed.json`)
            const routed = parseProjectFile(readFileSync(path, "utf8"), { id })
            registerProjectParts(routed)
            save(router, openSignals(routed, poured), { seconds: 30, traces: routed.traces.length, vias: routed.vias.length })
          } else if (/^(ours|old|new|fin)\d+f?a?l?p?$/.test(router)) {
            // ours<seconds> and old<seconds>: the router as it was (no fan-out, outer layers first), routed fresh, or with the flags given:
            // f, BGAs fanned out first; a, every layer from the first pass; l, layer costs (outer dearer, inner layers with a direction).
            // new<seconds> and fin<seconds>: the router as it is, which decides for itself (`withDenseMode`); new was measured before the
            // dense-board mode took in the layer costs (November 24 2026), fin after. Tried that day and dropped: the repair given half the
            // time (-6 points), run whatever is open, harder (ten tries, sixteen taken up, sideways moves), as a walk keeping its best, or one
            // level deeper (what it took up pushing others aside in turn) (none moved a board: at 30, 60, 120 and 300 s the boards stop at the
            // same share; of the connections it tries, most find no way even across the run's own copper, or what they take up finds none
            // back); the BGA's outer ring fanned out too (-3 to
            // -14); the grid laid on a BGA's ball channels, and keepouts a quarter cell or at most 0.06 mm over their clearance (no gain
            // beyond Corne's own spread, 39 to 61% from one run to the next). November 25: exact keepouts (`Router.reach`) near fine-pitch
            // pads kept (76.3 to 78.4% on 15 boards, each board routed the three ways back to back); exact everywhere dropped (79.0%, more
            // rule breaks, and 67 to 9% on Glasgow on a loaded machine). Later that day, kept: a search fails early when its target is walled
            // in (`SEAL_CHECK_AT`, 77.4 to 82.1% on 14 boards) and the heuristic weighted 1.25 (to 83.4%). Dropped: exact keepouts round BGA
            // balls (+0.2: Schoko +5, Glasgow -3, Sechzig -2), the BGA fan-out with the smallest via allowed (Glasgow -8), the router's vias the
            // smallest allowed (Cynthion -5), two BGA rings left unfanned (-20 to -45), BGA nets narrower (Cynthion -20), a search cap of
            // 200,000 (Sechzig -4), the seal check at 8,000 and 120,000 cells (0), and the repair given 30% of a 30 s limit whatever is open
            // (-5: Glasgow 72 to 20%, Keks 77 to 66%). Every connection left open routes alone on the board: the rest is crowding.
            // A trailing p routes along the planes too (`throughPlanes`), as the router did before November 26.
            const m = /^(ours|old|new|fin)(\d+)(f?)(a?)(l?)(p?)$/.exec(router)!
            const seconds = Number(m[2])
            const auto = m[1] === "new" || m[1] === "fin"
            const fanout = m[3] === "f"
            const allLayersFirst = m[4] === "a"
            const layerCosts = m[5] === "l"
            const throughPlanes = m[6] === "p"
            const t0 = performance.now()
            let routed = placed
            let crash: string | undefined
            try {
              routed = autoroute(placed, {
                timeLimitMs: seconds * 1000,
                ...(auto ? {} : { fanout, allLayersFirst }),
                ...(layerCosts && { layerCosts }),
                ...(throughPlanes && { throughPlanes }),
              }).project
            } catch (error) {
              crash = String((error as Error).message)
            }
            writeFileSync(join(dir, "routed.json"), serializeProject(routed))
            save(router, openSignals(routed, poured), { seconds: Math.round((performance.now() - t0) / 1000), traces: routed.traces.length, vias: routed.vias.length, ...(crash ? { crash } : {}) })
          } else if (router === "freerouting" || router === "freerouting-fast") {
            const board = toSpecctra(placed, { skipNets: poured })
            writeFileSync(join(dir, "in.dsn"), board.dsn)
            const java = join(TOOLS, "jre25", readdirSync(join(TOOLS, "jre25")).find((d) => d.startsWith("jdk"))!, "bin", "java.exe")
            // 12 passes and no optimizer: Freerouting writes its session only at the very end, so it has to get there.
            const run = runTool(java, ["-Djava.awt.headless=true", "-Xmx1200m", "-jar", join(TOOLS, "freerouting", "freerouting-2.5.0.jar"), "-de", join(dir, "in.dsn"), "-do", join(dir, "out.ses"), "-mp", router === "freerouting-fast" ? "2" : "12"], dir, join(dir, "log.txt"), { FREEROUTING__GUI__ENABLED: "false", FREEROUTING__ROUTER__OPTIMIZER__ENABLED: "false" })
            if (!existsSync(join(dir, "out.ses"))) {
              save(router, null, { ...run, note: run.timedOut ? "timed out before writing a session" : "no session written" })
              continue
            }
            const { traces, vias } = fromSpecctraSession(readFileSync(join(dir, "out.ses"), "utf8"), board, placed)
            const routed = { ...placed, traces, vias }
            writeFileSync(join(dir, "routed.json"), serializeProject(routed))
            save(router, openSignals(routed, poured), { ...run, traces: traces.length, vias: vias.length, nets: board.nets.size })
          } else if (/^hybridr?\d*$/.test(router)) {
            // Ours for 30 s, then Freerouting (12 passes) finishes what is left, our copper handed to it as wiring it keeps (`fixed`).
            const t0 = performance.now()
            const ours = autoroute(placed, { timeLimitMs: 30_000 }).project
            const oursSeconds = Math.round((performance.now() - t0) / 100) / 10
            const an = getPcbAnalysis(ours)
            const nameOfNet = new Map(computeConnectivity(ours).nets.map((n) => [n.id, n.name]))
            const netOf = (id: string | null | undefined) => {
              const name = id ? nameOfNet.get(id) : undefined
              return name && !poured.has(name) ? name : null
            }
            const fixed = {
              traces: ours.traces.map((t) => ({ layer: t.layer, width: t.width, points: t.points, net: netOf(an.traceNet.get(t.id)) })),
              vias: ours.vias.map((v) => ({ x: v.x, y: v.y, net: netOf(an.viaNet.get(v.id)), diameter: v.diameter, drill: v.drill })),
              // hybridr: handed over as Freerouting's own, to take up again; hybrid: kept where ours put it.
              type: router.startsWith("hybridr") ? ("route" as const) : ("protect" as const),
            }
            const board = toSpecctra(placed, { skipNets: poured, fixed })
            writeFileSync(join(dir, "in.dsn"), board.dsn)
            const java = join(TOOLS, "jre25", readdirSync(join(TOOLS, "jre25")).find((d) => d.startsWith("jdk"))!, "bin", "java.exe")
            const run = runTool(java, ["-Djava.awt.headless=true", "-Xmx1200m", "-jar", join(TOOLS, "freerouting", "freerouting-2.5.0.jar"), "-de", join(dir, "in.dsn"), "-do", join(dir, "out.ses"), "-mp", /^hybridr?(\d+)$/.exec(router)?.[1] ?? "12"], dir, join(dir, "log.txt"), { FREEROUTING__GUI__ENABLED: "false", FREEROUTING__ROUTER__OPTIMIZER__ENABLED: "false" })
            let routed = ours
            let added = 0
            if (existsSync(join(dir, "out.ses"))) {
              const { traces, vias } = fromSpecctraSession(readFileSync(join(dir, "out.ses"), "utf8"), board, placed)
              // A session lists the wiring it was given too: ours is kept as it is, and only what is new is added.
              const at = (q: { x: number; y: number }) => `${q.x.toFixed(3)},${q.y.toFixed(3)}`
              const key = (t: { layer: string; points: { x: number; y: number }[] }) => `${t.layer}|${t.points.map(at).join(";")}`
              const have = new Set(ours.traces.flatMap((t) => [key(t), key({ ...t, points: [...t.points].reverse() })]))
              const haveV = new Set(ours.vias.map(at))
              const newT = traces.filter((t) => !have.has(key(t)))
              const newV = vias.filter((v) => !haveV.has(at(v)))
              added = newT.length
              routed = { ...ours, traces: [...ours.traces, ...newT], vias: [...ours.vias, ...newV] }
            }
            writeFileSync(join(dir, "routed.json"), serializeProject(routed))
            save(router, openSignals(routed, poured), {
              seconds: Math.round((oursSeconds + run.seconds) * 10) / 10,
              oursSeconds,
              freeroutingSeconds: run.seconds,
              timedOut: run.timedOut,
              oursOpen: openSignals(ours, poured),
              added,
              traces: routed.traces.length,
              vias: routed.vias.length,
              ...(existsSync(join(dir, "out.ses")) ? {} : { note: "Freerouting wrote no session: ours alone" }),
            })
          } else if (router === "tscircuit" || router === "tscircuit30") {
            const { srj, connections } = toSimpleRouteJson(placed, poured)
            writeFileSync(join(dir, "in.srj.json"), JSON.stringify(srj))
            const ts = join(TOOLS, "tscircuit")
            const run = runTool(process.execPath, ["--max-old-space-size=1500", join(ts, "run.mjs"), join(dir, "in.srj.json"), join(dir, "out.json"), String(router === "tscircuit30" ? 30 : LIMIT_S - 30)], ts, join(dir, "log.txt"))
            if (!existsSync(join(dir, "out.json"))) {
              save(router, null, { ...run, note: run.timedOut ? "timed out before writing traces" : "no traces written" })
              continue
            }
            const res = JSON.parse(readFileSync(join(dir, "out.json"), "utf8")) as { solved: boolean; failed: boolean; timedOut: boolean; error: string | null; traces: { route: TsRoute[] }[] }
            const { traces, vias } = fromTsTraces(res.traces, placed)
            const routed = { ...placed, traces, vias }
            writeFileSync(join(dir, "routed.json"), serializeProject(routed))
            save(router, openSignals(routed, poured), { ...run, solved: res.solved, failed: res.failed, toolTimedOut: res.timedOut, error: res.error?.slice(0, 200) ?? undefined, traces: traces.length, vias: vias.length, connections })
          } else if (router === "krt" || router === "krt-quick") {
            const written = writeKicadBoard(placed)
            writeFileSync(join(dir, "in.kicad_pcb"), written.text)
            const krt = join(TOOLS, "krt", "KiCadRoutingTools-main")
            // Its router (route.py) on every copper layer, the poured nets left out as Freerouting is given them: its whole-board
            // pipeline (autoroute.py) runs a chain of steps that took over 20 minutes on most of these boards.
            const kicadLayers = copperLayers(placed.board).map((l) => (l === "top" ? "F.Cu" : l === "bottom" ? "B.Cu" : `In${l.replace(/^in/, "")}.Cu`))
            const netArgs = ["*", ...[...poured].map((n) => `!${n.replace(/[[\]]/g, "?")}`)]
            // --escalation off: by default it lowers the board's clearance until the copper fits, and writes the lower rule back.
            const run = runTool(join(TOOLS, "krt", "venv", "Scripts", "python.exe"), [join(krt, "py_router", "route.py"), join(dir, "in.kicad_pcb"), join(dir, "out.kicad_pcb"), "--layers", ...kicadLayers, "--escalation", "off", ...(router === "krt-quick" ? ["--quick", "2"] : []), "--nets", ...netArgs], krt, join(dir, "log.txt"))
            if (!existsSync(join(dir, "out.kicad_pcb"))) {
              save(router, null, { ...run, note: run.timedOut ? "timed out before writing a board" : "no board written" })
              continue
            }
            // Back through our own KiCad import, and its unrouted export the same way, so both are counted alike.
            const back = (text: string) => {
              const r = importKicadBoard(text)
              if (r.status !== "imported") throw new Error(`import refused: ${r.status}`)
              registerProjectParts(r.project)
              return { ...r.project, kicad: r.project.kicad ? { ...r.project.kicad, checks: undefined } : r.project.kicad }
            }
            const before = back(written.text)
            const after = back(readFileSync(join(dir, "out.kicad_pcb"), "utf8"))
            const total2 = openSignals(before, pouredNets(before))
            // Its copper on our own board, with the board's own rules (the file it writes may carry rules it lowered).
            const routed = { ...placed, traces: after.traces, vias: after.vias }
            writeFileSync(join(dir, "routed.json"), serializeProject(routed))
            save(router, openSignals(routed, poured), { ...run, traces: after.traces.length, vias: after.vias.length, importedTotal: total2 })
          }
        }
        scoreBreaks()
        }
      })
    })
  }
})

describe.skipIf(!DIR || ROUTERS.length > 0)("placement benchmark", () => {
  const files = DIR ? readdirSync(DIR).filter((f) => f.endsWith(".json")) : []
  const all = files.map((f) => f.replace(/\.json$/, ""))
  const ids = ONLY ? ONLY.filter((id) => all.includes(id)) : all
  for (const id of ids) {
    it(id, { timeout: 3_600_000 }, async () => {
      await inScope(async () => {
        mkdirSync(OUT, { recursive: true })
        const bench = prepare(id, readFileSync(join(DIR!, `${id}.json`), "utf8"))
        // The start every way shares, to load elsewhere (an AI placing it through MCP), and which parts stayed fixed.
        writeFileSync(join(OUT, `${id}.stripped.json`), serializeProject(bench.stripped))
        const refOf = new Map(bench.base.components.map((c) => [c.id, c.ref]))
        writeFileSync(join(OUT, `${id}.fixed.json`), JSON.stringify([...bench.fixedIds].map((i) => refOf.get(i))))
        // Resume: the ways a stopped run already scored are kept and not run again.
        const prior = join(OUT, `${id}.results.json`)
        const rows: { way: string }[] = existsSync(prior) ? (JSON.parse(readFileSync(prior, "utf8")) as { way: string }[]) : []
        const done = new Set(rows.map((r) => r.way))
        const save = (way: string, row: Record<string, unknown> & { way: string }, routed: Project) => {
          rows.push(row)
          writeFileSync(join(OUT, `${id}.${way}.routed.json`), serializeProject(routed))
          writeFileSync(join(OUT, `${id}.results.json`), JSON.stringify(rows, null, 2))
          console.log(JSON.stringify(row))
        }
        for (const way of WAYS) {
          if (done.has(way)) continue
          const t0 = performance.now()
          let placed: Project
          let extra: Record<string, unknown> = {}
          if (way === "human") placed = { ...bench.base, traces: [], vias: [], zones: bench.stripped.zones }
          else if (way.startsWith("file:")) {
            // A placement made elsewhere (an AI through MCP): `<DIR>/../ai/<id>.<label>.json`, its copper and its own areas dropped.
            const path = join(DIR!, "..", "ai", `${id}.${way.slice(5)}.json`)
            if (!existsSync(path)) continue
            // Only the parts' positions are taken, by id, from the raw file: production may write a newer format than this branch reads.
            const raw = JSON.parse(readFileSync(path, "utf8")) as { project: { components: Pick<ComponentInstance, "id" | "pcb">[] } }
            const pos = new Map(raw.project.components.map((c) => [c.id, c.pcb]))
            placed = { ...bench.stripped, components: bench.stripped.components.map((c) => (pos.has(c.id) ? { ...c, pcb: { ...pos.get(c.id)!, locked: c.pcb.locked } } : c)) }
          }
          else if (way === "D") placed = placeBothSides(bench.stripped, new Set(bench.looseIds), (v, only) => autoPlacePcb(v, false, { only }))
          else if (way === "A") {
            const r = placeAreasFirst(bench)
            placed = r.project
            extra = { sectors: r.sectors, sectorsBy: r.by }
          } else if (/^(B|C|AB)[12]?$/.test(way)) {
            // B1, AB1: every surface-mount part on top; B2, AB2: on the bottom what has no room on top; B, AB: each on its designer's side.
            const sideMode: SideMode | undefined = way.endsWith("1") ? "top" : way.endsWith("2") ? "auto" : undefined
            const kind = way.replace(/[12]$/, "")
            // The widest gap between parts that fits them all, as layout_pcb picks its own.
            let r: { project: Project; overflow: number; sectors?: number } = { project: bench.stripped, overflow: Infinity }
            let gap = 0
            // Down to courtyards touching, which KiCad allows and the humans' dense boards use.
            for (gap of [1.5, 1.0, 0.5, 0.05]) {
              const next = kind === "B" ? placeImportantFirst(bench, gap, undefined, sideMode) : kind === "AB" ? placeAreasImportant(bench, gap, sideMode) : placeAllAtOnce(bench, gap)
              if (next.overflow < r.overflow) r = next
              if (!r.overflow) break
            }
            placed = r.project
            extra = { overflow: r.overflow, gap, ...(r.sectors !== undefined && { sectors: r.sectors }) }
          } else continue
          const placeMs = performance.now() - t0
          writeFileSync(join(OUT, `${id}.${way}.placed.json`), serializeProject(placed))
          const { row, routed } = measure(bench, way, placed, placeMs, extra)
          save(way, row, routed)
        }
        if (!existsSync(join(OUT, `${id}.results.json`))) writeFileSync(join(OUT, `${id}.results.json`), "[]")
      })
    })
  }
})
