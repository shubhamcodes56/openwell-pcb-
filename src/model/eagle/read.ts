import { child, childrenOf, type XmlElement } from "./xml"

// EAGLE's XML (EAGLE 6 to 9, and Fusion Electronics, which writes the same format) read into typed
// objects: the layers, the libraries embedded in a board or schematic, and the board's or schematic's
// own content. The element and attribute names are those of EAGLE's DTD (`eagle.dtd`), the format's
// specification. Lengths are millimetres with y up, as the file has them; the writers flip y for KiCad.
// Nothing here decides what becomes of an object: the writers do, and say what they leave out.

/** An EAGLE rotation, `R90`, `MR180`, `SR45`: an angle in degrees counterclockwise, whether the object is mirrored (left to right, onto the other side for a part), and whether text may read upside down. */
export interface Rot {
  angle: number
  mirror: boolean
  spin: boolean
}

export const NO_ROT: Rot = { angle: 0, mirror: false, spin: false }

export function parseRot(s: string | undefined): Rot {
  if (!s) return NO_ROT
  const m = /^([MS]*)R(-?[\d.]+)$/i.exec(s.trim())
  if (!m) return NO_ROT
  const flags = m[1].toUpperCase()
  const angle = ((Number(m[2]) % 360) + 360) % 360
  return { angle: Number.isFinite(angle) ? angle : 0, mirror: flags.includes("M"), spin: flags.includes("S") }
}

export interface EWire {
  x1: number
  y1: number
  x2: number
  y2: number
  width: number
  layer: number
  /** Degrees of arc from the first point to the second, counterclockwise when positive; 0 for a straight wire. */
  curve: number
  cap: "round" | "flat"
  style: string
}

export interface ECircle {
  x: number
  y: number
  radius: number
  /** 0 is a filled disc. */
  width: number
  layer: number
}

export interface ERect {
  x1: number
  y1: number
  x2: number
  y2: number
  layer: number
  rot: Rot
}

export interface EVertex {
  x: number
  y: number
  /** Degrees of arc from this vertex to the next. */
  curve: number
}

export interface EPolygon {
  width: number
  layer: number
  vertices: EVertex[]
  pour: "solid" | "hatch" | "cutout"
  spacing: number | null
  isolate: number | null
  orphans: boolean
  thermals: boolean
  rank: number
}

export interface EText {
  x: number
  y: number
  size: number
  layer: number
  font: string
  ratio: number
  rot: Rot
  align: string
  text: string
}

export interface EHole {
  x: number
  y: number
  drill: number
}

export interface EPad {
  name: string
  x: number
  y: number
  drill: number
  /** 0 when the design rules give the size. */
  diameter: number
  shape: "square" | "round" | "octagon" | "long" | "offset"
  rot: Rot
  stop: boolean
  thermals: boolean
  first: boolean
}

export interface ESmd {
  name: string
  x: number
  y: number
  dx: number
  dy: number
  layer: number
  /** Percent: 100 makes the short sides fully round. */
  roundness: number
  rot: Rot
  stop: boolean
  thermals: boolean
  cream: boolean
}

export interface EPackage {
  name: string
  description: string
  wires: EWire[]
  circles: ECircle[]
  rects: ERect[]
  polygons: EPolygon[]
  texts: EText[]
  holes: EHole[]
  pads: EPad[]
  smds: ESmd[]
  dimensions: number
  frames: number
}

export interface EPin {
  name: string
  x: number
  y: number
  visible: "off" | "pad" | "pin" | "both"
  length: "point" | "short" | "middle" | "long"
  direction: string
  function: string
  rot: Rot
}

export interface ESymbol {
  name: string
  wires: EWire[]
  circles: ECircle[]
  rects: ERect[]
  polygons: EPolygon[]
  texts: EText[]
  pins: EPin[]
  frames: number
  dimensions: number
}

export interface EGate {
  name: string
  symbol: string
  x: number
  y: number
  addlevel: string
}

export interface EConnect {
  gate: string
  pin: string
  pads: string[]
}

export interface EAttr {
  name: string
  value: string | null
  x: number | null
  y: number | null
  size: number | null
  layer: number | null
  ratio: number | null
  font: string | null
  rot: Rot
  align: string | null
  display: "off" | "value" | "name" | "both"
  constant: boolean
}

export interface EDevice {
  name: string
  package: string | null
  connects: EConnect[]
  technologies: Map<string, EAttr[]>
}

export interface EDeviceset {
  name: string
  prefix: string
  uservalue: boolean
  description: string
  gates: EGate[]
  devices: EDevice[]
}

export interface ELibrary {
  name: string
  urn: string | null
  packages: Map<string, EPackage>
  symbols: Map<string, ESymbol>
  devicesets: Map<string, EDeviceset>
}

export interface EElement {
  name: string
  library: string
  libraryUrn: string | null
  package: string
  value: string
  x: number
  y: number
  locked: boolean
  populate: boolean
  smashed: boolean
  rot: Rot
  attrs: EAttr[]
}

export interface EVia {
  x: number
  y: number
  /** The first and last copper layer it reaches, by EAGLE's numbers (1 top, 16 bottom). */
  from: number
  to: number
  drill: number
  diameter: number
  shape: string
  alwaysStop: boolean
}

export interface EContact {
  element: string
  pad: string
}

export interface ESignal {
  name: string
  cls: number
  contacts: EContact[]
  wires: EWire[]
  vias: EVia[]
  polygons: EPolygon[]
}

export interface EPlain {
  wires: EWire[]
  circles: ECircle[]
  rects: ERect[]
  polygons: EPolygon[]
  texts: EText[]
  holes: EHole[]
  dimensions: number
  frames: number
}

export interface EClass {
  number: number
  name: string
  width: number
  drill: number
  clearances: { cls: number; value: number }[]
}

export interface EBoard {
  plain: EPlain
  libraries: ELibrary[]
  elements: EElement[]
  signals: ESignal[]
  /** The design rules' parameters by name, as written (`8mil`, `0.25`, `(1*16)`). */
  rules: Map<string, string>
  classes: EClass[]
  /** The board's own attributes (`REV`, `AUTHOR`), which a package or board text names as `>REV`. */
  attributes: Map<string, string>
  /** EAGLE 9's variants of the board, which the import does not carry. */
  variants: number
}

export interface EPinref {
  part: string
  gate: string
  pin: string
}

export interface ELabel {
  x: number
  y: number
  size: number
  layer: number
  ratio: number
  rot: Rot
  xref: boolean
}

export interface ESegment {
  pinrefs: EPinref[]
  portrefs: number
  wires: EWire[]
  junctions: { x: number; y: number }[]
  labels: ELabel[]
}

export interface ENet {
  name: string
  cls: number
  segments: ESegment[]
}

export interface EInstance {
  part: string
  gate: string
  x: number
  y: number
  smashed: boolean
  rot: Rot
  attrs: EAttr[]
}

export interface ESheet {
  description: string
  plain: EPlain
  instances: EInstance[]
  busses: { name: string; segments: ESegment[] }[]
  nets: ENet[]
  moduleinsts: number
}

export interface EPart {
  name: string
  library: string
  libraryUrn: string | null
  deviceset: string
  device: string
  technology: string
  /** The value: the current assembly variant's, when it sets one, else the part's own. */
  value: string | null
  attrs: EAttr[]
  variants: number
  /** Whether the current assembly variant fits the part (EAGLE's `populate`); a part with no variant of it is fitted. */
  populate: boolean
}

export interface ESchematic {
  libraries: ELibrary[]
  parts: EPart[]
  sheets: ESheet[]
  /** EAGLE 9's modules (design blocks used as hierarchy), counted: the import draws the sheets that use them as they are. */
  modules: number
  classes: EClass[]
  variants: number
}

export interface EagleDoc {
  version: string
  /** The layers the file defines, by number. */
  layers: Map<number, { name: string; active: boolean }>
  board: EBoard | null
  schematic: ESchematic | null
  /** The drawing is a library (`.lbr`), which has nothing to import as a design. */
  library: boolean
}

// ---------- values ----------

const num = (el: XmlElement, name: string, fallback = 0): number => {
  const v = el.attrs[name]
  if (v === undefined || v === "") return fallback
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}
const optNum = (el: XmlElement, name: string): number | null => {
  const v = el.attrs[name]
  if (v === undefined || v === "") return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}
const str = (el: XmlElement, name: string, fallback = ""): string => el.attrs[name] ?? fallback
const bool = (el: XmlElement, name: string, fallback: boolean): boolean => {
  const v = el.attrs[name]
  if (v === undefined) return fallback
  return v === "yes" || v === "true" || v === "1"
}

/** A length of the design rules: `8mil`, `0.2mm`, `0.01inch`, `100mic`, or a bare number of millimetres. */
export function parseLength(v: string | undefined): number | null {
  if (v === undefined) return null
  const m = /^\s*(-?[\d.]+(?:e-?\d+)?)\s*(mm|mil|mic|inch|in|um)?\s*$/i.exec(v)
  if (!m) return null
  const n = Number(m[1])
  if (!Number.isFinite(n)) return null
  switch ((m[2] ?? "mm").toLowerCase()) {
    case "mil":
      return n * 0.0254
    case "mic":
    case "um":
      return n / 1000
    case "inch":
    case "in":
      return n * 25.4
    default:
      return n
  }
}

// ---------- drawing objects ----------

function wire(el: XmlElement): EWire {
  return {
    x1: num(el, "x1"),
    y1: num(el, "y1"),
    x2: num(el, "x2"),
    y2: num(el, "y2"),
    width: num(el, "width"),
    layer: num(el, "layer"),
    curve: num(el, "curve"),
    cap: str(el, "cap") === "flat" ? "flat" : "round",
    style: str(el, "style", "continuous"),
  }
}

const circle = (el: XmlElement): ECircle => ({ x: num(el, "x"), y: num(el, "y"), radius: num(el, "radius"), width: num(el, "width"), layer: num(el, "layer") })
const rect = (el: XmlElement): ERect => ({ x1: num(el, "x1"), y1: num(el, "y1"), x2: num(el, "x2"), y2: num(el, "y2"), layer: num(el, "layer"), rot: parseRot(el.attrs.rot) })

function polygon(el: XmlElement): EPolygon {
  const pour = str(el, "pour", "solid")
  return {
    width: num(el, "width"),
    layer: num(el, "layer"),
    vertices: childrenOf(el, "vertex").map((v) => ({ x: num(v, "x"), y: num(v, "y"), curve: num(v, "curve") })),
    pour: pour === "hatch" || pour === "cutout" ? pour : "solid",
    spacing: optNum(el, "spacing"),
    isolate: optNum(el, "isolate"),
    orphans: bool(el, "orphans", false),
    thermals: bool(el, "thermals", true),
    rank: num(el, "rank", 0),
  }
}

function text(el: XmlElement): EText {
  return {
    x: num(el, "x"),
    y: num(el, "y"),
    size: num(el, "size", 1.27),
    layer: num(el, "layer"),
    font: str(el, "font", "proportional"),
    ratio: num(el, "ratio", 8),
    rot: parseRot(el.attrs.rot),
    align: str(el, "align", "bottom-left"),
    text: el.text,
  }
}

function attr(el: XmlElement): EAttr {
  const display = str(el, "display", "value")
  return {
    name: str(el, "name"),
    value: el.attrs.value ?? null,
    x: optNum(el, "x"),
    y: optNum(el, "y"),
    size: optNum(el, "size"),
    layer: optNum(el, "layer"),
    ratio: optNum(el, "ratio"),
    font: el.attrs.font ?? null,
    rot: parseRot(el.attrs.rot),
    align: el.attrs.align ?? null,
    display: display === "off" || display === "name" || display === "both" ? display : "value",
    constant: bool(el, "constant", false),
  }
}

function plain(el: XmlElement | undefined): EPlain {
  const out: EPlain = { wires: [], circles: [], rects: [], polygons: [], texts: [], holes: [], dimensions: 0, frames: 0 }
  for (const c of el?.children ?? []) {
    if (c.name === "wire") out.wires.push(wire(c))
    else if (c.name === "circle") out.circles.push(circle(c))
    else if (c.name === "rectangle") out.rects.push(rect(c))
    else if (c.name === "polygon") out.polygons.push(polygon(c))
    else if (c.name === "text") out.texts.push(text(c))
    else if (c.name === "hole") out.holes.push({ x: num(c, "x"), y: num(c, "y"), drill: num(c, "drill") })
    else if (c.name === "dimension") out.dimensions++
    else if (c.name === "frame") out.frames++
  }
  return out
}

// ---------- libraries ----------

function pkg(el: XmlElement): EPackage {
  const p = plain(el)
  const pads: EPad[] = []
  const smds: ESmd[] = []
  for (const c of el.children) {
    if (c.name === "pad") {
      const shape = str(c, "shape", "round")
      pads.push({
        name: str(c, "name"),
        x: num(c, "x"),
        y: num(c, "y"),
        drill: num(c, "drill"),
        diameter: num(c, "diameter"),
        shape: shape === "square" || shape === "octagon" || shape === "long" || shape === "offset" ? shape : "round",
        rot: parseRot(c.attrs.rot),
        stop: bool(c, "stop", true),
        thermals: bool(c, "thermals", true),
        first: bool(c, "first", false),
      })
    } else if (c.name === "smd") {
      smds.push({
        name: str(c, "name"),
        x: num(c, "x"),
        y: num(c, "y"),
        dx: num(c, "dx"),
        dy: num(c, "dy"),
        layer: num(c, "layer", 1),
        roundness: num(c, "roundness"),
        rot: parseRot(c.attrs.rot),
        stop: bool(c, "stop", true),
        thermals: bool(c, "thermals", true),
        cream: bool(c, "cream", true),
      })
    }
  }
  return { name: str(el, "name"), description: child(el, "description")?.text ?? "", ...p, pads, smds }
}

function symbol(el: XmlElement): ESymbol {
  const p = plain(el)
  const pins: EPin[] = childrenOf(el, "pin").map((c) => {
    const visible = str(c, "visible", "both")
    const length = str(c, "length", "long")
    return {
      name: str(c, "name"),
      x: num(c, "x"),
      y: num(c, "y"),
      visible: visible === "off" || visible === "pad" || visible === "pin" ? visible : "both",
      length: length === "point" || length === "short" || length === "middle" ? length : "long",
      direction: str(c, "direction", "io"),
      function: str(c, "function", "none"),
      rot: parseRot(c.attrs.rot),
    }
  })
  return { name: str(el, "name"), wires: p.wires, circles: p.circles, rects: p.rects, polygons: p.polygons, texts: p.texts, pins, frames: p.frames, dimensions: p.dimensions }
}

function deviceset(el: XmlElement): EDeviceset {
  return {
    name: str(el, "name"),
    prefix: str(el, "prefix"),
    uservalue: bool(el, "uservalue", false),
    description: child(el, "description")?.text ?? "",
    gates: childrenOf(child(el, "gates"), "gate").map((g) => ({ name: str(g, "name"), symbol: str(g, "symbol"), x: num(g, "x"), y: num(g, "y"), addlevel: str(g, "addlevel", "next") })),
    devices: childrenOf(child(el, "devices"), "device").map((d) => ({
      name: str(d, "name"),
      package: d.attrs.package ?? null,
      connects: childrenOf(child(d, "connects"), "connect").map((c) => ({ gate: str(c, "gate"), pin: str(c, "pin"), pads: str(c, "pad").split(/\s+/).filter(Boolean) })),
      technologies: new Map(childrenOf(child(d, "technologies"), "technology").map((t) => [str(t, "name"), childrenOf(t, "attribute").map(attr)] as const)),
    })),
  }
}

function library(el: XmlElement): ELibrary {
  return {
    name: str(el, "name"),
    urn: el.attrs.urn ?? null,
    packages: new Map(childrenOf(child(el, "packages"), "package").map((p) => [str(p, "name"), pkg(p)] as const)),
    symbols: new Map(childrenOf(child(el, "symbols"), "symbol").map((s) => [str(s, "name"), symbol(s)] as const)),
    devicesets: new Map(childrenOf(child(el, "devicesets"), "deviceset").map((d) => [str(d, "name"), deviceset(d)] as const)),
  }
}

/** The library a `.lbr` is (its `<drawing><library>`), or null when the drawing is a board or a schematic. */
export function readEagleLibrary(root: XmlElement): ELibrary | null {
  const el = child(child(root, "drawing"), "library")
  return el ? library(el) : null
}

/** The library an element or part names: by name and URN (EAGLE 9's managed libraries can hold two versions of one name), else by name alone. Names compare without case, as EAGLE does. */
export function findLibrary(libraries: ELibrary[], name: string, urn: string | null): ELibrary | undefined {
  const lower = name.toLowerCase()
  return libraries.find((l) => l.name.toLowerCase() === lower && (l.urn ?? null) === urn) ?? libraries.find((l) => l.name.toLowerCase() === lower)
}

/** A map entry by name without case, EAGLE's own rule for names. */
export function getNoCase<T>(map: Map<string, T>, name: string): T | undefined {
  const hit = map.get(name)
  if (hit !== undefined) return hit
  const lower = name.toLowerCase()
  for (const [k, v] of map) if (k.toLowerCase() === lower) return v
  return undefined
}

function classes(el: XmlElement | undefined): EClass[] {
  return childrenOf(el, "class").map((c) => ({
    number: num(c, "number"),
    name: str(c, "name"),
    width: num(c, "width"),
    drill: num(c, "drill"),
    clearances: childrenOf(c, "clearance").map((x) => ({ cls: num(x, "class"), value: num(x, "value") })),
  }))
}

// ---------- board ----------

function board(el: XmlElement): EBoard {
  const rules = new Map<string, string>()
  for (const p of childrenOf(child(el, "designrules"), "param")) rules.set(str(p, "name"), str(p, "value"))
  const elements = childrenOf(child(el, "elements"), "element").map(
    (e): EElement => ({
      name: str(e, "name"),
      library: str(e, "library"),
      libraryUrn: e.attrs.library_urn ?? null,
      package: str(e, "package"),
      value: str(e, "value"),
      x: num(e, "x"),
      y: num(e, "y"),
      locked: bool(e, "locked", false),
      populate: bool(e, "populate", true),
      smashed: bool(e, "smashed", false),
      rot: parseRot(e.attrs.rot),
      attrs: childrenOf(e, "attribute").map(attr),
    }),
  )
  const signals = childrenOf(child(el, "signals"), "signal").map((s): ESignal => {
    const out: ESignal = { name: str(s, "name"), cls: num(s, "class"), contacts: [], wires: [], vias: [], polygons: [] }
    for (const c of s.children) {
      if (c.name === "contactref") out.contacts.push({ element: str(c, "element"), pad: str(c, "pad") })
      else if (c.name === "wire") out.wires.push(wire(c))
      else if (c.name === "polygon") out.polygons.push(polygon(c))
      else if (c.name === "via") {
        const [a, b] = str(c, "extent", "1-16")
          .split("-")
          .map((x) => Number(x))
        out.vias.push({
          x: num(c, "x"),
          y: num(c, "y"),
          from: Number.isFinite(a) ? Math.min(a, b || a) : 1,
          to: Number.isFinite(b) ? Math.max(a, b) : 16,
          drill: num(c, "drill"),
          diameter: num(c, "diameter"),
          shape: str(c, "shape", "round"),
          alwaysStop: bool(c, "alwaysstop", false),
        })
      }
    }
    return out
  })
  return {
    plain: plain(child(el, "plain")),
    libraries: childrenOf(child(el, "libraries"), "library").map(library),
    elements,
    signals,
    rules,
    classes: classes(child(el, "classes")),
    attributes: new Map(childrenOf(child(el, "attributes"), "attribute").flatMap((a) => (a.attrs.value !== undefined ? [[str(a, "name").toUpperCase(), a.attrs.value] as const] : []))),
    variants: childrenOf(child(el, "variantdefs"), "variantdef").length,
  }
}

// ---------- schematic ----------

function segment(el: XmlElement): ESegment {
  const out: ESegment = { pinrefs: [], portrefs: 0, wires: [], junctions: [], labels: [] }
  for (const c of el.children) {
    if (c.name === "pinref") out.pinrefs.push({ part: str(c, "part"), gate: str(c, "gate"), pin: str(c, "pin") })
    else if (c.name === "portref") out.portrefs++
    else if (c.name === "wire") out.wires.push(wire(c))
    else if (c.name === "junction") out.junctions.push({ x: num(c, "x"), y: num(c, "y") })
    else if (c.name === "label") out.labels.push({ x: num(c, "x"), y: num(c, "y"), size: num(c, "size", 1.778), layer: num(c, "layer", 95), ratio: num(c, "ratio", 8), rot: parseRot(c.attrs.rot), xref: bool(c, "xref", false) })
  }
  return out
}

function sheet(el: XmlElement): ESheet {
  return {
    description: child(el, "description")?.text ?? "",
    plain: plain(child(el, "plain")),
    instances: childrenOf(child(el, "instances"), "instance").map((i) => ({
      part: str(i, "part"),
      gate: str(i, "gate"),
      x: num(i, "x"),
      y: num(i, "y"),
      smashed: bool(i, "smashed", false),
      rot: parseRot(i.attrs.rot),
      attrs: childrenOf(i, "attribute").map(attr),
    })),
    busses: childrenOf(child(el, "busses"), "bus").map((b) => ({ name: str(b, "name"), segments: childrenOf(b, "segment").map(segment) })),
    nets: childrenOf(child(el, "nets"), "net").map((n) => ({ name: str(n, "name"), cls: num(n, "class"), segments: childrenOf(n, "segment").map(segment) })),
    moduleinsts: childrenOf(child(el, "moduleinsts"), "moduleinst").length,
  }
}

function schematic(el: XmlElement): ESchematic {
  // The schematic is drawn as the assembly variant that was current, as the board's elements are (their `populate` and `value` are that variant's).
  const current = childrenOf(child(el, "variantdefs"), "variantdef").find((v) => bool(v, "current", false))?.attrs.name
  return {
    libraries: childrenOf(child(el, "libraries"), "library").map(library),
    parts: childrenOf(child(el, "parts"), "part").map((p) => {
      const variant = current === undefined ? undefined : childrenOf(p, "variant").find((v) => v.attrs.name === current)
      return {
        name: str(p, "name"),
        library: str(p, "library"),
        libraryUrn: p.attrs.library_urn ?? null,
        deviceset: str(p, "deviceset"),
        device: str(p, "device"),
        technology: str(p, "technology"),
        value: variant?.attrs.value ?? p.attrs.value ?? null,
        attrs: childrenOf(p, "attribute").map(attr),
        variants: childrenOf(p, "variant").length,
        populate: variant ? bool(variant, "populate", true) : true,
      }
    }),
    sheets: childrenOf(child(el, "sheets"), "sheet").map(sheet),
    modules: childrenOf(child(el, "modules"), "module").length,
    classes: classes(child(el, "classes")),
    variants: childrenOf(child(el, "variantdefs"), "variantdef").length,
  }
}

/** The document an `<eagle>` root element holds. */
export function readEagle(root: XmlElement): EagleDoc {
  const drawing = child(root, "drawing")
  const layers = new Map<number, { name: string; active: boolean }>()
  for (const l of childrenOf(child(drawing, "layers"), "layer")) layers.set(num(l, "number"), { name: str(l, "name"), active: bool(l, "active", true) })
  const b = child(drawing, "board")
  const s = child(drawing, "schematic")
  return { version: str(root, "version"), layers, board: b ? board(b) : null, schematic: s ? schematic(s) : null, library: !!child(drawing, "library") }
}
