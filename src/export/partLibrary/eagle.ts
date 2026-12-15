import type { PartIndexPart } from "@cherryblossom/api-contract"
import { pcbCourtyard, pcbPads, pcbSilk, type WorldPad } from "../../model/instances"
import { pinTypeOfKind } from "../../model/pinKinds"
import { samplePrimitive } from "../../model/primitiveGeometry"
import { arcCircle } from "../../model/shapes"
import { pinTexts, symbolOf, unitLetters } from "../../model/symbolDrawing"
import type { PinType, SymbolDef, SymbolPrimitive, TextAnchor, Vec2 } from "../../model/types"
import { pinLine } from "../altium/schDoc"
import { safeName, type OnePart } from "./project"

// An EAGLE library (`.lbr`, EAGLE 6 to 9's XML, which Fusion Electronics reads too) of one part: its package (the land pattern), a
// symbol for each unit, and a device set joining them, every pin to its pads. EAGLE has no exporter of the editor's to reuse, so this
// writes the part as the editor holds it, as the other writers read it (the symbol's drawing and pins as `symbolOf` gives them, the
// pads as `pcbPads` places them). The element and attribute names are those of EAGLE's DTD, as the importer (`model/eagle/read.ts`)
// reads them. EAGLE is in millimetres with y up, as the editor is; a schematic unit is 12.7 mm.

const MM = 12.7
/** EAGLE's pin lengths, in millimetres. */
const PIN_LENGTHS: [string, number][] = [
  ["point", 0],
  ["short", 2.54],
  ["middle", 5.08],
  ["long", 7.62],
]
const SYMBOL_LINE = 0.254
const SILK_LINE = 0.127
const COURTYARD_LINE = 0.05

const r4 = (n: number) => {
  const v = Math.round(n * 10000) / 10000
  return Object.is(v, -0) ? 0 : v
}
const mm = (units: number) => r4(units * MM)

/** XML's five characters, escaped. */
export const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;")

/** Attributes in order, the ones with no value left out. */
const attrs = (pairs: [string, string | number | null | undefined][]) =>
  pairs
    .filter((p): p is [string, string | number] => p[1] !== null && p[1] !== undefined)
    .map(([k, v]) => ` ${k}="${xml(String(v))}"`)
    .join("")
const el = (name: string, pairs: [string, string | number | null | undefined][]) => `<${name}${attrs(pairs)}/>`

/** A name as EAGLE keeps one: upper case, no blanks. */
const eagleName = (s: string, fallback: string) => safeName(s, fallback).toUpperCase()

/** A pin name as EAGLE writes it: KiCad's `~{RESET}` overbar as EAGLE's `!RESET!`, no blanks. */
function pinName(raw: string, number: string): string {
  const name = raw
    .replace(/~\{([^{}]*)\}/g, "!$1!")
    .replace(/[_^]\{([^{}]*)\}/g, "$1")
    .trim()
  return (!name || name === "~" ? number : name).replace(/\s+/g, "_")
}

/** EAGLE's direction of a pin of KiCad's or the editor's type. A pin of `sup` joins a net by its name, so no part's pin is one. */
function direction(type: PinType | undefined): string {
  switch (type) {
    case "input":
      return "in"
    case "output":
    case "power_out":
      return "out"
    case "passive":
      return "pas"
    case "power_in":
      return "pwr"
    case "tri_state":
      return "hiz"
    case "open_collector":
    case "open_emitter":
      return "oc"
    case "no_connect":
      return "nc"
    default:
      return "io"
  }
}

/** EAGLE's `align` of an editor text anchor. */
const ALIGN: Record<TextAnchor, string> = {
  middle: "center",
  center: "center",
  middle_top: "top-center",
  middle_bottom: "bottom-center",
  middle_left: "center-left",
  middle_right: "center-right",
  top_left: "top-left",
  top_right: "top-right",
  bottom_left: "bottom-left",
  bottom_right: "bottom-right",
}

/** A pin's rotation: EAGLE draws a pin from its point toward +x at R0, so a pin whose wire leaves to the left is R0. */
const PIN_ROT = { left: "R0", right: "R180", down: "R90", up: "R270" } as const

const rot = (angle: number) => {
  const a = ((Math.round(angle * 100) / 100) % 360 + 360) % 360
  return a ? `R${a}` : null
}

/** A drawn shape of a symbol as EAGLE's wires, circles and polygons on the Symbols layer (94). */
function shapeXml(p: Exclude<SymbolPrimitive, { type: "text" }>): string[] {
  const width = r4(Math.max(0.0254, ((p.type === "path" ? (p.width ?? p.look?.width) : p.look?.width) ?? SYMBOL_LINE / MM) * MM))
  // KiCad's background fill is a pale body behind the drawing: EAGLE has no such fill, and a solid polygon would hide the pins' names.
  const solid = p.fill && !p.look?.fillKind
  const wires = (pts: Vec2[]) => pts.slice(1).map((q, i) => el("wire", [["x1", mm(pts[i].x)], ["y1", mm(pts[i].y)], ["x2", mm(q.x)], ["y2", mm(q.y)], ["width", width], ["layer", 94]]))
  const polygon = (pts: Vec2[]) => `<polygon${attrs([["width", width], ["layer", 94]])}>${pts.map((q) => el("vertex", [["x", mm(q.x)], ["y", mm(q.y)]])).join("")}</polygon>`
  switch (p.type) {
    case "path":
      if (p.points.length < 2) return []
      return solid && p.points.length >= 3 ? [polygon(p.points)] : wires(p.points)
    case "circle":
      return [el("circle", [["x", mm(p.x)], ["y", mm(p.y)], ["radius", mm(p.radius)], ["width", solid ? 0 : width], ["layer", 94]])]
    case "arc": {
      const c = arcCircle(p.start, p.mid, p.end)
      if (!c) return wires([p.start, p.end])
      if (Math.abs(Math.abs(c.sweep) - 2 * Math.PI) < 1e-9) return [el("circle", [["x", mm(c.c.x)], ["y", mm(c.c.y)], ["radius", mm(c.r)], ["width", width], ["layer", 94]])]
      return [el("wire", [["x1", mm(p.start.x)], ["y1", mm(p.start.y)], ["x2", mm(p.end.x)], ["y2", mm(p.end.y)], ["width", width], ["layer", 94], ["curve", r4((c.sweep * 180) / Math.PI)]])]
    }
    case "bezier":
    case "ellipse": {
      const pts = samplePrimitive(p)
      const closed = p.type === "ellipse" && (p.from === undefined || p.to === undefined)
      if (closed && solid) return [polygon(pts)]
      return wires(closed && pts.length ? [...pts, pts[0]] : pts)
    }
  }
}

interface SymbolOut {
  /** The symbol's XML inside `<symbol>`: units drawn alike write the same, and share one symbol. */
  body: string
  /** Each EAGLE pin: its name, and the part's pin numbers it stands for (several, for pins KiCad stacks on one point). */
  pins: { name: string; numbers: string[]; hidden: boolean }[]
}

/** A unit's symbol: its drawing on layer 94, `>NAME` and `>VALUE`, and its pins, as EAGLE pins of EAGLE's lengths where every pin is one. */
function symbolXml(one: OnePart, symbol: SymbolDef, notes: Set<string>): SymbolOut {
  const part = one.part
  const kicad = !!symbol.pinLabels
  const lines = symbol.ports.map((port) => pinLine(symbol, port))
  const lengthOf = (i: number) => (lines[i] ? lines[i]!.length * MM : 0)
  const standard = (len: number) => PIN_LENGTHS.find(([, l]) => Math.abs(l - len) < 0.01)?.[0]
  // EAGLE draws a pin's line, name and number itself only at its own lengths: where any pin is another length, every pin is a point
  // and the symbol keeps its own lines and texts, so the symbol looks the same either way.
  const eagleDraws = symbol.ports.every((port, i) => port.hidden || (lines[i] && standard(lengthOf(i)) && standard(lengthOf(i)) !== "point"))
  if (!eagleDraws) notes.add("Pins that are not one of EAGLE's lengths (2.54, 5.08 or 7.62 mm) are points, with their lines and their names and numbers drawn as the symbol's own lines and texts.")
  const dropped = new Set(eagleDraws ? lines.flatMap((l) => (l ? [l.index] : [])) : [])

  const out: string[] = []
  let hasName = false
  let hasValue = false
  symbol.primitives.forEach((p, i) => {
    if (dropped.has(i)) return
    if (p.type !== "text") {
      out.push(...shapeXml(p))
      return
    }
    // The editor's own numbers of pins, which EAGLE draws itself when it draws the pins. Its names stay its own texts: the editor lays a
    // box's names out to fit it (across for the pins on top), where EAGLE would stand a top pin's name up into the names of the sides.
    if (eagleDraws && p.role === "pinNumber") return
    const text = p.role === "ref" ? ">NAME" : p.role === "value" ? ">VALUE" : p.text
    if (!text) return
    if (p.role === "ref") hasName = true
    if (p.role === "value") hasValue = true
    const layer = p.role === "ref" ? 95 : p.role === "value" ? 96 : 94
    out.push(`<text${attrs([["x", mm(p.x)], ["y", mm(p.y)], ["size", r4(Math.max(0.5, (p.size ?? 0.1) * MM))], ["layer", layer], ["align", ALIGN[p.anchor] === "bottom-left" ? null : ALIGN[p.anchor]], ["rot", rot(p.angle ?? 0)]])}>${xml(text)}</text>`)
  })
  // A KiCad symbol's pins, drawn by the pins where EAGLE does not draw them: their names and numbers as texts, where KiCad puts them.
  if (kicad && !eagleDraws) {
    for (const label of symbol.pinLabels ?? []) {
      for (const t of pinTexts(label, { rot: 0 }, symbol.pinNameOffset ?? 0.04)) {
        const text = t.number ? t.text : pinName(t.text, "").replace(/!/g, "")
        if (!text) continue
        out.push(`<text${attrs([["x", mm(t.x)], ["y", mm(t.y)], ["size", r4(Math.max(0.5, t.size * MM))], ["layer", 94], ["align", t.h === "left" ? "center-left" : t.h === "right" ? "center-right" : "center"], ["rot", t.angle ? "R90" : null]])}>${xml(text)}</text>`)
      }
    }
  }
  // A KiCad symbol places its designator and value as fields; the editor's draws them as texts. Either way EAGLE's `>NAME` and `>VALUE`.
  const b = symbol.bodyBounds ?? symbol.bounds
  const field = (name: "Reference" | "Value") => part.fieldPlaces?.[name]
  for (const [want, has, key, layer, fallback] of [
    [">NAME", hasName, "Reference", 95, { x: b.minX, y: b.maxY + 0.05 }],
    [">VALUE", hasValue, "Value", 96, { x: b.minX, y: b.minY - 0.15 }],
  ] as const) {
    if (has) continue
    const f = field(key)
    const at = f && !f.hidden ? { x: f.x, y: f.y } : fallback
    const align = f && !f.hidden ? (f.h === "left" ? "center-left" : f.h === "right" ? "center-right" : "center") : "bottom-left"
    out.push(`<text${attrs([["x", mm(at.x)], ["y", mm(at.y)], ["size", 1.778], ["layer", layer], ["align", align === "bottom-left" ? null : align], ["rot", f && !f.hidden && f.angle === 90 ? "R90" : null]])}>${xml(want)}</text>`)
  }

  // The pins. Pins stacked on one point under one name (KiCad's way of giving a pin several pads, an exposed pad under a ground) are one
  // EAGLE pin joined to all their pads, which is EAGLE's way. In order of place, so units drawn alike write the same symbol, and a name
  // each: an unnamed pin is EAGLE's `P$n`, and pins that share a name are told apart by EAGLE's `@n`, which it doesn't show.
  const defs = new Map(part.pins.map((p) => [p.number, p]))
  const labels = symbol.pinLabels ?? []
  interface Entry {
    raw: string
    numbers: string[]
    port: (typeof symbol.ports)[number]
    index: number
  }
  const entries: Entry[] = []
  symbol.ports.forEach((port, index) => {
    const def = defs.get(port.pin)
    const label = labels.find((l) => l.number === port.pin && Math.abs(l.x - port.x) < 1e-6 && Math.abs(l.y - port.y) < 1e-6)
    const raw = pinName(label ? label.name : def?.unnamed ? "" : (def?.name ?? port.pin), "")
    const stacked = raw ? entries.find((e) => e.raw === raw && Math.abs(e.port.x - port.x) < 1e-6 && Math.abs(e.port.y - port.y) < 1e-6) : undefined
    if (stacked) stacked.numbers.push(port.pin)
    else entries.push({ raw, numbers: [port.pin], port, index })
  })
  entries.sort((a, b) => a.port.x - b.port.x || b.port.y - a.port.y || a.raw.localeCompare(b.raw))
  const used = new Map<string, number>()
  let unnamed = 0
  const pins: SymbolOut["pins"] = []
  for (const { raw, numbers, port, index } of entries) {
    const def = defs.get(port.pin)
    const label = labels.find((l) => l.number === port.pin && Math.abs(l.x - port.x) < 1e-6 && Math.abs(l.y - port.y) < 1e-6)
    const base = raw || `P$${++unnamed}`
    const n = (used.get(base.toUpperCase()) ?? 0) + 1
    used.set(base.toUpperCase(), n)
    const name = n > 1 ? `${base}@${n}` : base
    const length = eagleDraws && !port.hidden ? standard(lengthOf(index))! : "point"
    // A KiCad symbol shows what it says it shows; the editor's draws its names as texts (above), so EAGLE shows only the number.
    const showName = kicad && !!label?.showName && !!raw
    const showNumber = kicad ? !!label?.showNumber : true
    const visible = port.hidden || length === "point" ? "off" : showName && showNumber ? "both" : showName ? "pin" : showNumber ? "pad" : "off"
    const type = port.type ?? def?.type ?? pinTypeOfKind(def?.kind)
    out.push(el("pin", [["name", name], ["x", mm(port.x)], ["y", mm(port.y)], ["visible", visible === "both" ? null : visible], ["length", length], ["direction", direction(type) === "io" ? null : direction(type)], ["rot", PIN_ROT[port.dir] === "R0" ? null : PIN_ROT[port.dir]]]))
    pins.push({ name, numbers, hidden: !!port.hidden })
  }
  return { body: out.join("\n"), pins }
}

/** A plated or bare pad of the package, or the note of what it can't be in EAGLE. */
function padXml(pad: WorldPad, name: string, notes: Set<string>): string {
  const x = r4(pad.x)
  const y = r4(pad.y)
  const o = pad.oriented
  const w = o?.width ?? pad.width
  const h = o?.height ?? pad.height
  const angle = o?.rot ?? 0
  if (pad.holeDiameter) {
    if (pad.slotLength) notes.add("EAGLE's pads have round drills: a slotted hole is drilled as its width, and the slot is drawn on the Milling layer (46) for the board house.")
    const square = pad.shape === "rect" && Math.abs(w - h) < 0.01
    const round = pad.shape === "circle" || (pad.shape === "pill" && Math.abs(w - h) < 0.01)
    const long = pad.shape === "pill" && Math.abs(Math.max(w, h) - 2 * Math.min(w, h)) < 0.05
    if (!square && !round && !long) notes.add("EAGLE's through-hole pads are round, square, octagonal or oblong (twice as long as wide): a pad of another shape or size is the largest of those that fits in it.")
    const shape = square ? "square" : long ? "long" : pad.shape === "rect" ? "square" : "round"
    const diameter = r4(Math.min(w, h))
    // An oblong pad runs along x at R0.
    const turn = long && h > w ? angle + 90 : angle
    return el("pad", [["name", name], ["x", x], ["y", y], ["drill", r4(pad.holeDiameter)], ["diameter", diameter], ["shape", shape === "round" ? null : shape], ["rot", rot(turn)]])
  }
  if (pad.shape === "polygon" && pad.points?.length) {
    // A pad of any shape is a small pad with its copper as a polygon over it, which is how EAGLE's own libraries draw one.
    notes.add("A pad of its own shape is a small SMD pad with the shape as a copper polygon over it, as EAGLE libraries draw one.")
    const xs = pad.points.map((q) => q.x)
    const ys = pad.points.map((q) => q.y)
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2
    const cy = (Math.min(...ys) + Math.max(...ys)) / 2
    const side = r4(Math.max(0.1, Math.min(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) / 3))
    return [
      el("smd", [["name", name], ["x", r4(cx)], ["y", r4(cy)], ["dx", side], ["dy", side], ["layer", 1]]),
      `<polygon width="0.0254" layer="1">${pad.points.map((q) => el("vertex", [["x", r4(q.x)], ["y", r4(q.y)]])).join("")}</polygon>`,
    ].join("\n")
  }
  const roundness = pad.shape === "circle" || pad.shape === "pill" ? 100 : pad.corner || o?.corner ? Math.min(100, Math.round((((o?.corner ?? pad.corner) ?? 0) * 2 * 100) / Math.min(w, h))) : 0
  return el("smd", [["name", name], ["x", x], ["y", y], ["dx", r4(w)], ["dy", r4(h)], ["layer", 1], ["roundness", roundness || null], ["rot", rot(angle)]])
}

/** The package: its pads (named by their numbers, `2_2` for the second pad of a number), silkscreen, courtyard, `>NAME` and `>VALUE`. */
function packageXml(one: OnePart, name: string, notes: Set<string>): { xml: string; padNames: Map<string, string[]> } {
  const out: string[] = []
  const padNames = new Map<string, string[]>()
  const used = new Map<string, number>()
  let mechanical = 0
  for (const pad of pcbPads(one.component)) {
    if (pad.plated === false) {
      out.push(el("hole", [["x", r4(pad.x)], ["y", r4(pad.y)], ["drill", r4(pad.holeDiameter ?? pad.width)]]))
      if (pad.slotLength) notes.add("A slotted bare hole is drilled as its width; draw the slot on the Milling layer if the board needs it.")
      continue
    }
    const number = pad.padNumber ?? pad.pin ?? ""
    const base = (number || `P$${++mechanical}`).replace(/\s+/g, "_")
    const n = (used.get(base.toUpperCase()) ?? 0) + 1
    used.set(base.toUpperCase(), n)
    const padName = n > 1 ? `${base}_${n}` : base
    out.push(padXml(pad, padName, notes))
    if (pad.pin) padNames.set(pad.pin, [...(padNames.get(pad.pin) ?? []), padName])
    if (pad.slotLength && pad.holeDiameter) {
      // The slot on the Milling layer, so the board house mills what the drill doesn't.
      const along = (pad.slotAxis ?? (pad.width >= pad.height ? 0 : 90)) * (Math.PI / 180)
      const half = (pad.slotLength - pad.holeDiameter) / 2
      const d = { x: Math.cos(along) * half, y: Math.sin(along) * half }
      out.push(el("wire", [["x1", r4(pad.x - d.x)], ["y1", r4(pad.y - d.y)], ["x2", r4(pad.x + d.x)], ["y2", r4(pad.y + d.y)], ["width", r4(pad.holeDiameter)], ["layer", 46]]))
    }
  }
  for (const path of pcbSilk(one.component)) {
    for (let i = 1; i < path.length; i++) {
      const [a, b] = [path[i - 1], path[i]]
      if (Math.hypot(b.x - a.x, b.y - a.y) < 1e-4) continue
      out.push(el("wire", [["x1", r4(a.x)], ["y1", r4(a.y)], ["x2", r4(b.x)], ["y2", r4(b.y)], ["width", SILK_LINE], ["layer", 21]]))
    }
  }
  const c = pcbCourtyard(one.component)
  if (c) {
    const corners = [
      { x: c.minX, y: c.minY },
      { x: c.maxX, y: c.minY },
      { x: c.maxX, y: c.maxY },
      { x: c.minX, y: c.maxY },
    ]
    corners.forEach((p, i) => {
      const q = corners[(i + 1) % 4]
      out.push(el("wire", [["x1", r4(p.x)], ["y1", r4(p.y)], ["x2", r4(q.x)], ["y2", r4(q.y)], ["width", COURTYARD_LINE], ["layer", 39]]))
    })
    out.push(`<text x="${r4(c.minX)}" y="${r4(c.maxY + 0.3)}" size="1" layer="25">&gt;NAME</text>`)
    out.push(`<text x="${r4(c.minX)}" y="${r4(c.minY - 0.3)}" size="1" layer="27" align="top-left">&gt;VALUE</text>`)
  }
  return { xml: `<package name="${xml(name)}">\n<description>${xml(`${one.land.name}: ${pcbPads(one.component).length} pads`)}</description>\n${out.join("\n")}\n</package>`, padNames }
}

/** EAGLE's layers, as a new library has them. */
const LAYERS: [number, string, number, number][] = [
  [1, "Top", 4, 1], [16, "Bottom", 1, 1], [17, "Pads", 2, 1], [18, "Vias", 2, 1], [19, "Unrouted", 6, 1], [20, "Dimension", 15, 1],
  [21, "tPlace", 7, 1], [22, "bPlace", 7, 1], [23, "tOrigins", 15, 1], [24, "bOrigins", 15, 1], [25, "tNames", 7, 1], [26, "bNames", 7, 1],
  [27, "tValues", 7, 1], [28, "bValues", 7, 1], [29, "tStop", 7, 3], [30, "bStop", 7, 6], [31, "tCream", 7, 4], [32, "bCream", 7, 5],
  [33, "tFinish", 6, 3], [34, "bFinish", 6, 6], [35, "tGlue", 7, 4], [36, "bGlue", 7, 5], [37, "tTest", 7, 1], [38, "bTest", 7, 1],
  [39, "tKeepout", 4, 11], [40, "bKeepout", 1, 11], [41, "tRestrict", 4, 10], [42, "bRestrict", 1, 10], [43, "vRestrict", 2, 10],
  [44, "Drills", 7, 1], [45, "Holes", 7, 1], [46, "Milling", 3, 1], [47, "Measures", 7, 1], [48, "Document", 7, 1], [49, "Reference", 7, 1],
  [51, "tDocu", 7, 1], [52, "bDocu", 7, 1], [90, "Modules", 5, 1], [91, "Nets", 2, 1], [92, "Busses", 1, 1], [93, "Pins", 2, 1],
  [94, "Symbols", 4, 1], [95, "Names", 7, 1], [96, "Values", 7, 1], [97, "Info", 7, 1], [98, "Guide", 6, 1],
]

export interface EagleLibrary {
  text: string
  notes: string[]
  /** The device set's name, which the part is placed by in EAGLE. */
  device: string
}

/** The part as an EAGLE library. `description` is the library's own, which EAGLE shows when it is opened (the source and the licence). */
export function eagleLibrary(one: OnePart, part: PartIndexPart, description: string): EagleLibrary {
  const notes = new Set<string>()
  const device = eagleName(part.mpn, "PART")
  const pkgName = eagleName(one.land.name, "PACKAGE")
  const pkg = packageXml(one, pkgName, notes)

  // A symbol per unit; units drawn alike (an op-amp's A and B) share one, as EAGLE's own libraries do.
  const count = one.units.length
  const symbols = new Map<string, string>()
  const gates: { name: string; symbol: string; x: number; addlevel: string | null; pins: SymbolOut["pins"] }[] = []
  let x = 0
  for (const c of one.units) {
    const unit = c.unit ?? 1
    const symbol = symbolOf(one.part, c)
    const s = symbolXml(one, symbol, notes)
    const gate = count > 1 ? one.part.units?.unitNames?.[unit]?.trim().replace(/\s+/g, "_") || unitLetters(unit) : "G$1"
    let name = [...symbols].find(([, body]) => body === s.body)?.[0]
    if (!name) {
      name = count > 1 ? `${device}_${eagleName(gate, String(unit))}` : device
      symbols.set(name, s.body)
    }
    // A unit of supply pins (an op-amp's V+ and V-, with its exposed pad) is placed when asked for, as EAGLE's own libraries have it.
    const kindOf = (p: (typeof symbol.ports)[number]) => p.type ?? pinTypeOfKind(one.part.pins.find((q) => q.number === p.pin)?.kind)
    const power = symbol.ports.some((p) => kindOf(p) === "power_in" || kindOf(p) === "power_out") && symbol.ports.every((p) => ["power_in", "power_out", "passive", "no_connect"].includes(kindOf(p) ?? ""))
    gates.push({ name: gate, symbol: name, x, addlevel: count > 1 && power ? "request" : null, pins: s.pins })
    const b = symbol.bounds
    x = r4(x + Math.ceil(((b.maxX - b.minX) * MM + 10.16) / 2.54) * 2.54)
  }

  // Every pin to its pads; a pad can belong to one pin only.
  const taken = new Set<string>()
  const connects: string[] = []
  const lonely: string[] = []
  for (const g of gates) {
    for (const pin of g.pins) {
      const pads = pin.numbers.flatMap((n) => pkg.padNames.get(n) ?? []).filter((p) => !taken.has(p))
      if (!pads.length) {
        lonely.push(...pin.numbers)
        continue
      }
      pads.forEach((p) => taken.add(p))
      connects.push(el("connect", [["gate", g.name], ["pin", pin.name], ["pad", pads.join(" ")]]))
    }
  }
  if (lonely.length) notes.add(`Pins with no pad of their own on the land pattern are left unconnected in the device: ${[...new Set(lonely)].join(", ")}.`)

  const attributes: [string, string | null][] = [
    ["MPN", part.mpn],
    ["MANUFACTURER", part.manufacturer],
    ["LCSC", part.lcsc],
    ["DATASHEET", part.datasheet],
  ]
  const technology = `<technology name="">${attributes
    .filter((a): a is [string, string] => !!a[1])
    .map(([k, v]) => el("attribute", [["name", k], ["value", v]]))
    .join("")}</technology>`
  const deviceset = [
    `<deviceset${attrs([["name", device], ["prefix", one.spec.refPrefix || "U"]])}>`,
    `<description>${xml(`<b>${part.mpn}</b>${part.description ? `<p>${part.description}</p>` : ""}${part.datasheet ? `<p><a href="${part.datasheet}">Datasheet</a></p>` : ""}`)}</description>`,
    `<gates>${gates.map((g) => el("gate", [["name", g.name], ["symbol", g.symbol], ["x", g.x], ["y", 0], ["addlevel", g.addlevel]])).join("")}</gates>`,
    `<devices><device name="" package="${xml(pkgName)}"><connects>${connects.join("")}</connects><technologies>${technology}</technologies></device></devices>`,
    `</deviceset>`,
  ].join("\n")

  const text = [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<!DOCTYPE eagle SYSTEM "eagle.dtd">`,
    `<eagle version="9.6.2">`,
    `<drawing>`,
    `<settings><setting alwaysvectorfont="no"/><setting verticaltext="up"/></settings>`,
    `<grid distance="0.1" unitdist="inch" unit="inch" style="lines" multiple="1" display="no" altdistance="0.01" altunitdist="inch" altunit="inch"/>`,
    `<layers>`,
    ...LAYERS.map(([n, name, color, fill]) => `<layer number="${n}" name="${name}" color="${color}" fill="${fill}" visible="yes" active="yes"/>`),
    `</layers>`,
    `<library>`,
    `<description>${xml(description)}</description>`,
    `<packages>\n${pkg.xml}\n</packages>`,
    `<symbols>\n${[...symbols].map(([name, body]) => `<symbol name="${xml(name)}">\n${body}\n</symbol>`).join("\n")}\n</symbols>`,
    `<devicesets>\n${deviceset}\n</devicesets>`,
    `</library>`,
    `</drawing>`,
    `</eagle>`,
    ``,
  ].join("\n")
  return { text, notes: [...notes], device }
}
