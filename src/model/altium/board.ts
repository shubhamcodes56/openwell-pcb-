import { uuidFrom } from "../../export/kicadUuid"
import { arcBand, arcPiece, flatten, onCircle, outlinePieces, rotateAbout, signedArea2, stadium, sweepOf, type Piece } from "./geometry"
import { Notes, plural } from "./notes"
import {
  isCopper,
  isPlane,
  LAYER,
  NONE,
  POLYGON_BOARD,
  type AltiumArc,
  type AltiumComponent,
  type AltiumFill,
  type AltiumPad,
  type AltiumPcb,
  type AltiumRegion,
  type AltiumRule,
  type AltiumText,
  type AltiumTrack,
  type PadShape,
  type Vec,
} from "./pcbDoc"
import { charCodeText, outOfBom } from "./records"
import { q, render, type Sx } from "./sexpr"
import { unionRegions } from "./union"
import { kicadReference, overbar } from "./text"

// The board as a `.kicad_pcb` (KiCad 9, stamp 20241229), written for the KiCad importer, which reads it exactly or not at all. It is what KiCad's
// own Altium importer makes of a board (`pcbnew/pcb_io/altium/altium_pcb.cpp`), in a file: the copper stack followed from the top layer down, a
// footprint for every component with the pads, drawings and texts that name it, copper with its nets, pours as zones the editor fills, keep-outs
// as rule areas, the board's shape from `Board6` and its cutouts on Edge.Cuts. Altium's frame is y up in a ten-thousandth of a mil; KiCad's is y
// down in millimetres, so y is negated and the board is put in the middle of a page.

/** What the board writer gives back besides the text: each component's reference, by its index in `Components6`, for the schematic. */
export interface BoardText {
  text: string
  /** The design's rules and net classes as a `.kicad_pro` (JSON), where KiCad keeps them: the board file holds only its mask and paste margins. */
  project: string
  /** The reference each Altium component got (`UNK1` for one whose designator is a number, as KiCad names those). */
  references: string[]
}

const PAPERS: [string, number, number][] = [
  ["A4", 297, 210],
  ["A3", 420, 297],
  ["A2", 594, 420],
  ["A1", 841, 594],
  ["A0", 1189, 841],
]

/** KiCad 9's layer table: the fixed layers after the copper ones. */
const FIXED_LAYERS: [number, string, string][] = [
  [9, "F.Adhes", "user"],
  [11, "B.Adhes", "user"],
  [13, "F.Paste", "user"],
  [15, "B.Paste", "user"],
  [5, "F.SilkS", "user"],
  [7, "B.SilkS", "user"],
  [1, "F.Mask", "user"],
  [3, "B.Mask", "user"],
  [17, "Dwgs.User", "user"],
  [19, "Cmts.User", "user"],
  [21, "Eco1.User", "user"],
  [23, "Eco2.User", "user"],
  [25, "Edge.Cuts", "user"],
  [27, "Margin", "user"],
  [31, "F.CrtYd", "user"],
  [29, "B.CrtYd", "user"],
  [35, "F.Fab", "user"],
  [33, "B.Fab", "user"],
]

/** The user layers KiCad 9 has: `User.1` to `User.45`. */
const MAX_USER_LAYERS = 45

const ALL_KEEPOUTS = 0x1f
const KEEPOUT_VIA = 0x01
const KEEPOUT_TRACK = 0x02
const KEEPOUT_COPPER = 0x04
const KEEPOUT_SMD = 0x08
const KEEPOUT_TH = 0x10

/** A rule's scope that matches everything. */
const scopeAll = (s: string) => {
  const t = s.trim().toUpperCase()
  return t === "" || t === "ALL" || t === "TRUE"
}

/** The net class a scope names alone (`InNetClass('Power')`), if that is all it says. */
const scopeClass = (s: string): string | null => /^\s*InNetClass\s*\(\s*'([^']*)'\s*\)\s*$/i.exec(s)?.[1] ?? null

const scopePolygon = (s: string) => /INPOLY|ISPOLY/i.test(s)

/**
 * Each component's reference, by its index in `Components6`: its designator text on the board (the annotated one, `3H2` for the third channel
 * of a repeated sheet), else the schematic's designator it was made from; one that is only a number gets `UNK` before it, and one taken twice a
 * suffix.
 */
export function boardReferences(pcb: AltiumPcb): string[] {
  const inComponent = (c: number) => c !== NONE && c < pcb.components.length
  const references: string[] = []
  const used = new Set<string>()
  const designatorText = new Map<number, string>()
  for (const t of pcb.texts) if (t.designator && inComponent(t.component) && !designatorText.has(t.component) && t.text.trim() && !t.text.startsWith(".")) designatorText.set(t.component, t.text.trim())
  pcb.components.forEach((c, i) => {
    let ref = kicadReference(designatorText.get(i) ?? c.designator) || `UNK${i + 1}`
    const base = ref
    for (let k = 2; used.has(ref); k++) ref = `${base}_${k}`
    used.add(ref)
    references.push(ref)
  })
  return references
}

/** The board as a `.kicad_pcb`. `rename` gives a net the name the schematic's local labels give it (`/S5`, `/Power/EN`), by its name in lower case. */
export function writeBoard(pcb: AltiumPcb, notes: Notes, name: string, rename: ReadonlyMap<string, string> = new Map(), schematicRefs: ReadonlySet<string> = new Set()): BoardText {
  const out: Sx[] = []
  let uuidCount = 0
  const uuid = (kind: string) => q(uuidFrom(`altium:${name}:${kind}:${uuidCount++}`))

  // ---------- the copper stack ----------
  // The stack as Altium links it from the top layer; a stack of an odd count gets an unused inner layer before the bottom, as KiCad's importer
  // adds one (KiCad's stacks have an even count).
  const stack = pcb.board.copper.length >= 2 ? [...pcb.board.copper] : [LAYER.top, LAYER.bottom]
  const copperNames = new Map<number, string>()
  const kicadCopper: string[] = []
  const odd = stack.length % 2 === 1
  const count = odd ? stack.length + 1 : stack.length
  stack.forEach((id, i) => {
    const name = i === 0 ? "F.Cu" : i === stack.length - 1 ? "B.Cu" : `In${i}.Cu`
    copperNames.set(id, name)
  })
  for (let i = 0; i < count; i++) kicadCopper.push(i === 0 ? "F.Cu" : i === count - 1 ? "B.Cu" : `In${i}.Cu`)
  if (odd) notes.once("odd-stack", `the ${stack.length} copper layers`, `The editor's boards have an even number of copper layers, so an unused inner layer was added before the bottom one.`)
  const planeLayers = stack.filter(isPlane)

  // ---------- the other layers ----------
  // Mechanical layers by what they hold (a courtyard or an assembly drawing by its name or kind), else User.N as KiCad maps Mechanical N.
  const usedUser = new Set<string>()
  const layerName = (id: number): string | null => {
    const fixed: Record<number, string> = {
      [LAYER.topOverlay]: "F.SilkS",
      [LAYER.bottomOverlay]: "B.SilkS",
      [LAYER.topPaste]: "F.Paste",
      [LAYER.bottomPaste]: "B.Paste",
      [LAYER.topSolder]: "F.Mask",
      [LAYER.bottomSolder]: "B.Mask",
      [LAYER.drillGuide]: "Dwgs.User",
      [LAYER.drillDrawing]: "Dwgs.User",
      [LAYER.keepOut]: "Margin",
    }
    if (copperNames.has(id)) return copperNames.get(id)!
    if (fixed[id]) return fixed[id]
    const mechNumber = id >= LAYER.mech1 && id <= LAYER.mech16 ? id - LAYER.mech1 + 1 : id >= 0x01020011 && id <= 0x0102ffff ? id - 0x01020000 : 0
    if (!mechNumber) return null
    const info = pcb.board.layers.get(id)
    const name = (info?.name ?? "").toLowerCase()
    const kind = (info?.mechKind ?? "").toLowerCase()
    const label = `${name} ${kind}`
    // The layer's type says its side in one word (`AssemblyBottom`, `CourtyardTop`); a layer with none says it in its name ("Bottom Assembly").
    const side = /bottom$/.test(kind) ? "bottom" : /top$/.test(kind) ? "top" : null
    const top = side ? side === "top" : !/\bbot/.test(name) || /\btop/.test(name)
    if (/courtyard|court yard|crtyd/.test(label)) return top ? "F.CrtYd" : "B.CrtYd"
    if (/assembly|assy/.test(label)) return top ? "F.Fab" : "B.Fab"
    if (mechNumber > MAX_USER_LAYERS) return null
    const user = `User.${mechNumber}`
    usedUser.add(user)
    return user
  }
  const skippedLayer = (id: number) =>
    notes.add(`layer-${id}`, (n) => ({ object: `${plural(n, "item")} on Altium layer ${pcb.board.layers.get(id)?.name || id}`, why: "The editor has no layer for it, so they were left out." }))

  // ---------- nets ----------
  const netNames: string[] = []
  const taken = new Set<string>()
  pcb.nets.forEach((n, i) => {
    const own = overbar(n.trim())
    let base = rename.get(own.toLowerCase()) ?? (own || `Net${i + 1}`)
    let name = base
    for (let k = 2; taken.has(name); k++) name = `${base}_${k}`
    base = name
    taken.add(name)
    netNames.push(name)
  })
  const netOf = (i: number): Sx[] => (i !== NONE && i < netNames.length ? ["net", i + 1, q(netNames[i])] : ["net", 0, q("")])
  const hasNet = (i: number) => i !== NONE && i < netNames.length

  // ---------- the frame ----------
  const outline = outlinePieces(pcb.board.vertices)
  const cutouts = regionsOf(pcb).filter((r) => r.boardCutout || (r.kind === 0 && r.props.bool("ISBOARDCUTOUT")))
  const boxOf = (points: Vec[]) => points.reduce((b, p) => ({ minX: Math.min(b.minX, p.x), minY: Math.min(b.minY, p.y), maxX: Math.max(b.maxX, p.x), maxY: Math.max(b.maxY, p.y) }), { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity })
  let box = boxOf(flatten(outline, 0.05))
  if (!Number.isFinite(box.minX)) box = boxOf([...pcb.pads.map((p) => ({ x: p.x, y: p.y })), ...pcb.tracks.flatMap((t) => [t.a, t.b]), ...pcb.components.map((c) => ({ x: c.x, y: c.y }))])
  if (!Number.isFinite(box.minX)) box = { minX: 0, minY: 0, maxX: 0, maxY: 0 }
  const w = box.maxX - box.minX
  const h = box.maxY - box.minY
  const paper = PAPERS.find(([, pw, ph]) => w <= pw - 20 && h <= ph - 20) ?? PAPERS[PAPERS.length - 1]
  const dx = Math.round((paper[1] - w) / 2 - box.minX)
  const dy = Math.round((paper[2] - h) / 2 + box.maxY)
  const X = (x: number) => Math.round((x + dx) * 1e5) / 1e5
  const Y = (y: number) => Math.round((dy - y) * 1e5) / 1e5
  const xy = (p: Vec): [number, number] => [X(p.x), Y(p.y)]
  const pts = (ring: Vec[]): Sx[] => ["pts", ...ring.map((p): Sx[] => ["xy", X(p.x), Y(p.y)])]

  // ---------- rules ----------
  const rules = [...pcb.rules].filter((r) => r.enabled).sort((a, b) => a.priority - b.priority)
  const ruleOf = (kind: string, match: (r: AltiumRule) => boolean = (r) => scopeAll(r.scope1) && scopeAll(r.scope2)) => rules.find((r) => r.kind === kind && match(r))
  const defaultRule = (kind: string) => ruleOf(kind) ?? [...rules].reverse().find((r) => r.kind === kind)
  const clearanceRule = defaultRule("Clearance")
  const widthRule = defaultRule("Width")
  const viaRule = defaultRule("RoutingVias")
  const maskRule = defaultRule("SolderMaskExpansion")
  const pasteRule = defaultRule("PasteMaskExpansion")
  const holeToHoleRule = defaultRule("HoleToHoleClearance")
  const outlineRule = defaultRule("BoardOutlineClearance")
  // A pour's rules: the one between pours and everything (`InPolygon` and `All`), which a pour's zone holds to every other net. A rule between pours and
  // some nets only (`InNet('DDR3*')`) or between two pours is not every net's: the first such rule taken for all made a board's pours 0.2 mm from
  // everything where its rule for all was 0.1 mm, and left 17 of their connections open.
  const pourRule = (kind: string) => rules.find((r) => r.kind === kind && ((scopePolygon(r.scope1) && scopeAll(r.scope2)) || (scopePolygon(r.scope2) && scopeAll(r.scope1))))
  const polygonConnect = pourRule("PolygonConnect") ?? rules.find((r) => r.kind === "PolygonConnect" && (scopePolygon(r.scope1) || scopePolygon(r.scope2))) ?? defaultRule("PolygonConnect")
  const polygonClearance = pourRule("Clearance") ?? clearanceRule
  const planeClearance = defaultRule("PlaneClearance")
  const clearance = clearanceRule?.props.mm("GAP", 0.254) ?? 0.2
  const trackWidth = widthRule?.props.mm("PREFEREDWIDTH", widthRule.props.mm("PREFERREDWIDTH", 0.254)) ?? 0.25
  const trackMin = widthRule?.props.mm("MINLIMIT", 0.1524)
  const viaDia = viaRule?.props.mm("WIDTH", 0.508) ?? 0.6
  const viaDrill = viaRule?.props.mm("HOLEWIDTH", 0.254) ?? 0.3
  const maskMargin = maskRule?.props.mm("EXPANSION", 0.1016) ?? 0.1016
  const pasteMargin = pasteRule?.props.mm("EXPANSION", 0) ?? 0

  // The board keeps its mask and paste margins; the rest of the rules and the net classes go to the project file, where KiCad keeps them.
  const setup: Sx[] = ["setup", ["pad_to_mask_clearance", maskMargin], ...(pasteMargin ? [["pad_to_paste_clearance", pasteMargin] as Sx[]] : [])]
  const holeRule = defaultRule("HoleSize")
  const designRules: Record<string, number> = {}
  const classRule = (kind: string, cls: string) => rules.find((r) => r.kind === kind && ((scopeClass(r.scope1) === cls && scopeAll(r.scope2)) || (scopeClass(r.scope2) === cls && scopeAll(r.scope1))))
  // A class's values are its own rules' (InNetClass('...')), else the board's; each net is in the first class that lists it.
  interface ClassJson {
    name: string
    clearance: number
    track_width: number
    via_diameter: number
    via_drill: number
  }
  const classes: ClassJson[] = []
  const assignments: Record<string, string> = {}
  const netIndex = new Map(pcb.nets.map((n, i) => [n, i]))
  let doubleClassed = 0
  for (const c of pcb.classes) {
    if (c.kind !== 0 || /^all nets$/i.test(c.name) || !c.name || /^default$/i.test(c.name) || classes.some((x) => x.name === c.name)) continue
    const members = c.members.filter((m) => netIndex.has(m))
    const own = members.filter((m) => !(netNames[netIndex.get(m)!] in assignments))
    doubleClassed += members.length - own.length
    if (!own.length) continue
    for (const m of own) assignments[netNames[netIndex.get(m)!]] = c.name
    const cr = classRule("Clearance", c.name)
    const wr = classRule("Width", c.name)
    const vr = classRule("RoutingVias", c.name)
    classes.push({
      name: c.name,
      clearance: cr?.props.mm("GAP", clearance) ?? clearance,
      track_width: wr ? wr.props.mm("PREFEREDWIDTH", wr.props.mm("PREFERREDWIDTH", trackWidth)) : trackWidth,
      via_diameter: vr?.props.mm("WIDTH", viaDia) ?? viaDia,
      via_drill: vr?.props.mm("HOLEWIDTH", viaDrill) ?? viaDrill,
    })
  }
  if (doubleClassed) notes.add("net-two-classes", (n) => ({ object: plural(n, "net"), why: "These nets are in more than one Altium net class; each was kept in the first class that lists it." }), doubleClassed)
  // The least clearance any rule allows is the board's smallest, so a class of a closer clearance is not an error.
  designRules.min_clearance = Math.min(clearance, ...classes.map((c) => c.clearance))
  if (trackMin !== undefined && trackMin > 0) designRules.min_track_width = trackMin
  const minDrill = Math.min(holeRule ? holeRule.props.mm("MINLIMIT", 0.0254) : Infinity, viaRule ? viaRule.props.mm("MINHOLEWIDTH", 0.254) : Infinity)
  if (Number.isFinite(minDrill) && minDrill > 0) designRules.min_through_hole_diameter = minDrill
  if (viaRule) designRules.min_via_diameter = viaRule.props.mm("MINWIDTH", 0.508)
  if (holeToHoleRule) designRules.min_hole_to_hole = holeToHoleRule.props.mm("GAP", 0.254)
  if (outlineRule) designRules.min_copper_edge_clearance = outlineRule.props.mm("GAP", 0.254)
  const project = {
    board: { design_settings: { rules: designRules } },
    meta: { filename: `${name}.kicad_pro`, version: 3 },
    net_settings: {
      classes: [{ name: "Default", clearance, track_width: trackWidth, via_diameter: viaDia, via_drill: viaDrill }, ...classes],
      meta: { version: 4 },
      netclass_assignments: assignments,
      netclass_patterns: [],
    },
  }
  const unmapped = new Set(["Clearance", "Width", "RoutingVias", "SolderMaskExpansion", "PasteMaskExpansion", "HoleToHoleClearance", "BoardOutlineClearance", "PolygonConnect", "PlaneClearance", "HoleSize"])
  const unmappedRules = rules.filter((r) => !unmapped.has(r.kind) || (!(scopeAll(r.scope1) && scopeAll(r.scope2)) && !scopeClass(r.scope1) && !scopeClass(r.scope2) && !scopePolygon(r.scope1) && !scopePolygon(r.scope2)))
  if (unmappedRules.length) {
    const kinds = [...new Set(unmappedRules.map((r) => r.kind || "unnamed"))].sort()
    const listed = kinds.length > 8 ? `${kinds.slice(0, 8).join(", ")} and ${kinds.length - 8} more` : kinds.join(", ")
    notes.add("rules", (n) => ({ object: plural(n, "design rule"), why: `These Altium rules have no counterpart in the editor, or apply to objects other than all nets or a net class (${listed}). The clearance, track width, via size, hole, mask and paste rules for all nets and for each net class came across.` }), unmappedRules.length)
  }

  // ---------- footprints ----------
  const inComponent = (c: number) => c !== NONE && c < pcb.components.length
  const references = boardReferences(pcb)

  interface Footprint {
    comp: AltiumComponent
    index: number
    items: Sx[]
    reference: Sx[] | null
    value: Sx[] | null
    pads: number
    th: number
  }
  const footprints: Footprint[] = pcb.components.map((comp, index) => ({ comp, index, items: [], reference: null, value: null, pads: 0, th: 0 }))
  const board: Sx[] = []
  const tracks: Sx[] = []
  const zones: Sx[] = []

  /** The frame a footprint's items are written in: KiCad's, relative to the footprint and turned back by its angle. */
  const local = (fp: Footprint | null) => {
    if (!fp) return xy
    const px = X(fp.comp.x)
    const py = Y(fp.comp.y)
    const r = (fp.comp.rotation * Math.PI) / 180
    const cos = Math.cos(r)
    const sin = Math.sin(r)
    return (p: Vec): [number, number] => {
      const ddx = X(p.x) - px
      const ddy = Y(p.y) - py
      return [round5(ddx * cos - ddy * sin), round5(ddx * sin + ddy * cos)]
    }
  }

  // ---------- drawings (tracks, arcs, fills, regions off copper or of no net) ----------
  const drawLine = (fp: Footprint | null, layer: string, a: Vec, b: Vec, width: number, net?: number) => {
    const L = local(fp)
    const node: Sx[] = [fp ? "fp_line" : "gr_line", ["start", ...L(a)], ["end", ...L(b)], ["stroke", ["width", width], ["type", "solid"]], ["layer", q(layer)]]
    if (net !== undefined && !fp) node.push(netOf(net))
    node.push(["uuid", uuid("line")])
    ;(fp ? fp.items : board).push(node)
  }
  const drawArc = (fp: Footprint | null, layer: string, arc: { center: Vec; radius: number; start: number; end: number }, width: number, net?: number) => {
    const L = local(fp)
    const sweep = sweepOf(arc.start, arc.end)
    const node: Sx[] =
      sweep >= 359.999
        ? [fp ? "fp_circle" : "gr_circle", ["center", ...L(arc.center)], ["end", ...L(onCircle(arc.center, arc.radius, 0))], ["stroke", ["width", width], ["type", "solid"]], ["fill", "no"], ["layer", q(layer)]]
        : (() => {
            const p = arcPiece(arc.center, arc.radius, arc.start, sweep)
            return [fp ? "fp_arc" : "gr_arc", ["start", ...L(p.a)], ["mid", ...L(p.mid)], ["end", ...L(p.b)], ["stroke", ["width", width], ["type", "solid"]], ["layer", q(layer)]] as Sx[]
          })()
    if (net !== undefined && !fp) node.push(netOf(net))
    node.push(["uuid", uuid("arc")])
    ;(fp ? fp.items : board).push(node)
  }
  const drawPoly = (fp: Footprint | null, layer: string, ring: Vec[], net?: number, width = 0) => {
    if (ring.length < 3) return
    const L = local(fp)
    const node: Sx[] = [fp ? "fp_poly" : "gr_poly", ["pts", ...ring.map((p): Sx[] => ["xy", ...L(p)])], ["stroke", ["width", width], ["type", "solid"]], ["fill", "yes"], ["layer", q(layer)]]
    if (net !== undefined && !fp) node.push(netOf(net))
    node.push(["uuid", uuid("poly")])
    ;(fp ? fp.items : board).push(node)
  }

  // ---------- keep-outs ----------
  // Keep-outs of the same layers, restrictions and kind are joined where they touch before they are written: Altium draws a keep-out line as many
  // tracks on the Keep-Out layer, and a void of a plane as many tracks on it, each of which would be a rule area of its own.
  const keepoutGroups = new Map<string, { layers: string[]; restrictions: number; what: string; rings: Vec[][] }>()
  let keepoutPieces = 0
  const keepout = (ring: Vec[], layers: string[], restrictions: number, what: string) => {
    if (ring.length < 3 || !layers.length) return
    const r = restrictions || ALL_KEEPOUTS
    const key = `${layers.join(",")}|${r}|${what}`
    const g = keepoutGroups.get(key) ?? keepoutGroups.set(key, { layers, restrictions: r, what, rings: [] }).get(key)!
    g.rings.push(ring)
    keepoutPieces++
  }
  const writeKeepouts = () => {
    const word = (bit: boolean) => (bit ? "not_allowed" : "allowed")
    let written = 0
    for (const { layers, restrictions: r, what, rings } of keepoutGroups.values()) {
      for (const [outer, ...holes] of unionRegions(rings)) {
        if (outer.length < 3) continue
        written++
        zones.push([
          "zone",
          ["net", 0],
          ["net_name", q("")],
          layers.length === 1 ? ["layer", q(layers[0])] : ["layers", ...layers.map((l) => q(l))],
          ["uuid", uuid("keepout")],
          ["name", q(what)],
          ["hatch", "edge", 0.5],
          ["connect_pads", ["clearance", 0]],
          ["min_thickness", 0.25],
          ["filled_areas_thickness", "no"],
          ["keepout", ["tracks", word((r & KEEPOUT_TRACK) !== 0)], ["vias", word((r & KEEPOUT_VIA) !== 0)], ["pads", word((r & KEEPOUT_SMD) !== 0 && (r & KEEPOUT_TH) !== 0)], ["copperpour", word((r & KEEPOUT_COPPER) !== 0)], ["footprints", "allowed"]],
          ["fill", ["thermal_gap", 0.5], ["thermal_bridge_width", 0.5]],
          ["polygon", pts(outer)],
          ...holes.filter((h) => h.length >= 3).map((h): Sx[] => ["polygon", pts(h)]),
        ])
      }
    }
    if (keepoutPieces > written) notes.add("keepouts-joined", (n) => ({ object: plural(n, "keep-out piece"), why: `Altium draws these as separate tracks, arcs, fills and regions; where they touch they came across joined, as ${plural(written, "keep-out area")}.` }), keepoutPieces)
  }
  /** The copper layers a keep-out on `layer` covers: every one on the Keep-Out layer and Multi-Layer, else its own. */
  const keepoutLayers = (layer: number): string[] => (layer === LAYER.keepOut || layer === LAYER.multi ? kicadCopper : copperNames.has(layer) ? [copperNames.get(layer)!] : [])
  /** What a keep-out keeps out: an inner plane's voids keep out its copper, a keep-out with none set everything. */
  const restrictionsOf = (layer: number, r: number) => (isPlane(layer) ? r | KEEPOUT_COPPER : r || ALL_KEEPOUTS)
  let planeVoids = 0

  // ---------- copper and drawings of every kind ----------
  const owner = (component: number) => (inComponent(component) ? footprints[component] : null)
  const layersOf = (layer: number): string[] => (layer === LAYER.multi ? kicadCopper : [copperNames.get(layer) ?? layerName(layer)].filter((l): l is string => !!l))

  const convertTrack = (t: AltiumTrack) => {
    if (t.polygon !== NONE && t.polygon !== POLYGON_BOARD) return // a pour's hatching: the editor fills the pour itself
    if (t.keepout || t.layer === LAYER.keepOut || isPlane(t.layer)) {
      if (isPlane(t.layer)) planeVoids++
      keepout(stadium(t.a, t.b, Math.max(t.width, 0.001)), keepoutLayers(t.layer), restrictionsOf(t.layer, t.keepoutRestrictions), isPlane(t.layer) ? "plane void" : "keepout")
      return
    }
    const fp = owner(t.component)
    const layers = layersOf(t.layer)
    if (!layers.length) return skippedLayer(t.layer)
    for (const layer of layers) {
      const copper = kicadCopper.includes(layer)
      if (copper && hasNet(t.net)) tracks.push(["segment", ["start", ...xy(t.a)], ["end", ...xy(t.b)], ["width", t.width], ["layer", q(layer)], netOf(t.net), ["uuid", uuid("segment")]])
      else drawLine(fp, layer, t.a, t.b, t.width)
    }
    if (fp && hasNet(t.net) && layers.some((l) => kicadCopper.includes(l))) componentCopper++
  }
  let componentCopper = 0

  const convertArc = (a: AltiumArc) => {
    if (a.polygon !== NONE && a.polygon !== POLYGON_BOARD) return
    const sweep = sweepOf(a.start, a.end)
    if (a.keepout || a.layer === LAYER.keepOut || isPlane(a.layer)) {
      if (isPlane(a.layer)) planeVoids++
      keepout(arcBand(a.center, a.radius, a.start, sweep, Math.max(a.width, 0.001)), keepoutLayers(a.layer), restrictionsOf(a.layer, a.keepoutRestrictions), isPlane(a.layer) ? "plane void" : "keepout")
      return
    }
    const fp = owner(a.component)
    const layers = layersOf(a.layer)
    if (!layers.length) return skippedLayer(a.layer)
    for (const layer of layers) {
      const copper = kicadCopper.includes(layer)
      if (copper && hasNet(a.net)) {
        if (sweep >= 359.999) drawArc(null, layer, a, a.width, a.net)
        else {
          const p = arcPiece(a.center, a.radius, a.start, sweep)
          tracks.push(["arc", ["start", ...xy(p.a)], ["mid", ...xy(p.mid)], ["end", ...xy(p.b)], ["width", a.width], ["layer", q(layer)], netOf(a.net), ["uuid", uuid("arc")]])
        }
      } else drawArc(fp, layer, a, a.width)
    }
    if (fp && hasNet(a.net) && layers.some((l) => kicadCopper.includes(l))) componentCopper++
  }

  const fillRing = (f: AltiumFill): Vec[] => {
    const c = { x: (f.a.x + f.b.x) / 2, y: (f.a.y + f.b.y) / 2 }
    const corners = [
      { x: f.a.x, y: f.a.y },
      { x: f.b.x, y: f.a.y },
      { x: f.b.x, y: f.b.y },
      { x: f.a.x, y: f.b.y },
    ]
    return corners.map((p) => rotateAbout(p, c, f.rotation))
  }
  const convertFill = (f: AltiumFill) => {
    const ring = fillRing(f)
    if (f.keepout || f.layer === LAYER.keepOut || isPlane(f.layer)) {
      if (isPlane(f.layer)) planeVoids++
      keepout(ring, keepoutLayers(f.layer), restrictionsOf(f.layer, f.keepoutRestrictions), isPlane(f.layer) ? "plane void" : "keepout")
      return
    }
    const fp = owner(f.component)
    const layers = layersOf(f.layer)
    if (!layers.length) return skippedLayer(f.layer)
    for (const layer of layers) {
      const copper = kicadCopper.includes(layer)
      if (copper && hasNet(f.net)) drawPoly(null, layer, ring, f.net)
      else drawPoly(fp, layer, ring)
    }
    if (fp && hasNet(f.net) && layers.some((l) => kicadCopper.includes(l))) componentCopper++
  }

  const regionRing = (r: AltiumRegion): Vec[] => {
    const ring = flatten(outlinePieces(r.outline))
    if (!r.holes.length) return ring
    return fractureRings(ring, r.holes)
  }
  let cavities = 0
  let teardrops = 0
  const convertRegion = (r: AltiumRegion) => {
    if (r.boardCutout) return // on Edge.Cuts, below
    if (r.polygon !== NONE && r.polygon !== POLYGON_BOARD && r.kind === 0) return // a pour's copper: the editor fills the pour itself
    if (r.kind === 4) {
      cavities++
      return
    }
    if (r.keepout || r.kind === 1 || isPlane(r.layer)) {
      if (isPlane(r.layer) && !r.keepout && r.kind !== 1) planeVoids++
      const restrictions = r.kind === 1 && !r.keepout ? KEEPOUT_COPPER : restrictionsOf(r.layer, r.keepoutRestrictions)
      keepout(regionRing(r), keepoutLayers(r.layer), restrictions, r.kind === 1 ? "polygon cutout" : isPlane(r.layer) ? "plane void" : "keepout")
      return
    }
    const fp = owner(r.component)
    const layers = layersOf(r.layer)
    if (!layers.length) return skippedLayer(r.layer)
    const ring = regionRing(r)
    if (r.kind === 2) {
      // A dashed outline: its edge, drawn.
      for (const layer of layers) {
        if (kicadCopper.includes(layer)) continue
        for (let i = 0; i < ring.length; i++) drawLine(fp, layer, ring[i], ring[(i + 1) % ring.length], 0.1)
      }
      return
    }
    if (r.props.bool("ISTEARDROP") || (r.props.has("TEARDROP") && r.props.bool("TEARDROP"))) teardrops++
    for (const layer of layers) {
      const copper = kicadCopper.includes(layer)
      if (copper && hasNet(r.net)) drawPoly(null, layer, ring, r.net)
      else drawPoly(fp, layer, ring)
    }
    if (fp && hasNet(r.net) && layers.some((l) => kicadCopper.includes(l))) componentCopper++
  }

  pcb.tracks.forEach(convertTrack)
  pcb.arcs.forEach(convertArc)
  pcb.fills.forEach(convertFill)
  for (const r of regionsOf(pcb)) convertRegion(r)
  if (componentCopper)
    notes.add("component-copper", (n) => ({ object: plural(n, "copper item"), why: "These tracks, arcs and regions belong to a part's footprint in Altium and carry a net; they came across as copper of the board on that net, so they no longer move with the part." }), componentCopper)
  if (planeVoids)
    notes.add("plane-voids", (n) => ({ object: plural(n, "void", "voids"), why: "Altium draws these on an inner plane to cut its copper away; they came across as keep-outs of copper on that layer, which the plane's zone is filled around." }), planeVoids)
  if (cavities) notes.add("cavities", (n) => ({ object: plural(n, "cavity definition"), why: "Board cavities have no counterpart in the editor and were left out." }), cavities)
  if (teardrops) notes.add("teardrops", (n) => ({ object: plural(n, "teardrop"), why: "Teardrops came across as copper regions on their nets." }), teardrops)

  // ---------- pads ----------
  let squareHoles = 0
  let turnedSlots = 0
  let nonCopperPads = 0
  /** KiCad's shape for an Altium pad shape: an octagon is a rectangle with its corners chamfered, a round pad with a corner radius a rounded rectangle. */
  const padShape = (s: PadShape): string => {
    if (s.shape === 2) return "rect"
    if (s.shape === 3 || (s.round !== undefined && s.round < 100)) return "roundrect"
    return Math.abs(s.w - s.h) < 1e-6 ? "circle" : "oval"
  }
  const shapeExtras = (s: PadShape): Sx[] => {
    if (s.shape === 3) return [["roundrect_rratio", 0], ["chamfer_ratio", 0.25], ["chamfer", "top_left", "top_right", "bottom_left", "bottom_right"]]
    if (s.shape !== 2 && s.round !== undefined && s.round < 100) return [["roundrect_rratio", Math.max(0, Math.min(0.5, s.round / 200))]]
    return []
  }
  const sameShape = (a: PadShape, b: PadShape) => a.shape === b.shape && Math.abs(a.w - b.w) < 1e-6 && Math.abs(a.h - b.h) < 1e-6 && a.round === b.round && Math.abs(a.offset.x - b.offset.x) < 1e-6 && Math.abs(a.offset.y - b.offset.y) < 1e-6

  const convertPad = (p: AltiumPad, padIndex: number) => {
    const copperPad = isCopper(p.layer) || isPlane(p.layer) || p.layer === LAYER.multi
    let fp = owner(p.component)
    if (!copperPad) {
      // A pad on a layer that is not copper (a paste or mask opening, a mark on a mechanical layer): its shape, drawn there.
      nonCopperPads++
      const layer = layerName(p.layer)
      if (!layer) return skippedLayer(p.layer)
      const ring = padOutline(p.top, p.x, p.y, p.rotation)
      drawPoly(fp, layer, ring)
      return
    }
    if (!fp) {
      // A pad of no component: a footprint of its own, as KiCad's importer wraps one.
      fp = { comp: { layer: LAYER.top, x: p.x, y: p.y, rotation: 0, locked: false, nameOn: false, commentOn: false, designator: "", pattern: "Pad", footprintLibrary: "", libReference: "", description: "", uniqueId: "", hierarchicalPath: "", height: 0, props: p as never }, index: -1 - padIndex, items: [], reference: null, value: null, pads: 0, th: 0 }
      freePads.push(fp)
    }
    const L = local(fp)
    const smd = p.hole <= 0
    const type = smd ? "smd" : p.plated ? "thru_hole" : "np_thru_hole"
    // A hole that is not plated has no copper and no number (KiCad drops its number): its pad is as big as its hole, which Altium often sizes
    // smaller or not at all.
    const npth = type === "np_thru_hole"
    const size = (s: PadShape): [number, number] => [Math.max(s.w, npth ? p.hole : 0, 0.0001), Math.max(s.h, npth ? p.hole : 0, 0.0001)]
    const node: Sx[] = ["pad", q(npth ? "" : p.name), type, padShape(p.top), ["at", ...L(p), round6(p.rotation)], ["size", ...size(p.top)]]
    if (!smd) {
      const offset: Sx[] = Math.abs(p.top.offset.x) > 1e-7 || Math.abs(p.top.offset.y) > 1e-7 ? [["offset", round5(p.top.offset.x), round5(-p.top.offset.y)]] : []
      if (p.holeShape === 2 && p.slotLength > p.hole) {
        const rot = (((p.slotRotation % 360) + 360) % 360 + 360) % 360
        const across = Math.abs(rot - 90) < 1e-6 || Math.abs(rot - 270) < 1e-6
        if (!across && !(Math.abs(rot) < 1e-6 || Math.abs(rot - 180) < 1e-6 || Math.abs(rot - 360) < 1e-6)) turnedSlots++
        node.push(["drill", "oval", across ? p.hole : p.slotLength, across ? p.slotLength : p.hole, ...offset])
      } else {
        if (p.holeShape === 1) squareHoles++
        node.push(["drill", p.hole, ...offset])
      }
    }
    // The layers: an SMD pad's side with its paste and mask, a hole's every copper layer and both masks; a tented side has no mask opening.
    let layers: string[]
    if (p.layer === LAYER.multi || !smd) layers = ["*.Cu", "*.Mask"]
    else if (p.layer === LAYER.top) layers = ["F.Cu", "F.Paste", "F.Mask"]
    else if (p.layer === LAYER.bottom) layers = ["B.Cu", "B.Paste", "B.Mask"]
    else layers = [copperNames.get(p.layer) ?? "F.Cu"]
    if (p.tentTop || p.tentBottom) {
      layers = layers.flatMap((l) => (l === "*.Mask" ? [p.tentTop ? null : "F.Mask", p.tentBottom ? null : "B.Mask"].filter((x): x is string => !!x) : [l])).filter((l) => !(l === "F.Mask" && p.tentTop) && !(l === "B.Mask" && p.tentBottom))
    }
    node.push(["layers", ...layers.map((l) => q(l))])
    node.push(...shapeExtras(p.top))
    if (!smd && p.layer === LAYER.multi && (p.mode !== 0 || p.inner) && !(sameShape(p.top, p.mid) && sameShape(p.top, p.bottom) && (!p.inner || p.inner.every((s) => sameShape(s, p.top))))) {
      // A pad stack: the top's shape is the pad's own; the inner layers and the bottom have theirs.
      const layerNode = (name: string, s: PadShape): Sx[] => {
        const n: Sx[] = ["layer", q(name), ["shape", padShape(s)], ["size", ...size(s)]]
        if (Math.abs(s.offset.x) > 1e-7 || Math.abs(s.offset.y) > 1e-7) n.push(["offset", round5(s.offset.x), round5(-s.offset.y)])
        n.push(...shapeExtras(s))
        return n
      }
      const inner = p.inner
      if (p.mode === 2 && inner) {
        const stackNodes: Sx[] = ["padstack", ["mode", "custom"]]
        stack.forEach((id, i) => {
          if (i === 0) return
          const kname = copperNames.get(id)!
          const s = id === LAYER.bottom ? p.bottom : id === 2 ? p.mid : id >= 3 && id <= 31 ? (inner[id - 3] ?? p.mid) : p.mid
          stackNodes.push(layerNode(kname, s))
        })
        node.push(stackNodes)
      } else node.push(["padstack", ["mode", "front_inner_back"], layerNode("Inner", p.mid), layerNode("B.Cu", p.bottom)])
    }
    if (hasNet(p.net)) node.push(netOf(p.net))
    if (p.maskMode === 2) node.push(["solder_mask_margin", p.maskManual])
    if (p.pasteMode === 2 && smd) node.push(["solder_paste_margin", p.pasteManual])
    if (p.dieLength > 0) node.push(["die_length", p.dieLength])
    node.push(["uuid", uuid("pad")])
    fp.items.push(node)
    fp.pads++
    if (!smd) fp.th++
  }
  const freePads: Footprint[] = []
  pcb.pads.forEach(convertPad)
  if (squareHoles) notes.add("square-holes", (n) => ({ object: plural(n, "square hole"), why: "The editor drills round holes; each came across as a round hole of the same size." }), squareHoles)
  if (turnedSlots) notes.add("turned-slots", (n) => ({ object: plural(n, "slot"), why: "These slots are turned by other than a quarter turn within their pads, which the editor's pads cannot hold; each was laid along its pad." }), turnedSlots)
  if (nonCopperPads) notes.add("noncopper-pads", (n) => ({ object: plural(n, "pad"), why: "These pads are on layers that are not copper (paste, mask or mechanical); each came across as a filled shape on its layer." }), nonCopperPads)

  // ---------- vias ----------
  const fromTo = (id: number) => copperNames.get(id)
  for (const v of pcb.vias) {
    const a = fromTo(v.from) ?? "F.Cu"
    const b = fromTo(v.to) ?? "B.Cu"
    const outerA = a === "F.Cu" || a === "B.Cu"
    const outerB = b === "F.Cu" || b === "B.Cu"
    const kind = outerA && outerB ? [] : !outerA && !outerB ? ["buried"] : ["blind"]
    const tentedSide = (flag: boolean, margin: number, size: number) => flag || (v.maskManual && v.maskFromHole && v.hole + 2 * margin <= size)
    const front = tentedSide(v.tentTop, v.maskFront, v.diameter)
    const back = tentedSide(v.tentBottom, v.maskBack, v.diameter)
    const node: Sx[] = ["via", ...kind, ["at", ...xy(v)], ["size", v.diameter], ["drill", v.hole], ["layers", q(a), q(b)]]
    if (v.mode === 1 && v.diameters) {
      const top = v.diameters[0]
      const mid = v.diameters[1]
      const bot = v.diameters[31]
      if (Math.abs(top - mid) > 1e-6 || Math.abs(top - bot) > 1e-6)
        node.push(["padstack", ["mode", "front_inner_back"], ["layer", q("Inner"), ["size", mid, mid]], ["layer", q("B.Cu"), ["size", bot, bot]]])
      node[node.findIndex((x) => Array.isArray(x) && x[0] === "size")] = ["size", top]
    }
    node.push(["tenting", ["front", front ? "yes" : "no"], ["back", back ? "yes" : "no"]])
    node.push(netOf(v.net), ["uuid", uuid("via")])
    tracks.push(node)
  }

  // ---------- texts ----------
  let trueType = 0
  let barcodes = 0
  let knockouts = 0
  let unresolved = 0
  const specialStrings: Record<string, string> = {
    DESIGNATOR: "${REFERENCE}",
    COMMENT: "${VALUE}",
    LAYER_NAME: "${LAYER}",
    PCB_FILE_NAME_NO_PATH: "${FILENAME}",
  }
  const textValue = (raw: string, inFootprint: boolean): string => {
    const one = (special: string): string | null => {
      const key = special.toUpperCase()
      if (!inFootprint && (key === "DESIGNATOR" || key === "COMMENT")) return null
      return specialStrings[key] ?? null
    }
    if (raw.startsWith(".") && !raw.includes("=")) {
      const v = one(raw.slice(1))
      if (v) return v
      unresolved++
      return raw.slice(1)
    }
    if (!raw.includes("'.")) return overbar(raw)
    return overbar(
      raw.replace(/'\.([^']*)'/g, (_m, s: string) => {
        const v = one(s)
        if (v) return v
        unresolved++
        return s
      }),
    )
  }
  const textNode = (t: AltiumText, layer: string, fp: Footprint | null, kind: "text" | "reference" | "value"): Sx[] => {
    const tt = t.fontType === 1
    if (tt) trueType++
    if (t.inverted) knockouts++
    const size = Math.max(0.1, tt ? t.height * 0.63 : t.height)
    const thickness = tt ? Math.max(0.05, size * (t.bold ? 0.2 : 0.15)) : Math.max(0.01, t.strokeWidth)
    // Where KiCad anchors the text: Altium's own corner, the bottom-left of the text, or inside a frame by its justification, then KiCad's
    // baseline correction for the stroke font (12% of a height down), turned with the text about Altium's corner.
    let h = "left"
    let v = "bottom"
    let ox = 0
    let oy = 0
    if (t.frame && t.justification !== null) {
      const m = t.margin
      const rw = t.frameWidth - 2 * m
      const rh = t.frameHeight - 2 * m
      const j = t.justification
      const col = j <= 3 ? 0 : j <= 6 ? 1 : 2
      const row = (j - 1) % 3
      h = ["left", "center", "right"][col]
      v = ["top", "center", "bottom"][row]
      ox = (t.mirrored ? -1 : 1) * (m + (rw * col) / 2)
      oy = m + (row === 0 ? rh : row === 1 ? rh / 2 : 0)
    }
    const baseline = v === "top" ? -0.0407 : v === "center" ? 0.0355 : 0.1225
    // In Altium's frame (y up): along the text by ox, up by oy, down by the baseline correction.
    const anchor = rotateAbout({ x: t.x + ox, y: t.y + oy - baseline * size }, { x: t.x, y: t.y }, t.rotation)
    const L = local(fp)
    const justify: Sx[] = ["justify", ...(h === "center" ? [] : [h]), ...(v === "center" ? [] : [v]), ...(t.mirrored ? ["mirror"] : [])]
    const font: Sx[] = ["font", ["size", round5(size), round5(size)], ["thickness", round5(thickness)], ...(t.bold ? [["bold", "yes"] as Sx[]] : []), ...(t.italic ? [["italic", "yes"] as Sx[]] : [])]
    const effects: Sx[] = ["effects", font, ...(justify.length > 1 ? [justify] : [])]
    const at: Sx[] = ["at", ...L(anchor), round6(t.rotation)]
    if (kind === "reference" || kind === "value") return [at, ["layer", q(layer)], ["uuid", uuid("field")], effects]
    const text = textValue(t.text, !!fp)
    return [fp ? "fp_text" : "gr_text", ...(fp ? ["user"] : []), q(text), at, ["layer", q(layer)], ["uuid", uuid("text")], effects]
  }
  for (const t of pcb.texts) {
    if (t.fontType === 2) {
      barcodes++
      continue
    }
    const fp = owner(t.component)
    const layers = layersOf(t.layer).filter((l) => l !== "Margin")
    if (!layers.length) {
      skippedLayer(t.layer)
      continue
    }
    for (const layer of layers) {
      if (fp && t.designator && !fp.reference) fp.reference = ["property", q("Reference"), q(references[fp.index]), ...textNode(t, layer, fp, "reference"), ...(fp.comp.nameOn ? [] : [["hide", "yes"] as Sx[]])]
      else if (fp && t.comment && !fp.value) fp.value = ["property", q("Value"), q(overbar(t.text)), ...textNode(t, layer, fp, "value"), ...(fp.comp.commentOn ? [] : [["hide", "yes"] as Sx[]])]
      else if (fp && (t.designator || t.comment)) {
        const n = textNode({ ...t, text: t.designator ? ".Designator" : ".Comment" }, layer, fp, "text")
        fp.items.push(n)
      } else (fp ? fp.items : board).push(textNode(t, layer, fp, "text"))
    }
  }
  if (trueType) notes.add("truetype", (n) => ({ object: plural(n, "TrueType text"), why: "These texts are in a TrueType font in Altium; they came across in the stroke font, sized to the same capital height." }), trueType)
  if (barcodes) notes.add("barcodes", (n) => ({ object: plural(n, "barcode"), why: "Barcode texts have no counterpart in the board the editor reads, and were left out." }), barcodes)
  if (knockouts) notes.add("knockouts", (n) => ({ object: plural(n, "inverted text"), why: "These texts are inverted (knocked out of a filled box) in Altium; they came across as plain text." }), knockouts)
  if (unresolved) notes.add("special-strings", (n) => ({ object: plural(n, "special string"), why: "These Altium special strings (such as .Print_Date) have no counterpart; each came across as its name." }), unresolved)

  writeKeepouts()

  // ---------- polygons: pours as zones ----------
  const maxPour = Math.max(0, ...pcb.polygons.map((p) => p.pourIndex))
  let hatched = 0
  let outlineOnly = 0
  const poured = new Set<number>()
  pcb.polygons.forEach((p) => {
    const layers = p.layer === LAYER.multi ? kicadCopper : [copperNames.get(p.layer)].filter((l): l is string => !!l)
    if (!layers.length || p.vertices.length < 3) return
    const ring = flatten(outlinePieces(p.vertices))
    if (ring.length < 3) return
    poured.add(p.layer)
    const plane = isPlane(p.layer)
    const cl = Math.max(plane ? (planeClearance?.props.mm("CLEARANCE", 0.254) ?? 0) : 0, polygonClearance?.props.mm("GAP", clearance) ?? clearance)
    const style = polygonConnect?.props.str("CONNECTSTYLE") ?? "Relief"
    const connect: Sx[] = style === "Direct" ? ["connect_pads", "yes", ["clearance", cl]] : style === "NoConnect" ? ["connect_pads", "no", ["clearance", cl]] : ["connect_pads", ["clearance", cl]]
    const fill: Sx[] = ["fill"]
    const hatch = p.hatchStyle
    if (hatch && hatch !== "Solid" && hatch !== "Unknown" && hatch !== "") {
      if (hatch === "None") outlineOnly++
      else hatched++
      const gap = hatch === "None" ? Math.max(box.maxX - box.minX, box.maxY - box.minY) : Math.max(0.01, p.gridSize - p.trackWidth)
      fill.push(["mode", "hatch"], ["hatch_thickness", Math.max(0.01, p.trackWidth)], ["hatch_gap", gap], ["hatch_orientation", hatch === "45Degree" ? 45 : 0])
    }
    fill.push(["thermal_gap", polygonConnect?.props.mm("AIRGAPWIDTH", 0.254) ?? 0.5], ["thermal_bridge_width", polygonConnect?.props.mm("RELIEFCONDUCTORWIDTH", 0.254) ?? 0.5])
    // Altium's pour order runs the other way from KiCad's priority; an inner plane's split is above the plane's own net.
    const priority = plane ? 1 : Math.max(0, maxPour - p.pourIndex)
    const node: Sx[] = [
      "zone",
      ["net", hasNet(p.net) ? p.net + 1 : 0],
      ["net_name", q(hasNet(p.net) ? netNames[p.net] : "")],
      layers.length === 1 ? ["layer", q(layers[0])] : ["layers", ...layers.map((l) => q(l))],
      ["uuid", uuid("zone")],
      ...(p.props.str("NAME") ? [["name", q(charCodeText(p.props.str("NAME")))] as Sx[]] : []),
      ["hatch", "edge", 0.5],
      ...(priority > 0 ? [["priority", priority] as Sx[]] : []),
      connect,
      ["min_thickness", Math.max(0.0254, Math.min(0.25, p.props.mm("MINPRIMLENGTH", 0.0762) || 0.25))],
      ["filled_areas_thickness", "no"],
      fill,
      ["polygon", pts(ring)],
    ]
    zones.push(node)
  })
  if (hatched) notes.add("hatched", (n) => ({ object: plural(n, "hatched pour"), why: "These pours are hatched in Altium; they came across as hatched pours, which the editor fills with its own hatching." }), hatched)
  if (outlineOnly) notes.add("outline-pours", (n) => ({ object: plural(n, "pour", "pours"), why: "These pours have no hatching in Altium (an outline only); they came across as hatched pours whose hatching is as wide apart as the board, which leaves their outline." }), outlineOnly)
  if (pcb.polygons.length) notes.once("pour-fill", "the pours' copper", "Altium's poured copper is not kept: the editor fills each pour again from its outline, net and clearance, so the copper can differ from Altium's at thermal reliefs and corners.")

  // Inner planes: a plane of one net is a zone over the whole board on its layer; voids drawn on it keep its copper out.
  for (const id of planeLayers) {
    if (poured.has(id)) continue
    const net = pcb.board.planeNets.get(id)
    const index = net === undefined ? -1 : pcb.nets.indexOf(net)
    const layer = copperNames.get(id)!
    if (index < 0) {
      notes.once(`plane-${id}`, `the inner plane ${pcb.board.layers.get(id)?.name ?? layer}`, "It has no net of its own, so it came across as an empty copper layer.")
      continue
    }
    const ring = flatten(outline)
    if (ring.length < 3) continue
    zones.push([
      "zone",
      ["net", index + 1],
      ["net_name", q(netNames[index])],
      ["layer", q(layer)],
      ["uuid", uuid("plane")],
      ["name", q(pcb.board.layers.get(id)?.name ?? layer)],
      ["hatch", "edge", 0.5],
      ["connect_pads", ["clearance", Math.max(planeClearance?.props.mm("CLEARANCE", 0.254) ?? 0.254, 0)]],
      ["min_thickness", 0.25],
      ["filled_areas_thickness", "no"],
      ["fill", ["thermal_gap", polygonConnect?.props.mm("AIRGAPWIDTH", 0.254) ?? 0.5], ["thermal_bridge_width", polygonConnect?.props.mm("RELIEFCONDUCTORWIDTH", 0.254) ?? 0.5]],
      ["polygon", pts(ring)],
    ])
    notes.once(`plane-zone-${id}`, `the inner plane ${pcb.board.layers.get(id)?.name ?? layer}`, `Altium's inner planes are negative layers; this one came across as a copper zone of ${net} over the whole board on ${layer}, which the editor fills.`)
  }

  // ---------- the board's shape ----------
  const edge = (pieces: Piece[]) => {
    for (const p of pieces) {
      if (p.kind === "line") board.push(["gr_line", ["start", ...xy(p.a)], ["end", ...xy(p.b)], ["stroke", ["width", 0.05], ["type", "solid"]], ["layer", q("Edge.Cuts")], ["uuid", uuid("edge")]])
      else board.push(["gr_arc", ["start", ...xy(p.a)], ["mid", ...xy(p.mid)], ["end", ...xy(p.b)], ["stroke", ["width", 0.05], ["type", "solid"]], ["layer", q("Edge.Cuts")], ["uuid", uuid("edge")]])
    }
  }
  if (outline.length) edge(outline)
  else notes.once("no-outline", "the board's shape", "The Altium board has no shape (Board6 lists no outline), so the board came across without one.")
  for (const c of cutouts) edge(outlinePieces(c.outline))

  // ---------- 3D bodies and other storages ----------
  const bodies = pcb.bodies.filter((b) => b.modelId || b.modelName)
  if (bodies.length) notes.add("bodies", (n) => ({ object: plural(n, "3D body", "3D bodies"), why: "Altium's 3D models of the parts (embedded STEP files) are not brought in yet; parts come in without models." }), bodies.length)
  if (pcb.dimensions.length) notes.add("dimensions", (n) => ({ object: plural(n, "dimension"), why: "Altium's dimensions are not brought in yet." }), pcb.dimensions.length)
  const unreadNames: Record<string, string> = { DifferentialPairs6: "differential pair", EmbeddedBoards6: "embedded board", Rooms6: "room" }
  for (const u of pcb.unread) {
    const what = unreadNames[u.name]
    if (what) notes.add(`unread-${u.name}`, (n) => ({ object: plural(n, what), why: `Altium's ${what}s have no counterpart in the board the editor reads, and were left out.` }), u.count)
  }

  // ---------- footprints, written ----------
  // A pad of no component is a footprint of its own with a reference no part has (`PAD1`), so it never links to a symbol by name.
  const takenRefs = new Set([...references, ...schematicRefs])
  const freeRefs = new Map<Footprint, string>()
  let padNumber = 0
  for (const fp of freePads) {
    let ref = ""
    do ref = `PAD${++padNumber}`
    while (takenRefs.has(ref))
    freeRefs.set(fp, ref)
  }
  const footprintNodes: Sx[] = []
  for (const fp of [...footprints, ...freePads]) {
    const c = fp.comp
    const free = fp.index < 0
    const bottom = c.layer === LAYER.bottom
    const side = bottom ? "B" : "F"
    const ref = free ? freeRefs.get(fp)! : references[fp.index]
    const pattern = (c.pattern.split(/[\\/]/).pop() ?? c.pattern).replace(/[:"]/g, "_") || "Footprint"
    const lib = free ? "Altium:Pad" : `Altium:${pattern}`
    const reference: Sx[] = fp.reference ?? ["property", q("Reference"), q(ref), ["at", 0, 0, round6(c.rotation)], ["layer", q(`${side}.SilkS`)], ["hide", "yes"], ["uuid", uuid("field")], ["effects", ["font", ["size", 1, 1], ["thickness", 0.15]], ...(bottom ? [["justify", "mirror"] as Sx[]] : [])]]
    const valueText = free ? "" : c.libReference || pattern
    const value: Sx[] = fp.value ?? ["property", q("Value"), q(valueText), ["at", 0, 0, round6(c.rotation)], ["layer", q(`${side}.Fab`)], ["hide", "yes"], ["uuid", uuid("field")], ["effects", ["font", ["size", 1, 1], ["thickness", 0.15]], ...(bottom ? [["justify", "mirror"] as Sx[]] : [])]]
    // A part with no pads (a logo, a drawing) is left out of the position file and the bill of materials, and so is one whose kind keeps it out of
    // the bill (a graphical part, a net tie); its symbol says the same (`writeSchematics`).
    const attr: Sx[] = free
      ? ["attr", "board_only", "exclude_from_pos_files", "exclude_from_bom"]
      : fp.th || fp.pads
        ? ["attr", fp.th ? "through_hole" : "smd", ...(outOfBom(c.props) ? ["exclude_from_bom"] : [])]
        : ["attr", "exclude_from_pos_files", "exclude_from_bom"]
    const node: Sx[] = [
      "footprint",
      q(lib),
      ["layer", q(`${side}.Cu`)],
      ["uuid", uuid("footprint")],
      ["at", X(c.x), Y(c.y), round6(c.rotation)],
      ...(c.description && !free ? [["descr", q(c.description)] as Sx[]] : []),
      reference,
      value,
      attr,
      ...fp.items,
    ]
    footprintNodes.push(node)
  }

  // ---------- the file ----------
  const layerRows: Sx[] = []
  kicadCopper.forEach((name, i) => {
    const n = i === 0 ? 0 : i === kicadCopper.length - 1 ? 2 : 2 + 2 * i
    const id = stack[i === kicadCopper.length - 1 ? stack.length - 1 : i]
    const unused = odd && i === kicadCopper.length - 2
    const label = unused ? "[unused]" : pcb.board.layers.get(id)?.name
    layerRows.push([n, q(name), isPlane(id) && !unused ? "power" : "signal", ...(label ? [q(label)] : [])])
  })
  for (const [n, name, type] of FIXED_LAYERS) layerRows.push([n, q(name), type])
  for (const user of [...usedUser].sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))) layerRows.push([37 + 2 * Number(user.slice(5)), q(user), "user"])

  out.push(
    "kicad_pcb",
    ["version", 20241229],
    ["generator", q("cherryblossom")],
    ["generator_version", q("9.0")],
    ["general", ["thickness", boardThickness(pcb)], ["legacy_teardrops", "no"]],
    ["paper", q(paper[0])],
    ["layers", ...layerRows],
    setup,
    ["net", 0, q("")],
    ...netNames.map((n, i): Sx[] => ["net", i + 1, q(n)]),
    ...footprintNodes,
    ...board,
    ...tracks,
    ...zones,
  )
  return { text: render(out), project: `${JSON.stringify(project, null, 2)}\n`, references }
}

const round5 = (n: number) => Math.round(n * 1e5) / 1e5
const round6 = (n: number) => {
  const a = ((n % 360) + 360) % 360
  const r = Math.round(a * 1e6) / 1e6
  return r >= 360 ? 0 : r
}

/** The regions of the board: `ShapeBasedRegions6` when the file has them (it repeats every region there, with arcs), else `Regions6`. */
function regionsOf(pcb: AltiumPcb): AltiumRegion[] {
  if (pcb.shapeRegions.length) return pcb.shapeRegions
  return pcb.regions
}

/** The board's thickness: its copper and dielectrics added up, as KiCad's importer builds the stackup. */
function boardThickness(pcb: AltiumPcb): number {
  let t = 0
  pcb.board.copper.forEach((id, i) => {
    const l = pcb.board.layers.get(id)
    t += l?.copperThickness ?? 0.035
    if (i < pcb.board.copper.length - 1) t += l?.dielectricThickness ?? 0
  })
  return t > 0.2 && t < 10 ? Math.round(t * 1e4) / 1e4 : 1.6
}

/** A pad's copper on one layer as a ring, in Altium's frame. */
function padOutline(s: PadShape, x: number, y: number, rotation: number): Vec[] {
  const hw = s.w / 2
  const hh = s.h / 2
  const c = { x: x + s.offset.x, y: y + s.offset.y }
  let ring: Vec[]
  if (s.shape === 2 || s.shape === 3) {
    const ch = s.shape === 3 ? Math.min(hw, hh) * 0.5 : 0
    ring = ch
      ? [
          { x: -hw + ch, y: -hh },
          { x: hw - ch, y: -hh },
          { x: hw, y: -hh + ch },
          { x: hw, y: hh - ch },
          { x: hw - ch, y: hh },
          { x: -hw + ch, y: hh },
          { x: -hw, y: hh - ch },
          { x: -hw, y: -hh + ch },
        ]
      : [
          { x: -hw, y: -hh },
          { x: hw, y: -hh },
          { x: hw, y: hh },
          { x: -hw, y: hh },
        ]
  } else {
    const r = Math.min(hw, hh) * (s.round !== undefined && s.round < 100 ? s.round / 100 : 1)
    ring = []
    const corners = [
      { x: hw - r, y: hh - r, a: 0 },
      { x: -hw + r, y: hh - r, a: 90 },
      { x: -hw + r, y: -hh + r, a: 180 },
      { x: hw - r, y: -hh + r, a: 270 },
    ]
    for (const k of corners) for (let i = 0; i <= 8; i++) ring.push(onCircle({ x: k.x, y: k.y }, r, k.a + (90 * i) / 8))
  }
  return ring.map((p) => rotateAbout({ x: c.x + p.x, y: c.y + p.y }, { x, y }, rotation))
}

/** An outline and its holes as one ring, each hole joined to the outline by a bridge of no width (a filled drawing in KiCad has one outline). */
function fractureRings(outer: Vec[], holes: Vec[][]): Vec[] {
  let ring = signedArea2(outer) >= 0 ? [...outer] : [...outer].reverse()
  const sorted = holes.filter((hh) => hh.length >= 3).map((hh) => (signedArea2(hh) >= 0 ? [...hh].reverse() : [...hh]))
  // Holes from the rightmost first, each joined from its rightmost point to the nearest point of the ring so far.
  sorted.sort((a, b) => Math.max(...b.map((p) => p.x)) - Math.max(...a.map((p) => p.x)))
  for (const hole of sorted) {
    let hi = 0
    hole.forEach((p, i) => {
      if (p.x > hole[hi].x) hi = i
    })
    const hp = hole[hi]
    let ri = 0
    let best = Infinity
    ring.forEach((p, i) => {
      const d = Math.hypot(p.x - hp.x, p.y - hp.y)
      if (d < best) {
        best = d
        ri = i
      }
    })
    const holeFrom = [...hole.slice(hi), ...hole.slice(0, hi), hole[hi]]
    ring = [...ring.slice(0, ri + 1), ...holeFrom, ...ring.slice(ri)]
  }
  return ring
}
