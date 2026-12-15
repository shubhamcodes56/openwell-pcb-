import { uid } from "../lib/id"
import { fromKicad, kicadHoleClearance } from "../model/checkRules"
import { computeConnectivity, pinKey } from "../model/connectivity"
import { classValues } from "../model/netClasses"
import { pcbPads, type WorldPad } from "../model/instances"
import { outlineGeometry } from "../model/outline"
import { padOutline } from "../model/padDistance"
import { planeLayers } from "../model/planes"
import { onBoard } from "../model/partFlags"
import { resolvedComponents } from "../model/ruleAreas"
import { copperLayers } from "../model/stack"
import type { CopperLayer, Project, Trace, Vec2, Via } from "../model/types"

/**
 * Specctra DSN out, and a Specctra session (SES) back in: the files an external autorouter such as Freerouting reads and
 * writes. Everything is written in micrometres with y up, as Specctra has it.
 *
 * Names are the file's own, made here: parts are `P<n>`, their pins `1`, `2`... by pad, nets `N<n>`, padstacks `PS<n>`. A
 * board's own designators and net names (`/DRAM_CAS#`, `Net-(C28-Pad1)`, a designator with a dash) cannot then break the
 * file's pin references, which split a part from its pin at a dash. `nets` maps them back.
 *
 * Each part is its own image, placed at its origin on the front at no angle, with its pads where they are on the board
 * (turned, and mirrored for a part on the back, already): an autorouter needs only where the copper is. A through-hole pad
 * is copper on every copper layer.
 */

const UM = 1000

export interface SpecctraOptions {
  /** Nets (by name) not given to the router: their pads stay as obstacles. A poured net, say, which the pour joins. */
  skipNets?: ReadonlySet<string>
  /**
   * Copper already on the board, written as wiring the router finishes the board around: each track and via with the name of the net it is
   * on, or null (no net, or one not given to the router, which then only keeps clear of it), and a via at its own size. `protect` keeps it
   * where it is; `route` lets the router take it up and lay it again, as its own.
   */
  fixed?: {
    traces: { layer: CopperLayer; width: number; points: Vec2[]; net: string | null }[]
    vias: { x: number; y: number; net: string | null; diameter: number; drill: number }[]
    type?: "protect" | "route"
  }
  /**
   * Leave the planes (`planeLayers`) to the router as signal layers. By default each is a power layer with a plane over the board:
   * Freerouting keeps such a layer clear, and routes along a power layer with no plane as along any other (its log says so).
   */
  throughPlanes?: boolean
}

export interface SpecctraBoard {
  dsn: string
  /** The file's net name (`N<n>`) to the project's. */
  nets: Map<string, string>
  layers: Map<string, CopperLayer>
}

const num = (mm: number) => String(Math.round(mm * UM * 10) / 10)
const q = (s: string) => `"${s.replace(/"/g, "'")}"`

function layerName(l: CopperLayer): string {
  if (l === "top") return "F.Cu"
  if (l === "bottom") return "B.Cu"
  return `In${l.replace(/^in/, "")}.Cu`
}

export function toSpecctra(project: Project, options: SpecctraOptions = {}): SpecctraBoard {
  const layers = copperLayers(project.board)
  const layerMap = new Map(layers.map((l) => [layerName(l), l]))
  const planes = options.throughPlanes ? new Set<CopperLayer>() : planeLayers(project)
  const sch = computeConnectivity(project)
  const netName = new Map(sch.nets.map((n) => [n.id, n.name]))
  const rules = project.rules

  // Pads, by part.
  const parts = resolvedComponents(project).filter((c) => onBoard(c) && !!c.footprint && c.pcb.placed)
  const padstacks = new Map<string, string>()
  const padstackDefs: string[] = []
  const images: string[] = []
  const placements: string[] = []
  const netPins = new Map<string, string[]>()
  const padstackOf = (pad: WorldPad): string => {
    const on = pad.holeDiameter ? layers : layers.filter((l) => pad.layers.includes(l))
    if (!on.length) return ""
    let shape: string
    if (pad.shape === "circle" && !pad.holeDiameter) shape = `circle LAYER ${num(pad.width)}`
    else if (pad.shape === "circle") shape = `circle LAYER ${num(Math.max(pad.width, pad.height))}`
    else {
      const ring = padOutline(pad)[0] ?? []
      if (ring.length < 3) return ""
      shape = `polygon LAYER 0 ${ring.map((p) => `${num(p.x - pad.x)} ${num(p.y - pad.y)}`).join(" ")}`
    }
    const key = `${on.join(",")}|${shape}`
    let name = padstacks.get(key)
    if (!name) {
      name = `PS${padstacks.size + 1}`
      padstacks.set(key, name)
      padstackDefs.push(`    (padstack ${name}\n${on.map((l) => `      (shape (${shape.replace("LAYER", layerName(l))}))`).join("\n")}\n      (attach off)\n    )`)
    }
    return name
  }
  parts.forEach((c, i) => {
    const p = `P${i + 1}`
    const pins: string[] = []
    pcbPads(c, layers.length).forEach((pad, k) => {
      const ps = padstackOf(pad)
      if (!ps) return
      const id = String(k + 1)
      pins.push(`      (pin ${ps} ${id} ${num(pad.x - c.pcb.x)} ${num(pad.y - c.pcb.y)})`)
      const net = pad.pin ? sch.pinNet.get(pinKey(c.id, pad.pin)) : undefined
      const name = net ? netName.get(net) : undefined
      if (net && name && !options.skipNets?.has(name)) (netPins.get(net) ?? netPins.set(net, []).get(net)!).push(`${p}-${id}`)
    })
    if (!pins.length) return
    images.push(`    (image IMG${i + 1}\n${pins.join("\n")}\n    )`)
    placements.push(`    (component IMG${i + 1} (place ${p} ${num(c.pcb.x)} ${num(c.pcb.y)} front 0))`)
  })

  // The board's edge: its first outer ring, else its box.
  const g = outlineGeometry(project.board)
  const b = project.board
  const outer = g?.rings.find((r) => !r.hole)?.pts ?? [
    { x: b.x - b.width / 2, y: b.y - b.height / 2 },
    { x: b.x + b.width / 2, y: b.y - b.height / 2 },
    { x: b.x + b.width / 2, y: b.y + b.height / 2 },
    { x: b.x - b.width / 2, y: b.y + b.height / 2 },
  ]
  const ring = [...outer, outer[0]]
  const holes = (g?.rings ?? []).filter((r) => r.hole)

  // Two rules of the board's that Specctra has no words for, written as copper and keepouts the router already keeps clear of.
  // Without them, Freerouting's routes broke 231 of Sechzig's hole clearances and 65 of Upduino's edge clearances.
  // A clearance as the checks hold it: never under the board's own minimum (`minClearance`, KiCad's), which LumenPnP sets at 0.2 mm over its
  // classes' 0.15 (Freerouting's routes broke 401 clearances there before).
  const floor = (c: number) => Math.max(c, rules.minClearance ?? 0)
  const minClearance = floor(Math.min(rules.clearance, ...[...new Set(netPins.keys())].map((id) => classValues(rules, netName.get(id) ?? id).clearance)))
  // KiCad's hole clearance: another net's copper keeps `holeNeed` from a via's drilled hole. Specctra knows only copper to copper,
  // so the via is written as copper wide enough that its clearance reaches as far (it is read back at its own size).
  const holeNeed = fromKicad(project) ? kicadHoleClearance(project) : 0
  const viaCopper = Math.max(rules.viaDiameter, rules.viaDrill + 2 * Math.max(0, holeNeed - minClearance))
  // The edge clearance: a keepout strip along every edge of the board (and of its cutouts), as wide as the clearance either side.
  const strips: string[] = []
  for (const r of [ring, ...holes.map((h) => [...h.pts, h.pts[0]])]) {
    for (let k = 1; k < r.length; k++) {
      const a = r[k - 1]
      const c = r[k]
      const len = Math.hypot(c.x - a.x, c.y - a.y)
      if (len < 1e-6 || !(rules.edgeClearance > 0)) continue
      const nx = (-(c.y - a.y) / len) * rules.edgeClearance
      const ny = ((c.x - a.x) / len) * rules.edgeClearance
      const pts = [
        { x: a.x + nx, y: a.y + ny },
        { x: c.x + nx, y: c.y + ny },
        { x: c.x - nx, y: c.y - ny },
        { x: a.x - nx, y: a.y - ny },
      ]
      strips.push(`    (keepout "" (polygon signal 0 ${pts.map((p) => `${num(p.x)} ${num(p.y)}`).join(" ")}))`)
    }
  }

  const via = `VIA_${num(rules.viaDiameter)}_${num(rules.viaDrill)}`
  const nets = new Map<string, string>()
  const netLines: string[] = []
  // Each net's class (its clearance and track width), grouped: a Specctra class per pair of values.
  const classes = new Map<string, { width: number; clearance: number; nets: string[] }>()
  for (const [id, pins] of netPins) {
    if (pins.length < 2) continue
    const n = `N${nets.size + 1}`
    const name = netName.get(id) ?? id
    nets.set(n, name)
    netLines.push(`    (net ${n} (pins ${pins.join(" ")}))`)
    const v = classValues(rules, name)
    const key = `${v.traceWidth}|${floor(v.clearance)}`
    const group = classes.get(key) ?? classes.set(key, { width: v.traceWidth, clearance: floor(v.clearance), nets: [] }).get(key)!
    group.nets.push(n)
  }
  const ruleOf = (width: number, clearance: number) =>
    `(rule (width ${num(width)}) (clearance ${num(clearance)}) (clearance ${num(clearance)} (type default_smd)) (clearance ${num(clearance / 4)} (type smd_smd)))`
  const rule = ruleOf(rules.traceWidth, floor(rules.clearance))
  const dsnNet = new Map([...nets].map(([n, name]) => [name, n]))
  const netTag = (name: string | null) => {
    const n = name ? dsnNet.get(name) : undefined
    return n ? ` (net ${n})` : ""
  }
  // A via already on the board is written at its own size, in a padstack of its own: the router's via is drawn wider for KiCad's hole
  // clearance (above), and at that size the vias our router placed broke the clearances it holds (460 of them on Sechzig).
  const type = options.fixed?.type ?? "protect"
  const fixedVias = new Map<string, string>()
  const fixedViaName = (d: number, drill: number) => {
    const key = `${num(d)}_${num(drill)}`
    if (!fixedVias.has(key)) fixedVias.set(key, `VIAF_${key}`)
    return fixedVias.get(key)!
  }
  // Copper on a net the router is not given (a poured net's stubs and vias) is a keepout, not wiring: as wiring on no net, each piece of it
  // touching its own net's pads was a short to the router (Sechzig, 300 of them).
  const named = (net: string | null) => !!net && dsnNet.has(net)
  const fixedTraces = (options.fixed?.traces ?? []).filter((t) => layers.includes(t.layer) && t.points.length >= 2)
  const keepTraces = fixedTraces.filter((t) => !named(t.net))
  const keepVias = (options.fixed?.vias ?? []).filter((v) => !named(v.net))
  const box = (a: Vec2, b: Vec2, half: number) => {
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1
    const ux = (b.x - a.x) / len
    const uy = (b.y - a.y) / len
    const [nx, ny] = [-uy * half, ux * half]
    const [ex, ey] = [ux * half, uy * half]
    return [
      { x: a.x - ex + nx, y: a.y - ey + ny },
      { x: b.x + ex + nx, y: b.y + ey + ny },
      { x: b.x + ex - nx, y: b.y + ey - ny },
      { x: a.x - ex - nx, y: a.y - ey - ny },
    ]
  }
  const keepouts = [
    ...keepTraces.flatMap((t) =>
      t.points.slice(1).map((b, k) => `    (keepout "" (polygon ${layerName(t.layer)} 0 ${box(t.points[k], b, t.width / 2).map((p) => `${num(p.x)} ${num(p.y)}`).join(" ")}))`),
    ),
    ...keepVias.map((v) => {
      const r = v.diameter / 2
      const pts = Array.from({ length: 8 }, (_, k) => ({ x: v.x + (r / Math.cos(Math.PI / 8)) * Math.cos((k * Math.PI) / 4 + Math.PI / 8), y: v.y + (r / Math.cos(Math.PI / 8)) * Math.sin((k * Math.PI) / 4 + Math.PI / 8) }))
      return `    (keepout "" (polygon signal 0 ${pts.map((p) => `${num(p.x)} ${num(p.y)}`).join(" ")}))`
    }),
  ]
  const wiring = [
    ...fixedTraces
      .filter((t) => named(t.net))
      .map((t) => `    (wire (path ${layerName(t.layer)} ${num(t.width)} ${t.points.map((p) => `${num(p.x)} ${num(p.y)}`).join(" ")})${netTag(t.net)} (type ${type}))`),
    ...(options.fixed?.vias ?? []).filter((v) => named(v.net)).map((v) => `    (via ${fixedViaName(v.diameter, v.drill)} ${num(v.x)} ${num(v.y)}${netTag(v.net)} (type ${type}))`),
  ]
  const fixedPadstacks = [...fixedVias].map(([key, name]) => `    (padstack ${name}\n${layers.map((l) => `      (shape (circle ${layerName(l)} ${key.split("_")[0]}))`).join("\n")}\n      (attach off)\n    )`)
  const classLines = [...classes.values()].map(
    (c, i) => `    (class C${i + 1} ${c.nets.join(" ")}\n      (circuit (use_via ${via}))\n      ${ruleOf(c.width, c.clearance)}\n    )`,
  )

  const dsn = `(pcb ${q(project.name || "board")}
  (parser
    (string_quote ")
    (space_in_quoted_tokens on)
    (host_cad "Cherry Blossom")
    (host_version "specctra.ts")
  )
  (resolution um 10)
  (unit um)
  (structure
${layers.map((l, i) => `    (layer ${layerName(l)} (type ${planes.has(l) ? "power" : "signal"}) (property (index ${i})))`).join("\n")}
    (boundary (path pcb 0 ${ring.map((p) => `${num(p.x)} ${num(p.y)}`).join(" ")}))${[...planes].map((l) => `\n    (plane ${q(`PLANE_${layerName(l)}`)} (polygon ${layerName(l)} 0 ${ring.map((p) => `${num(p.x)} ${num(p.y)}`).join(" ")}))`).join("")}
${holes.map((h) => `    (keepout "" (polygon signal 0 ${h.pts.map((p) => `${num(p.x)} ${num(p.y)}`).join(" ")}))`).join("\n")}
${strips.join("\n")}${keepouts.map((k) => `\n${k}`).join("")}
    (via ${via})
    ${rule}
  )
  (placement
${placements.join("\n")}
  )
  (library
${images.join("\n")}
${padstackDefs.join("\n")}
    (padstack ${via}
${layers.map((l) => `      (shape (circle ${layerName(l)} ${num(viaCopper)}))`).join("\n")}
      (attach off)
    )${fixedPadstacks.map((ps) => `\n${ps}`).join("")}
  )
  (network
${netLines.join("\n")}
${classLines.join("\n")}
  )
  (wiring${wiring.length ? `\n${wiring.join("\n")}\n  ` : ""})
)
`
  return { dsn, nets, layers: layerMap }
}

// ─── reading a session back ─────────────────────────────────────────────────

type Sx = string | Sx[]

function parseSexpr(text: string): Sx[] {
  const root: Sx[] = []
  const stack: Sx[][] = [root]
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === "(") {
      const list: Sx[] = []
      stack[stack.length - 1].push(list)
      stack.push(list)
      i++
    } else if (ch === ")") {
      stack.pop()
      i++
    } else if (ch === '"') {
      const end = text.indexOf('"', i + 1)
      stack[stack.length - 1].push(text.slice(i + 1, end < 0 ? text.length : end))
      i = end < 0 ? text.length : end + 1
    } else if (/\s/.test(ch)) i++
    else {
      let j = i
      while (j < text.length && !/[\s()]/.test(text[j])) j++
      stack[stack.length - 1].push(text.slice(i, j))
      i = j
    }
  }
  return root
}

const isList = (x: Sx): x is Sx[] => Array.isArray(x)
const head = (x: Sx) => (isList(x) && typeof x[0] === "string" ? x[0] : "")
function find(x: Sx[], name: string): Sx[] | undefined {
  for (const c of x) {
    if (head(c) === name) return c as Sx[]
    if (isList(c)) {
      const f = find(c, name)
      if (f) return f
    }
  }
  return undefined
}

/** The wires and vias a Specctra session routed, as the project's traces and vias (on the project's own net names). */
export function fromSpecctraSession(ses: string, board: SpecctraBoard, project: Project): { traces: Trace[]; vias: Via[] } {
  const tree = parseSexpr(ses)
  const routes = find(tree, "routes")
  const traces: Trace[] = []
  const vias: Via[] = []
  if (!routes) return { traces, vias }
  // Coordinates are in units of the session's resolution (`um 10`: tenths of a micrometre).
  const res = find(routes, "resolution")
  const perUm = res && typeof res[2] === "string" ? Number(res[2]) : 1
  const mm = (v: string) => Number(v) / perUm / UM
  const network = find(routes, "network_out")
  for (const net of network ?? []) {
    if (head(net) !== "net" || !isList(net)) continue
    const name = board.nets.get(String(net[1])) ?? String(net[1])
    for (const item of net.slice(2)) {
      if (head(item) === "wire" && isList(item)) {
        const path = item.find((p) => head(p) === "path") as Sx[] | undefined
        if (!path) continue
        const layer = board.layers.get(String(path[1]))
        if (!layer) continue
        const width = mm(String(path[2]))
        const nums = path.slice(3).map(String)
        const points = []
        for (let k = 0; k + 1 < nums.length; k += 2) points.push({ x: mm(nums[k]), y: mm(nums[k + 1]) })
        if (points.length >= 2) traces.push({ id: uid("t"), layer, width, points, net: name })
      } else if (head(item) === "via" && isList(item)) {
        const x = mm(String(item[2]))
        const y = mm(String(item[3]))
        vias.push({ id: uid("v"), x, y, diameter: project.rules.viaDiameter, drill: project.rules.viaDrill, routedNet: name })
      }
    }
  }
  return { traces, vias }
}
