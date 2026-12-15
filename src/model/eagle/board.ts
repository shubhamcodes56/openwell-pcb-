import { uuidFrom } from "../../export/kicadUuid"
import { arcMid, circlePoints, flattenRing, inflateRing, normDeg, place, rotatePt, samePt, strokeOutline, type Pt } from "./geometry"
import { counted, type Notes } from "./notes"
import { findLibrary, getNoCase, parseLength, type EAttr, type EBoard, type ECircle, type EElement, type EPackage, type EPolygon, type ERect, type EText, type EWire, type EagleDoc, type Rot } from "./read"
import { q, write, type Item, type Node } from "./sexpr"
import { eagleText, netName, textPose } from "./text"

// An EAGLE board as a KiCad 9 board (`.kicad_pcb`, stamp 20241229), the board as KiCad's own EAGLE importer
// would give it, in the words the KiCad importer reads exactly: each element a footprint with its package's
// pads and drawings, placed and mirrored as EAGLE places it, each signal a net with its tracks, arcs, vias and
// polygons (as zones the editor fills itself), the outline from the Dimension and Milling layers, and the
// restrict layers as keepouts. EAGLE's y points up and KiCad's down, so every y is negated.

/** The KiCad 9 board stamp. */
export const BOARD_VERSION = 20241229

export interface BoardOptions {
  /** The schematic path of each element's symbol (`/<sheet uuid>/<symbol uuid>`), by element name in upper case (EAGLE compares names without case), so footprints link to symbols by path. */
  paths?: ReadonlyMap<string, string>
  /** The drawing's name, which EAGLE's `>DRAWING_NAME` shows: the board file's, without its extension. */
  drawingName?: string
}

/**
 * What EAGLE shows for one of its own placeholders, which it fills itself rather than from an attribute: the drawing's name, or null for the
 * dates it was saved and plotted, which the file does not hold. Undefined for any other name.
 */
const builtInText = (key: string, drawingName: string): string | null | undefined =>
  key === "DRAWING_NAME" ? drawingName : key === "LAST_DATE_TIME" || key === "PLOT_DATE_TIME" ? null : undefined

const MASK_DEFAULT = 0.1016 // 4 mil, EAGLE's default stop frame

// ---------- layers ----------

/** EAGLE's non-copper layers that have a KiCad layer, as KiCad's own importer maps them. */
const LAYER_MAP: Record<number, string> = {
  20: "Edge.Cuts",
  21: "F.SilkS",
  22: "B.SilkS",
  25: "F.SilkS",
  26: "B.SilkS",
  27: "F.Fab",
  28: "B.Fab",
  29: "F.Mask",
  30: "B.Mask",
  31: "F.Paste",
  32: "B.Paste",
  33: "F.Mask",
  34: "B.Mask",
  35: "F.Adhes",
  36: "B.Adhes",
  39: "F.CrtYd",
  40: "B.CrtYd",
  47: "Dwgs.User",
  48: "Cmts.User",
  49: "Cmts.User",
  51: "F.Fab",
  52: "B.Fab",
}

/** Layers that are not drawings: what is on them is either carried another way or has nothing to carry. */
const SILENT_LAYERS = new Set([17, 18, 19, 23, 24, 44, 45])
const RESTRICT = { top: 41, bottom: 42, via: 43 }
const MILLING = 46
const DIMENSION = 20

interface Stack {
  /** EAGLE copper layer number to KiCad name. */
  names: Map<number, string>
  /** KiCad copper layer names, top to bottom. */
  order: string[]
}

function copperStack(board: EBoard): Stack {
  const used = new Set<number>([1, 16])
  const setup = board.rules.get("layerSetup") ?? ""
  for (const m of setup.matchAll(/\d+/g)) {
    const n = Number(m[0])
    if (n >= 1 && n <= 16) used.add(n)
  }
  const mark = (layer: number) => {
    if (layer >= 1 && layer <= 16) used.add(layer)
  }
  for (const s of board.signals) {
    for (const w of s.wires) mark(w.layer)
    for (const p of s.polygons) mark(p.layer)
  }
  for (const w of board.plain.wires) mark(w.layer)
  for (const p of board.plain.polygons) mark(p.layer)
  const inner = [...used].filter((n) => n > 1 && n < 16).sort((a, b) => a - b)
  const names = new Map<number, string>([[1, "F.Cu"]])
  inner.forEach((n, i) => names.set(n, `In${i + 1}.Cu`))
  names.set(16, "B.Cu")
  return { names, order: ["F.Cu", ...inner.map((_, i) => `In${i + 1}.Cu`), "B.Cu"] }
}

/** The copper layer an element puts a package's copper layer on: mirrored parts take it to the other side, an inner layer to its mirror in the stack. */
function sideCopper(stack: Stack, layer: number, mirror: boolean): string | null {
  const name = stack.names.get(layer)
  if (!name || !mirror) return name ?? null
  const i = stack.order.indexOf(name)
  return stack.order[stack.order.length - 1 - i]
}

const swapSide = (name: string) => (name.startsWith("F.") ? `B.${name.slice(2)}` : name.startsWith("B.") ? `F.${name.slice(2)}` : name)

// ---------- design rules ----------

export interface Rules {
  restring: { pad: [number, number, number]; via: [number, number, number] }
  stop: [number, number, number]
  cream: [number, number, number]
  roundness: [number, number, number]
  elongation: { long: number; offset: number }
  shapeTop: number
  shapeBottom: number
  shapeFirst: number
  viaStopLimit: number
  clearance: number
  thermalGap: number
}

export function readRules(board: EBoard): Rules {
  const len = (name: string, fallback: number) => parseLength(board.rules.get(name)) ?? fallback
  const ratio = (name: string, fallback: number) => {
    const n = Number(board.rules.get(name))
    return Number.isFinite(n) ? n : fallback
  }
  const int = (name: string, fallback: number) => {
    const n = parseInt(board.rules.get(name) ?? "", 10)
    return Number.isFinite(n) ? n : fallback
  }
  return {
    restring: {
      pad: [ratio("rvPadTop", 0.25), len("rlMinPadTop", 0.254), len("rlMaxPadTop", 0.508)],
      via: [ratio("rvViaOuter", 0.25), len("rlMinViaOuter", 0.2032), len("rlMaxViaOuter", 0.508)],
    },
    stop: [ratio("mvStopFrame", 1), len("mlMinStopFrame", MASK_DEFAULT), len("mlMaxStopFrame", MASK_DEFAULT)],
    cream: [ratio("mvCreamFrame", 0), len("mlMinCreamFrame", 0), len("mlMaxCreamFrame", 0)],
    roundness: [ratio("srRoundness", 0), len("srMinRoundness", 0), len("srMaxRoundness", 0)],
    elongation: { long: int("psElongationLong", 100), offset: int("psElongationOffset", 100) },
    shapeTop: int("psTop", -1),
    shapeBottom: int("psBottom", -1),
    shapeFirst: int("psFirst", -1),
    viaStopLimit: len("mlViaStopLimit", 0.508),
    clearance: Math.max(len("mdWireWire", 0.2032), len("mdWirePad", 0), len("mdWireVia", 0)),
    thermalGap: len("slThermalIsolate", 0.254),
  }
}

const clamp = (lo: number, v: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi))

/** EAGLE's ring of copper round a drill: a share of the drill, held between the rules' least and most, unless the library asks for more. */
export function ringDiameter(drill: number, given: number, [share, min, max]: [number, number, number]): number {
  return Math.max(given, drill + 2 * clamp(min, drill * share, max))
}

// ---------- the writer ----------

/** A KiCad point from an EAGLE one. */
const kp = (p: Pt): [number, number] => [round6(p.x), round6(-p.y)]
const round6 = (n: number) => Math.round(n * 1e6) / 1e6
const xy = (p: Pt): Node => ["xy", ...kp(p)]

interface FootprintFrame {
  /** EAGLE point of the package to KiCad footprint-local coordinates. */
  local: (p: Pt) => [number, number]
  /** EAGLE board point to KiCad footprint-local coordinates. */
  fromWorld: (p: Pt) => [number, number]
  rot: Rot
  angle: number
}

function frameOf(e: EElement): FootprintFrame {
  const at = { x: e.x, y: e.y }
  // KiCad stores a bottom footprint flipped top to bottom and turned half a turn, which is EAGLE's mirror: its angle is 180 less the element's.
  const angle = normDeg(e.rot.mirror ? 180 - e.rot.angle : e.rot.angle)
  const fromWorld = (w: Pt): [number, number] => {
    // the KiCad offset (y down) from the footprint, turned back by the footprint's angle (KiCad turns counterclockwise as drawn)
    const dx = w.x - at.x
    const dy = -(w.y - at.y)
    const r = rotatePt({ x: dx, y: -dy }, -angle)
    return [round6(r.x), round6(-r.y)]
  }
  return { local: (p) => fromWorld(place(p, at, e.rot)), fromWorld, rot: e.rot, angle }
}

const stroke = (width: number): Node => ["stroke", ["width", round6(width)], ["type", "solid"]]

interface Ids {
  next(kind: string): string
}

function ids(seed: string): Ids {
  const counts = new Map<string, number>()
  return {
    next(kind) {
      const n = (counts.get(kind) ?? 0) + 1
      counts.set(kind, n)
      return uuidFrom(`${seed}:${kind}:${n}`)
    },
  }
}

const descriptionText = (html: string) =>
  html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)[0] ?? ""

/** KiCad's names for the fields every footprint and symbol has; EAGLE attributes of those names fill them. */
const RESERVED_FIELDS: Record<string, string> = { datasheet: "Datasheet", description: "Description", footprint: "Footprint", reference: "Reference", value: "Value" }

export function writeBoard(doc: EagleDoc, board: EBoard, notes: Notes, opts: BoardOptions = {}): string {
  const drawingName = opts.drawingName ?? ""
  const dateLeftOut = (raw: string) =>
    notes.add("placeholder-date", (n) => ({ object: `${counted(n, "text")} showing a date EAGLE fills in (${raw})`, why: "EAGLE writes the date the board was saved or plotted there, which the file does not hold; they were left out." }))
  const stack = copperStack(board)
  const rules = readRules(board)
  const id = ids("eagle-board")
  const layerName = (n: number) => doc.layers.get(n)?.name ?? `layer ${n}`

  // ---------- nets ----------
  const netIndex = new Map<string, number>()
  const netList: string[] = [""]
  const netOf = (eagle: string) => {
    const name = netName(eagle)
    let n = netIndex.get(name)
    if (n === undefined) {
      n = netList.length
      netList.push(name)
      netIndex.set(name, n)
    }
    return n
  }
  const padNet = new Map<string, string>()
  for (const s of board.signals) {
    if (!s.contacts.length && !s.wires.some((w) => stack.names.has(w.layer)) && !s.vias.length && !s.polygons.length) continue
    netOf(s.name)
    for (const c of s.contacts) padNet.set(`${c.element.toLowerCase()}\u0000${c.pad}`, s.name)
  }
  const netItems = (name: string | null | undefined): Node[] => (name ? [["net", netOf(name), q(netName(name))]] : [])

  const unmapped = (layer: number, what: string) => {
    if (SILENT_LAYERS.has(layer)) return
    notes.add(`layer:${layer}`, (n) => ({ object: `${counted(n, what === "text" ? "text" : "drawing")} on layer ${layerName(layer)}`, why: `Cherry Blossom has no layer that matches EAGLE's ${layerName(layer)}, so ${n === 1 ? "it was" : "they were"} left out.` }))
  }

  // ---------- milling and outline helpers ----------

  /** Edge.Cuts pieces for milling wires: closed chains are cut along their centre line, open ones as the slot the cutter leaves. */
  function millingItems(wires: EWire[], emit: (kind: "line" | "arc" | "poly", pts: Pt[], width: number) => void) {
    const chains = chainWires(wires)
    for (const chain of chains) {
      if (chain.closed) {
        for (const w of chain.wires) {
          const a = { x: w.x1, y: w.y1 }
          const b = { x: w.x2, y: w.y2 }
          if (w.curve) emit("arc", [a, arcMid(a, b, w.curve), b], w.width)
          else emit("line", [a, b], w.width)
        }
        continue
      }
      const width = Math.max(...chain.wires.map((w) => w.width))
      const rings = strokeOutline(chain.points, width)
      if (!rings.length) {
        notes.add("milling-no-width", (n) => ({ object: `${counted(n, "milled line")} with no width`, why: "A line on the Milling layer that does not close and has no width cuts nothing, so it was left out." }))
        continue
      }
      for (const r of rings) emit("poly", r, 0)
      notes.add("milling-slot", (n) => ({ object: `${counted(n, "milled slot")}`, why: "A line on the Milling layer that does not close is cut as the slot its cutter leaves: the slot's outline, as wide as the line, is drawn on the board outline." }))
    }
  }

  // ---------- keepouts ----------

  function keepoutRings(items: { wires: EWire[]; circles: ECircle[]; rects: ERect[]; polygons: EPolygon[] }, layer: number): Pt[][] {
    const rings: Pt[][] = []
    for (const w of items.wires.filter((x) => x.layer === layer)) rings.push(...strokeOutline(wireChain(w), w.width || 0.01))
    for (const c of items.circles.filter((x) => x.layer === layer)) {
      // A circle of width 0 is a filled disc, as EAGLE draws it; one with a width restricts its ring only, written as one outline round the
      // ring that cuts in at angle 0 and goes round the hole the other way.
      const outer = circlePoints({ x: c.x, y: c.y }, c.radius + c.width / 2, 0.01)
      const hole = c.radius - c.width / 2
      if (c.width <= 0 || hole <= 0) {
        rings.push(outer)
        continue
      }
      const inner = circlePoints({ x: c.x, y: c.y }, hole, 0.01)
      rings.push([...outer, outer[0], inner[0], ...inner.slice(1).reverse(), inner[0]])
    }
    for (const r of items.rects.filter((x) => x.layer === layer)) rings.push(rectRing(r))
    for (const p of items.polygons.filter((x) => x.layer === layer)) if (p.vertices.length >= 3) rings.push(...inflateRing(flattenRing(p.vertices, 0.01), p.width / 2, 0.01).filter((r) => ringIsOuter(r)))
    return rings
  }

  function keepoutZone(ring: Pt[], layer: number, map: (p: Pt) => [number, number]): Node {
    const layers = layer === RESTRICT.via ? stack.order : [layer === RESTRICT.top ? "F.Cu" : "B.Cu"]
    const via = layer === RESTRICT.via
    return [
      "zone",
      ["net", 0],
      ["net_name", q("")],
      ["layers", ...layers.map(q)],
      ["uuid", q(id.next("keepout"))],
      ["hatch", "edge", 0.5],
      ["connect_pads", ["clearance", 0]],
      ["min_thickness", 0.25],
      ["filled_areas_thickness", "no"],
      ["keepout", ["tracks", via ? "allowed" : "not_allowed"], ["vias", via ? "not_allowed" : "allowed"], ["pads", "allowed"], ["copperpour", via ? "allowed" : "not_allowed"], ["footprints", "allowed"]],
      ["fill", ["thermal_gap", 0.5], ["thermal_bridge_width", 0.5]],
      ["polygon", ["pts", ...ring.map((p) => ["xy", ...map(p)])]],
    ]
  }

  // ---------- drawings ----------

  /** A wire, circle, rectangle or polygon of a package or the board as a KiCad drawing (`gr_*` or `fp_*`), or null when its layer has no KiCad layer. */
  function drawing(prefix: "gr" | "fp", layer: string, map: (p: Pt) => [number, number], item: { kind: "wire"; w: EWire } | { kind: "circle"; c: ECircle } | { kind: "rect"; r: ERect } | { kind: "poly"; p: EPolygon }): Node | null {
    const L: Node = ["layer", q(layer)]
    const pt = (p: Pt): Node => ["xy", ...map(p)]
    switch (item.kind) {
      case "wire": {
        const w = item.w
        const a = { x: w.x1, y: w.y1 }
        const b = { x: w.x2, y: w.y2 }
        if (samePt(a, b)) return null
        const width = w.width > 0 ? w.width : 0.05
        if (w.curve) return [`${prefix}_arc`, ["start", ...map(a)], ["mid", ...map(arcMid(a, b, w.curve))], ["end", ...map(b)], stroke(width), L]
        return [`${prefix}_line`, ["start", ...map(a)], ["end", ...map(b)], stroke(width), L]
      }
      case "circle": {
        const c = item.c
        if (c.radius <= 0) return null
        const center = { x: c.x, y: c.y }
        const filled = c.width === 0
        return [`${prefix}_circle`, ["center", ...map(center)], ["end", ...map({ x: c.x + c.radius, y: c.y })], stroke(filled ? 0 : c.width), ["fill", filled ? "yes" : "no"], L]
      }
      case "rect": {
        const ring = rectRing(item.r)
        return [`${prefix}_poly`, ["pts", ...ring.map(pt)], stroke(0), ["fill", "yes"], L]
      }
      case "poly": {
        const p = item.p
        if (p.vertices.length < 3) return null
        return [`${prefix}_poly`, ["pts", ...polyPts(p, map)], stroke(p.width), ["fill", "yes"], L]
      }
    }
  }

  // ---------- footprints ----------

  const footprints: Node[] = []
  const fpRefs = new Set(board.elements.map((e) => e.name.toLowerCase()))
  const masks: number[] = []

  function maskMargin(w: number, h: number) {
    const [share, min, max] = rules.stop
    const m = clamp(min, Math.min(w, h) * share, max)
    masks.push(m)
    return m
  }

  for (const e of board.elements) {
    const lib = findLibrary(board.libraries, e.library, e.libraryUrn)
    const pkg = lib && getNoCase(lib.packages, e.package)
    if (!pkg) {
      notes.add("missing-package", (n) => ({ object: `${counted(n, "part")} whose package is not in the board (${e.name})`, why: "The board names a library package it does not hold, so the part was left out." }))
      continue
    }
    footprints.push(footprint(e, pkg, `${e.library}:${e.package}`))
  }

  function footprint(e: EElement, pkg: EPackage, libId: string): Node {
    const f = frameOf(e)
    const mirror = e.rot.mirror
    const layerOf = (n: number): string | null => {
      if (n >= 1 && n <= 16) return sideCopper(stack, n, mirror)
      const name = LAYER_MAP[n]
      if (!name) return null
      return mirror ? swapSide(name) : name
    }
    const body: Node[] = []
    const attrByName = new Map<string, EAttr>()
    for (const a of e.attrs) attrByName.set(a.name.toUpperCase(), a)

    // Reference and value: the package's >NAME and >VALUE texts, or the element's own attribute when it is smashed (placed on its own).
    const fieldNode = (key: "NAME" | "VALUE", field: "Reference" | "Value", value: string): Node => {
      const source = pkg.texts.find((t) => t.text.trim().toUpperCase() === `>${key}`)
      const a = attrByName.get(key)
      let node: Node
      if (e.smashed && a && a.x !== null && a.y !== null) {
        const layer = LAYER_MAP[a.layer ?? (key === "NAME" ? 25 : 27)] ?? (mirror ? "B.SilkS" : "F.SilkS")
        const size = a.size ?? source?.size ?? 1.27
        const pose = textPose(a.align ?? source?.align ?? "bottom-left", a.rot, NO_PARENT)
        node = propertyNode(field, value, f.fromWorld({ x: a.x, y: a.y }), pose, layer, size, a.ratio ?? source?.ratio ?? 8, a.display === "off" || a.display === "name")
      } else if (source && !e.smashed) {
        const layer = layerOf(source.layer) ?? (mirror ? "B.SilkS" : "F.SilkS")
        const pose = textPose(source.align, source.rot, e.rot)
        node = propertyNode(field, value, f.local({ x: source.x, y: source.y }), pose, layer, source.size, source.ratio, false)
      } else {
        node = propertyNode(field, value, [0, 0], textPose("center", NO_PARENT, e.rot), mirror ? (field === "Reference" ? "B.SilkS" : "B.Fab") : field === "Reference" ? "F.SilkS" : "F.Fab", 1, 15, true)
      }
      return node
    }
    body.push(fieldNode("NAME", "Reference", e.name))
    body.push(fieldNode("VALUE", "Value", e.value))
    const reserved = new Map<string, string>()
    const extra: Node[] = []
    for (const a of e.attrs) {
      const upper = a.name.toUpperCase()
      if (upper === "NAME" || upper === "VALUE" || a.value === null || a.value === "") continue
      const kicadName = RESERVED_FIELDS[a.name.toLowerCase()]
      if (kicadName === "Reference" || kicadName === "Value" || kicadName === "Footprint") continue
      if (kicadName) {
        reserved.set(kicadName, a.value)
        continue
      }
      const visible = a.display !== "off" && a.x !== null && a.y !== null
      const shown = a.display === "both" ? `${a.name}=${a.value}` : a.display === "name" ? a.name : a.value
      if (visible) {
        const layer = LAYER_MAP[a.layer ?? 27] ?? (mirror ? "B.Fab" : "F.Fab")
        extra.push(propertyNode(a.name, a.value, f.fromWorld({ x: a.x!, y: a.y! }), textPose(a.align ?? "bottom-left", a.rot, NO_PARENT), layer, a.size ?? 1.27, a.ratio ?? 8, false))
        if (shown !== a.value) notes.add("attr-display", (n) => ({ object: `${counted(n, "part attribute")} shown with its name`, why: "EAGLE showed the attribute's name beside its value; a part's field shows its value here, so only the value is drawn." }))
      } else extra.push(propertyNode(a.name, a.value, [0, 0], textPose("center", NO_PARENT, NO_PARENT), mirror ? "B.Fab" : "F.Fab", 1, 15, true))
    }
    body.push(propertyNode("Datasheet", reserved.get("Datasheet") ?? "", [0, 0], textPose("center", NO_PARENT, NO_PARENT), mirror ? "B.Fab" : "F.Fab", 1.27, 12, true))
    body.push(propertyNode("Description", reserved.get("Description") ?? descriptionText(pkg.description), [0, 0], textPose("center", NO_PARENT, NO_PARENT), mirror ? "B.Fab" : "F.Fab", 1.27, 12, true))
    body.push(...extra)
    const path = opts.paths?.get(e.name.toUpperCase())
    if (path) body.push(["path", q(path)])
    const hasHoles = pkg.pads.length > 0
    const attrs: Item[] = ["attr", hasHoles ? "through_hole" : pkg.smds.length ? "smd" : null, e.populate ? null : "dnp"]
    if (attrs.length > 1 && attrs.some((x, i) => i > 0 && x)) body.push(attrs)

    // drawings
    const restrictItems = { wires: [] as EWire[], circles: [] as ECircle[], rects: [] as ERect[], polygons: [] as EPolygon[] }
    const milling: EWire[] = []
    for (const w of pkg.wires) {
      if (w.layer === MILLING) milling.push(w)
      else if (w.layer === RESTRICT.top || w.layer === RESTRICT.bottom || w.layer === RESTRICT.via) restrictItems.wires.push(w)
      else {
        const layer = layerOf(w.layer)
        if (!layer) unmapped(w.layer, "drawing")
        else {
          const d = drawing("fp", layer, f.local, { kind: "wire", w })
          if (d) body.push(d)
        }
      }
    }
    for (const c of pkg.circles) {
      if (c.layer === RESTRICT.top || c.layer === RESTRICT.bottom || c.layer === RESTRICT.via) restrictItems.circles.push(c)
      else {
        const layer = c.layer === MILLING ? "Edge.Cuts" : layerOf(c.layer)
        if (!layer) unmapped(c.layer, "drawing")
        else {
          const d = drawing("fp", layer, f.local, { kind: "circle", c: layer === "Edge.Cuts" ? { ...c, width: Math.max(c.width, 0.05) } : c })
          if (d) body.push(d)
        }
      }
    }
    for (const r of pkg.rects) {
      if (r.layer === RESTRICT.top || r.layer === RESTRICT.bottom || r.layer === RESTRICT.via) restrictItems.rects.push(r)
      else {
        const layer = layerOf(r.layer)
        if (!layer || layer === "Edge.Cuts") unmapped(r.layer, "drawing")
        else {
          const d = drawing("fp", layer, f.local, { kind: "rect", r })
          if (d) body.push(d)
        }
      }
    }
    for (const p of pkg.polygons) {
      if (p.layer === RESTRICT.top || p.layer === RESTRICT.bottom || p.layer === RESTRICT.via) restrictItems.polygons.push(p)
      else {
        const layer = layerOf(p.layer)
        if (!layer || layer === "Edge.Cuts") unmapped(p.layer, "drawing")
        else {
          const d = drawing("fp", layer, f.local, { kind: "poly", p })
          if (d) body.push(d)
        }
      }
    }
    millingItems(milling, (kind, pts, width) => {
      const L: Node = ["layer", q("Edge.Cuts")]
      if (kind === "line") body.push(["fp_line", ["start", ...f.local(pts[0])], ["end", ...f.local(pts[1])], stroke(Math.max(width, 0.05)), L])
      else if (kind === "arc") body.push(["fp_arc", ["start", ...f.local(pts[0])], ["mid", ...f.local(pts[1])], ["end", ...f.local(pts[2])], stroke(Math.max(width, 0.05)), L])
      else for (let i = 0; i < pts.length; i++) body.push(["fp_line", ["start", ...f.local(pts[i])], ["end", ...f.local(pts[(i + 1) % pts.length])], stroke(0.05), L])
    })
    for (const t of pkg.texts) {
      const raw = t.text.trim()
      if (/^>(NAME|VALUE)$/i.test(raw)) continue
      const layer = layerOf(t.layer)
      if (!layer || layer === "Edge.Cuts") {
        unmapped(t.layer, "text")
        continue
      }
      let shown = raw
      if (raw.startsWith(">")) {
        // EAGLE fills a placeholder from the part's attribute of that name, else the board's.
        const key = raw.slice(1).toUpperCase()
        const a = attrByName.get(key) ?? (board.attributes.has(key) ? { value: board.attributes.get(key)! } : undefined)
        const builtIn = a?.value ? undefined : builtInText(key, drawingName)
        if (builtIn === null) {
          dateLeftOut(raw)
          continue
        }
        if (!a?.value && builtIn === undefined) {
          notes.add("placeholder", (n) => ({ object: `${counted(n, "package text")} naming an attribute the part does not have (${raw})`, why: "EAGLE draws nothing for such a text, and neither does the board." }))
          continue
        }
        shown = a?.value || builtIn!
      }
      body.push(textNode("fp_text", shown, f.local({ x: t.x, y: t.y }), textPose(t.align, t.rot, e.rot), layer, t, ["user"]))
    }
    if (pkg.dimensions) notes.add("dimension", (n) => ({ object: counted(n, "dimension"), why: "Dimensions are drawings for the reader; they were left out." }), pkg.dimensions)
    if (pkg.frames) notes.add("frame-board", (n) => ({ object: counted(n, "drawing frame"), why: "Frames drawn on the board were left out." }), pkg.frames)

    // pads
    for (const p of pkg.smds) {
      const layer = sideCopper(stack, p.layer, mirror)
      if (!layer || (layer !== "F.Cu" && layer !== "B.Cu") || p.dx <= 0 || p.dy <= 0) {
        notes.add("smd-layer", (n) => ({ object: `${counted(n, "SMD pad")} on an inner layer or with no size`, why: "A pad on an inner layer, or with no size, has nothing to stand for it here, so they were left out." }))
        continue
      }
      const side = layer === "F.Cu" ? "F" : "B"
      const minDim = Math.min(p.dx, p.dy)
      const [rs, rmin, rmax] = rules.roundness
      const ruleRatio = rs > 0 || rmin > 0 ? clamp(rmin, (minDim * rs) / 2, rmax || Infinity) / minDim : 0
      const ratio = Math.min(0.5, Math.max(p.roundness / 200, ruleRatio))
      const mask = maskMargin(p.dx, p.dy)
      const [cs, cmin, cmax] = rules.cream
      const cream = clamp(cmin, minDim * cs, cmax)
      const layers = [`${side}.Cu`, p.cream ? `${side}.Paste` : null, p.stop ? `${side}.Mask` : null].filter((x): x is string => !!x)
      const angle = normDeg(mirror ? 180 - e.rot.angle - p.rot.angle : e.rot.angle + p.rot.angle)
      body.push([
        "pad",
        q(p.name),
        "smd",
        ratio > 0 ? "roundrect" : "rect",
        ["at", ...f.local({ x: p.x, y: p.y }), angle || null],
        ["size", round6(p.dx), round6(p.dy)],
        ["layers", ...layers.map(q)],
        ratio > 0 ? ["roundrect_rratio", round6(ratio)] : null,
        ...netItems(padNet.get(`${e.name.toLowerCase()}\u0000${p.name}`)),
        ["solder_mask_margin", round6(mask)],
        cream ? ["solder_paste_margin", round6(-cream)] : null,
        p.thermals ? null : ["zone_connect", 2],
        ["uuid", q(id.next("pad"))],
      ])
    }
    for (const p of pkg.pads) {
      if (p.drill <= 0) continue
      let shape: string = p.shape
      const sideRule = mirror ? rules.shapeBottom : rules.shapeTop
      const rule = p.first && rules.shapeFirst >= 0 ? rules.shapeFirst : sideRule
      if (rule === 0) shape = "square"
      else if (rule === 1) shape = "round"
      else if (rule === 2) shape = "octagon"
      const d = ringDiameter(p.drill, p.diameter, rules.restring.pad)
      let w = d
      const h = d
      let offset = 0
      if (shape === "long" || shape === "offset") {
        w = (d * (100 + (shape === "long" ? rules.elongation.long : rules.elongation.offset))) / 100
        if (shape === "offset") offset = (w - h) / 2
      }
      const mask = maskMargin(w, h)
      const kicadShape = shape === "square" ? "rect" : shape === "octagon" ? "roundrect" : shape === "round" ? "circle" : "oval"
      const angle = normDeg(mirror ? 180 - e.rot.angle - p.rot.angle : e.rot.angle + p.rot.angle)
      body.push([
        "pad",
        q(p.name),
        "thru_hole",
        w === h && kicadShape === "oval" ? "circle" : kicadShape,
        ["at", ...f.local({ x: p.x, y: p.y }), angle || null],
        ["size", round6(w), round6(h)],
        ["drill", round6(p.drill), offset ? ["offset", round6(offset), 0] : null],
        ["layers", q("*.Cu"), p.stop ? q("*.Mask") : null],
        shape === "octagon" ? ["roundrect_rratio", 0] : null,
        shape === "octagon" ? ["chamfer_ratio", 0.292893] : null,
        shape === "octagon" ? ["chamfer", "top_left", "top_right", "bottom_left", "bottom_right"] : null,
        ...netItems(padNet.get(`${e.name.toLowerCase()}\u0000${p.name}`)),
        ["solder_mask_margin", round6(mask)],
        p.thermals ? null : ["zone_connect", 2],
        ["uuid", q(id.next("pad"))],
      ])
    }
    for (const h of pkg.holes) {
      if (h.drill <= 0) continue
      body.push(["pad", q(""), "np_thru_hole", "circle", ["at", ...f.local({ x: h.x, y: h.y })], ["size", round6(h.drill), round6(h.drill)], ["drill", round6(h.drill)], ["layers", q("*.Cu"), q("*.Mask")], ["uuid", q(id.next("pad"))]])
    }
    // Keepouts drawn in the package are the part's own zones. Up to KiCad 10 a footprint's zone is written in the board's frame, not the footprint's (the KiCad reader's switch 5).
    const onBoard = (p: Pt) => kp(place(p, { x: e.x, y: e.y }, e.rot))
    for (const layer of [RESTRICT.top, RESTRICT.bottom, RESTRICT.via]) {
      for (const ring of keepoutRings(restrictItems, layer)) {
        const onLayer = layer === RESTRICT.via ? layer : mirror ? (layer === RESTRICT.top ? RESTRICT.bottom : RESTRICT.top) : layer
        body.push(keepoutZone(ring, onLayer, onBoard))
      }
    }
    return [
      "footprint",
      q(libIdOf(libId)),
      ["layer", q(mirror ? "B.Cu" : "F.Cu")],
      ["uuid", q(uuidFrom(`eagle-board:fp:${e.name}`))],
      ["at", round6(e.x), round6(-e.y), f.angle || null],
      pkg.description ? ["descr", q(descriptionText(pkg.description))] : null,
      ...body,
    ]
  }

  function propertyNode(name: string, value: string, at: [number, number], pose: ReturnType<typeof textPose>, layer: string, size: number, ratio: number, hidden: boolean): Node {
    return [
      "property",
      q(name),
      q(value),
      ["at", at[0], at[1], pose.angle],
      ["unlocked", "yes"],
      ["layer", q(layer)],
      hidden ? ["hide", "yes"] : null,
      ["uuid", q(id.next("field"))],
      effectsNode(size, ratio, pose),
    ]
  }

  function textNode(token: "fp_text" | "gr_text", text: string, at: [number, number], pose: ReturnType<typeof textPose>, layer: string, t: EText, lead: string[] = []): Node {
    return [token, ...lead, q(eagleText(text)), ["at", at[0], at[1], pose.angle], token === "fp_text" ? ["unlocked", "yes"] : null, ["layer", q(layer)], ["uuid", q(id.next("text"))], effectsNode(t.size, t.ratio, pose)]
  }

  // ---------- board drawings ----------

  const graphics: Node[] = []
  const zones: Node[] = []
  const boardMap = (p: Pt) => kp(p)
  const plainMilling: EWire[] = []
  const restrictPlain = { wires: [] as EWire[], circles: [] as ECircle[], rects: [] as ERect[], polygons: [] as EPolygon[] }
  const boardLayer = (n: number) => (n >= 1 && n <= 16 ? (stack.names.get(n) ?? null) : (LAYER_MAP[n] ?? null))
  const isRestrict = (n: number) => n === RESTRICT.top || n === RESTRICT.bottom || n === RESTRICT.via
  // A spur of the outline no longer than the line it is drawn with (a stub left at a corner, 0.127 mm of a 0.2 mm line) cuts nothing beyond the
  // corner's own cut, as the board is milled along the line; kept, it leaves the outline open, which made a board whose only closed shapes are its
  // slots read as one of them. Such a spur is left out, and so is one it was the only way on to.
  const spurs = new Set<EWire>()
  const outlineWires = board.plain.wires.filter((w) => w.layer === DIMENSION)
  const touches = (p: Pt, w: EWire) => samePt(p, { x: w.x1, y: w.y1 }, 1e-3) || samePt(p, { x: w.x2, y: w.y2 }, 1e-3)
  for (let changed = true; changed; ) {
    changed = false
    for (const w of outlineWires) {
      if (spurs.has(w) || Math.hypot(w.x2 - w.x1, w.y2 - w.y1) > Math.max(w.width, 0)) continue
      const loose = [{ x: w.x1, y: w.y1 }, { x: w.x2, y: w.y2 }].filter((p) => !outlineWires.some((o) => o !== w && !spurs.has(o) && touches(p, o)))
      if (loose.length !== 1) continue
      spurs.add(w)
      changed = true
    }
  }
  if (spurs.size) notes.add("outline-spur", (n) => ({ object: counted(n, "stub of the board outline", "stubs of the board outline"), why: "Each is shorter than the line it is drawn with and leads nowhere, so it cuts nothing; it was left out, which leaves the outline closed." }), spurs.size)
  for (const w of board.plain.wires) {
    if (spurs.has(w)) continue
    if (w.layer === MILLING) plainMilling.push(w)
    else if (isRestrict(w.layer)) restrictPlain.wires.push(w)
    else {
      const layer = boardLayer(w.layer)
      if (!layer) unmapped(w.layer, "drawing")
      else {
        const d = drawing("gr", layer, boardMap, { kind: "wire", w: w.layer === DIMENSION ? { ...w, width: w.width || 0.05 } : w })
        if (d) graphics.push(d)
      }
    }
  }
  millingItems(plainMilling, (kind, pts, width) => {
    const L: Node = ["layer", q("Edge.Cuts")]
    if (kind === "line") graphics.push(["gr_line", ["start", ...kp(pts[0])], ["end", ...kp(pts[1])], stroke(Math.max(width, 0.05)), L])
    else if (kind === "arc") graphics.push(["gr_arc", ["start", ...kp(pts[0])], ["mid", ...kp(pts[1])], ["end", ...kp(pts[2])], stroke(Math.max(width, 0.05)), L])
    else graphics.push(["gr_poly", ["pts", ...pts.map(xy)], stroke(0.05), ["fill", "no"], L])
  })
  for (const c of board.plain.circles) {
    if (isRestrict(c.layer)) restrictPlain.circles.push(c)
    else {
      const layer = c.layer === MILLING ? "Edge.Cuts" : boardLayer(c.layer)
      if (!layer) unmapped(c.layer, "drawing")
      else {
        const d = drawing("gr", layer, boardMap, { kind: "circle", c: layer === "Edge.Cuts" ? { ...c, width: Math.max(c.width, 0.05) } : c })
        if (d) graphics.push(d)
      }
    }
  }
  for (const r of board.plain.rects) {
    if (isRestrict(r.layer)) restrictPlain.rects.push(r)
    else {
      const layer = boardLayer(r.layer)
      if (!layer) unmapped(r.layer, "drawing")
      else if (layer === "Edge.Cuts") graphics.push(["gr_poly", ["pts", ...rectRing(r).map(xy)], stroke(0.05), ["fill", "no"], ["layer", q(layer)]])
      else {
        const d = drawing("gr", layer, boardMap, { kind: "rect", r })
        if (d) graphics.push(d)
      }
    }
  }
  for (const p of board.plain.polygons) {
    if (isRestrict(p.layer)) restrictPlain.polygons.push(p)
    else if (p.layer >= 1 && p.layer <= 16) {
      const z = copperZone(p, null)
      if (z) zones.push(z)
    } else {
      const layer = boardLayer(p.layer)
      if (!layer) unmapped(p.layer, "drawing")
      else if (layer === "Edge.Cuts") graphics.push(["gr_poly", ["pts", ...flattenRing(p.vertices).map(xy)], stroke(Math.max(p.width, 0.05)), ["fill", "no"], ["layer", q(layer)]])
      else {
        const d = drawing("gr", layer, boardMap, { kind: "poly", p })
        if (d) graphics.push(d)
      }
    }
  }
  for (const t of board.plain.texts) {
    const layer = boardLayer(t.layer)
    if (!layer || layer === "Edge.Cuts") {
      unmapped(t.layer, "text")
      continue
    }
    // A board text that is a placeholder (`>REV`) shows the board's attribute of that name, or what EAGLE fills in itself (`>DRAWING_NAME`).
    const placeholder = /^>(\S+)$/.exec(t.text.trim())?.[1]?.toUpperCase()
    const builtIn = placeholder && !board.attributes.has(placeholder) ? builtInText(placeholder, drawingName) : undefined
    if (builtIn === null) {
      dateLeftOut(t.text.trim())
      continue
    }
    const shown = placeholder && board.attributes.has(placeholder) ? board.attributes.get(placeholder)! : (builtIn ?? t.text)
    graphics.push(textNode("gr_text", shown, kp({ x: t.x, y: t.y }), textPose(t.align, t.rot, NO_PARENT), layer, t))
  }
  for (const layer of [RESTRICT.top, RESTRICT.bottom, RESTRICT.via]) for (const ring of keepoutRings(restrictPlain, layer)) zones.push(keepoutZone(ring, layer, boardMap))
  if (board.plain.dimensions) notes.add("dimension", (n) => ({ object: counted(n, "dimension"), why: "Dimensions are drawings for the reader; they were left out." }), board.plain.dimensions)
  if (board.plain.frames) notes.add("frame-board", (n) => ({ object: counted(n, "drawing frame"), why: "Frames drawn on the board were left out." }), board.plain.frames)

  // Holes drawn on the board itself are footprints of one unplated pad each, as KiCad has them.
  let holeN = 0
  for (const h of board.plain.holes) {
    if (h.drill <= 0) continue
    let ref: string
    do ref = `H${++holeN}`
    while (fpRefs.has(ref.toLowerCase()))
    fpRefs.add(ref.toLowerCase())
    footprints.push([
      "footprint",
      q(`eagle:HOLE_${round6(h.drill)}`),
      ["layer", q("F.Cu")],
      ["uuid", q(uuidFrom(`eagle-board:hole:${holeN}`))],
      ["at", round6(h.x), round6(-h.y)],
      propertyNode("Reference", ref, [0, 0], textPose("center", NO_PARENT, NO_PARENT), "F.SilkS", 1, 15, true),
      propertyNode("Value", "", [0, 0], textPose("center", NO_PARENT, NO_PARENT), "F.Fab", 1, 15, true),
      ["attr", "exclude_from_pos_files", "exclude_from_bom"],
      ["pad", q(""), "np_thru_hole", "circle", ["at", 0, 0], ["size", round6(h.drill), round6(h.drill)], ["drill", round6(h.drill)], ["layers", q("*.Cu"), q("*.Mask")], ["uuid", q(id.next("pad"))]],
    ])
  }

  // ---------- signals ----------

  const tracks: Node[] = []
  let squareVias = 0
  for (const s of board.signals) {
    if (!netIndex.has(netName(s.name))) continue
    for (const w of s.wires) {
      const layer = stack.names.get(w.layer)
      if (!layer) {
        if (w.layer !== 19) unmapped(w.layer, "drawing")
        continue
      }
      const a = { x: w.x1, y: w.y1 }
      const b = { x: w.x2, y: w.y2 }
      if (samePt(a, b) || w.width <= 0) continue
      if (w.curve) tracks.push(["arc", ["start", ...kp(a)], ["mid", ...kp(arcMid(a, b, w.curve))], ["end", ...kp(b)], ["width", round6(w.width)], ["layer", q(layer)], ["net", netOf(s.name)], ["uuid", q(id.next("track"))]])
      else tracks.push(["segment", ["start", ...kp(a)], ["end", ...kp(b)], ["width", round6(w.width)], ["layer", q(layer)], ["net", netOf(s.name)], ["uuid", q(id.next("track"))]])
    }
    for (const v of s.vias) {
      const from = stack.names.get(v.from) ?? (v.from <= 1 ? "F.Cu" : null)
      const to = stack.names.get(v.to) ?? (v.to >= 16 ? "B.Cu" : null)
      const top = from ?? nearestCopper(stack, v.from)
      const bottom = to ?? nearestCopper(stack, v.to)
      const through = top === "F.Cu" && bottom === "B.Cu"
      if (v.shape !== "round") squareVias++
      const d = ringDiameter(v.drill, v.diameter, rules.restring.via)
      // EAGLE covers a via with solder mask only up to the design rules' via stop limit (a drill larger than it gets an opening), and never one
      // marked `alwaysstop`; the board tents every via, so an opening is said on the via.
      const open = v.alwaysStop || v.drill > rules.viaStopLimit + 1e-9
      tracks.push(["via", through ? null : "blind", ["at", ...kp({ x: v.x, y: v.y })], ["size", round6(d)], ["drill", round6(v.drill)], ["layers", q(top), q(bottom)], open ? ["tenting", ["front", "no"], ["back", "no"]] : null, ["net", netOf(s.name)], ["uuid", q(id.next("via"))]])
    }
    for (const p of s.polygons) {
      if (isRestrict(p.layer)) continue
      const z = copperZone(p, s.name)
      if (z) zones.push(z)
    }
  }
  if (squareVias) notes.add("via-shape", () => ({ object: counted(squareVias, "square or octagonal via"), why: "Vias are round in Cherry Blossom, so these are round vias of the same size." }))

  function copperZone(p: EPolygon, net: string | null): Node | null {
    const layer = stack.names.get(p.layer)
    const degenerate = () => {
      notes.add("poly-degenerate", (n) => ({ object: `${counted(n, "copper polygon")} with no area`, why: "Their outline encloses nothing (fewer than three corners, or corners in a line), so there is nothing to pour." }))
      return null
    }
    if (!layer) {
      unmapped(p.layer, "drawing")
      return null
    }
    if (p.vertices.length < 3) return degenerate()
    // EAGLE draws a polygon's outline with its pen, half of it outside the vertices: the zone's edge is that outer edge.
    const rings = inflateRing(flattenRing(p.vertices), p.width / 2).filter(ringIsOuter)
    if (!rings.length) return degenerate()
    const ring = rings.reduce((a, b) => (Math.abs(areaOf(a)) >= Math.abs(areaOf(b)) ? a : b))
    if (rings.length > 1) notes.add("poly-split", (n) => ({ object: `${counted(n, "polygon")} whose outline crosses itself`, why: "Only the largest piece of its outline was kept as the zone." }))
    if (p.pour === "cutout") {
      return [
        "zone",
        ["net", 0],
        ["net_name", q("")],
        ["layers", q(layer)],
        ["uuid", q(id.next("zone"))],
        ["hatch", "edge", 0.5],
        ["connect_pads", ["clearance", 0]],
        ["min_thickness", 0.25],
        ["filled_areas_thickness", "no"],
        ["keepout", ["tracks", "allowed"], ["vias", "allowed"], ["pads", "allowed"], ["copperpour", "not_allowed"], ["footprints", "allowed"]],
        ["fill", ["thermal_gap", 0.5], ["thermal_bridge_width", 0.5]],
        ["polygon", ["pts", ...ring.map(xy)]],
      ]
    }
    const clearance = Math.max(p.isolate ?? 0, rules.clearance)
    const width = Math.max(p.width, 0.0254)
    // A spoke as wide as the zone's least width is eaten by the fill's own width pass (KiCad's and the editor's alike), so it is a little wider, as KiCad's EAGLE importer makes it.
    const spoke = Math.max(p.width, 0.1) + 0.05
    const hatch = p.pour === "hatch"
    const gap = hatch ? Math.max((p.spacing ?? 1.27) - width, 0.1) : 0
    if (hatch) notes.add("hatched", (n) => ({ object: counted(n, "hatched polygon"), why: "These polygons are hatched in EAGLE; they came across as hatched pours with EAGLE's line width and spacing, which the editor fills with its own hatching." }))
    return [
      "zone",
      ["net", net ? netOf(net) : 0],
      ["net_name", q(net ? netName(net) : "")],
      ["layer", q(layer)],
      ["uuid", q(id.next("zone"))],
      ["hatch", "edge", 0.5],
      // EAGLE pours rank 1 first and over the others (a signal polygon with no rank is rank 1); KiCad's higher priority wins.
      ["priority", Math.max(0, 7 - (p.rank > 0 ? p.rank : 1))],
      ["connect_pads", p.thermals ? null : "yes", ["clearance", round6(clearance)]],
      ["min_thickness", round6(width)],
      ["filled_areas_thickness", "no"],
      [
        "fill",
        hatch ? ["mode", "hatch"] : null,
        ["thermal_gap", round6(rules.thermalGap)],
        ["thermal_bridge_width", round6(spoke)],
        ["island_removal_mode", p.orphans ? 1 : 0],
        hatch ? ["hatch_thickness", round6(width)] : null,
        hatch ? ["hatch_gap", round6(gap)] : null,
        hatch ? ["hatch_orientation", 0] : null,
      ],
      ["polygon", ["pts", ...ring.map(xy)]],
    ]
  }

  // ---------- notes on the whole board ----------
  if (board.variants) notes.once("board-variants", counted(board.variants, "assembly variant"), "EAGLE's assembly variants are not carried; the board is the variant that was current.")

  // One mask margin for every pad is the board's own setting; otherwise each pad keeps its own (written above).
  const uniform = masks.length > 0 && masks.every((m) => Math.abs(m - masks[0]) < 1e-9)
  const boardMask = uniform ? masks[0] : MASK_DEFAULT
  const text = [
    "kicad_pcb",
    ["version", BOARD_VERSION],
    ["generator", q("cherryblossom")],
    ["generator_version", q("9.0")],
    ["general", ["thickness", 1.6], ["legacy_teardrops", "no"]],
    ["paper", q("A4")],
    layersNode(stack),
    ["setup", ["pad_to_mask_clearance", round6(boardMask)], ["allow_soldermask_bridges_in_footprints", "no"]],
    ...netList.map((n, i): Node => ["net", i, q(n)]),
    ...footprints.map((fp) => (uniform ? withoutMaskMargins(fp) : fp)),
    ...graphics,
    ...tracks,
    ...zones,
  ] satisfies Node
  return write(text)
}

// ---------- pieces ----------

const NO_PARENT: Rot = { angle: 0, mirror: false, spin: false }

function withoutMaskMargins(fp: Node): Node {
  return fp.map((x) => (Array.isArray(x) && x[0] === "pad" ? x.filter((y) => !(Array.isArray(y) && y[0] === "solder_mask_margin")) : x))
}

function layersNode(stack: Stack): Node {
  const copper = stack.order.map((name, i): Node => {
    const id = name === "F.Cu" ? 0 : name === "B.Cu" ? 2 : 2 + 2 * i
    return [id, q(name), "signal"]
  })
  return [
    "layers",
    ...copper,
    [9, q("F.Adhes"), "user", q("F.Adhesive")],
    [11, q("B.Adhes"), "user", q("B.Adhesive")],
    [13, q("F.Paste"), "user"],
    [15, q("B.Paste"), "user"],
    [5, q("F.SilkS"), "user", q("F.Silkscreen")],
    [7, q("B.SilkS"), "user", q("B.Silkscreen")],
    [1, q("F.Mask"), "user"],
    [3, q("B.Mask"), "user"],
    [17, q("Dwgs.User"), "user", q("User.Drawings")],
    [19, q("Cmts.User"), "user", q("User.Comments")],
    [21, q("Eco1.User"), "user", q("User.Eco1")],
    [23, q("Eco2.User"), "user", q("User.Eco2")],
    [25, q("Edge.Cuts"), "user"],
    [27, q("Margin"), "user"],
    [31, q("F.CrtYd"), "user", q("F.Courtyard")],
    [29, q("B.CrtYd"), "user", q("B.Courtyard")],
    [35, q("F.Fab"), "user"],
    [33, q("B.Fab"), "user"],
  ]
}

function nearestCopper(stack: Stack, layer: number): string {
  let best = "F.Cu"
  let dist = Infinity
  for (const [n, name] of stack.names) {
    if (Math.abs(n - layer) < dist) {
      dist = Math.abs(n - layer)
      best = name
    }
  }
  return best
}

/** A footprint name KiCad reads: `library:package`, with no other colon. */
export function libIdOf(s: string): string {
  const i = s.indexOf(":")
  const lib = s.slice(0, i).replace(/[:\s]/g, "_")
  const name = s.slice(i + 1).replace(/:/g, "_")
  return `${lib || "eagle"}:${name}`
}

function rectRing(r: ERect): Pt[] {
  const cx = (r.x1 + r.x2) / 2
  const cy = (r.y1 + r.y2) / 2
  const hw = Math.abs(r.x2 - r.x1) / 2
  const hh = Math.abs(r.y2 - r.y1) / 2
  return [
    { x: -hw, y: -hh },
    { x: hw, y: -hh },
    { x: hw, y: hh },
    { x: -hw, y: hh },
  ].map((p) => {
    const t = rotatePt(p, r.rot.angle)
    return { x: cx + t.x, y: cy + t.y }
  })
}

/** A polygon's points for `fp_poly`/`gr_poly`, its curved edges as KiCad arcs. */
function polyPts(p: EPolygon, map: (p: Pt) => [number, number]): Node[] {
  const out: Node[] = []
  const v = p.vertices
  for (let i = 0; i < v.length; i++) {
    const a = v[i]
    const b = v[(i + 1) % v.length]
    if (a.curve && !samePt(a, b)) {
      // KiCad's arc in a polygon runs from its start to its end, and the next corner begins where it ends.
      out.push(["arc", ["start", ...map(a)], ["mid", ...map(arcMid(a, b, a.curve))], ["end", ...map(b)]])
    } else if (!(i > 0 && v[i - 1].curve && !samePt(v[i - 1], a))) out.push(["xy", ...map(a)])
  }
  // A first corner that an arc ends on was written by that arc.
  if (v.length && v[v.length - 1].curve && !samePt(v[v.length - 1], v[0]) && Array.isArray(out[0]) && out[0][0] === "xy") out.shift()
  return out
}

function areaOf(ring: Pt[]) {
  let a = 0
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i]
    const q2 = ring[(i + 1) % ring.length]
    a += p.x * q2.y - q2.x * p.y
  }
  return a / 2
}

/** Clipper gives outer rings counterclockwise (y up) and holes clockwise. */
const ringIsOuter = (r: Pt[]) => areaOf(r) > 0

function wireChain(w: EWire): Pt[] {
  const a = { x: w.x1, y: w.y1 }
  const b = { x: w.x2, y: w.y2 }
  if (!w.curve) return [a, b]
  return flattenRing([{ ...a, curve: w.curve }, { ...b, curve: 0 }]).concat([b])
}

interface Chain {
  wires: EWire[]
  points: Pt[]
  closed: boolean
}

/** Wires joined end to end into chains, each closed when it comes back to where it began. */
function chainWires(wires: EWire[]): Chain[] {
  const left = wires.filter((w) => !samePt({ x: w.x1, y: w.y1 }, { x: w.x2, y: w.y2 }, 1e-4))
  const out: Chain[] = []
  while (left.length) {
    const first = left.shift()!
    const ws = [first]
    let pts = wireChain(first)
    let grew = true
    while (grew) {
      grew = false
      for (let i = 0; i < left.length; i++) {
        const w = left[i]
        const head = pts[0]
        const tail = pts[pts.length - 1]
        const a = { x: w.x1, y: w.y1 }
        const b = { x: w.x2, y: w.y2 }
        const seg = wireChain(w)
        if (samePt(tail, a, 1e-3)) pts = pts.concat(seg.slice(1))
        else if (samePt(tail, b, 1e-3)) pts = pts.concat(seg.reverse().slice(1))
        else if (samePt(head, b, 1e-3)) pts = seg.slice(0, -1).concat(pts)
        else if (samePt(head, a, 1e-3)) pts = seg.reverse().slice(0, -1).concat(pts)
        else continue
        ws.push(w)
        left.splice(i, 1)
        grew = true
        break
      }
    }
    out.push({ wires: ws, points: pts, closed: ws.length > 1 && samePt(pts[0], pts[pts.length - 1], 1e-3) })
  }
  return out
}

function effectsNode(size: number, ratio: number, pose: ReturnType<typeof textPose>): Node {
  // EAGLE's size includes the pen; KiCad's does not.
  const thickness = Math.max(0.01, (size * ratio) / 100)
  const h = Math.max(0.05, size - thickness)
  const justify: Item[] = ["justify", pose.h === "center" ? null : pose.h, pose.v === "center" ? null : pose.v, pose.mirror ? "mirror" : null]
  return ["effects", ["font", ["size", round6(h), round6(h)], ["thickness", round6(thickness)]], justify.some((x, i) => i > 0 && x) ? justify : null]
}
