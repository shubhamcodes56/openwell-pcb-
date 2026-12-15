import { AltiumFormatError, Cursor, propRecords, Props, units, wideStrings } from "./records"

// A `.PcbDoc` read into plain data: a storage per kind of object (`Board6`, `Nets6`, `Pads6`...), each a `Header` (its count) and a `Data` stream.
// The board, nets, classes, components, polygons, rules and dimensions are property lists; pads, vias, tracks, arcs, fills, texts, regions and
// component bodies are binary records of a type byte and length-prefixed subrecords. The layouts are those KiCad's Altium importer reads
// (`pcbnew/pcb_io/altium/altium_parser_pcb.cpp`) and the export writes (`export/altium/pcbDoc.ts`): a pad of 110 to 120 bytes (Altium 13 and 14) or 202
// and more (later), its size-and-shape block, and the newer layer words (`V7`) of the newest files.
//
// Everything here is in millimetres in Altium's own frame (y up, the coordinates Altium stores, its origin not taken off): the board writer
// (`board.ts`) turns it into KiCad's.

/** Altium's layer numbers (the V6 ones every record has). */
export const LAYER = {
  top: 1,
  bottom: 32,
  topOverlay: 33,
  bottomOverlay: 34,
  topPaste: 35,
  bottomPaste: 36,
  topSolder: 37,
  bottomSolder: 38,
  plane1: 39,
  plane16: 54,
  drillGuide: 55,
  keepOut: 56,
  mech1: 57,
  mech16: 72,
  drillDrawing: 73,
  multi: 74,
} as const

/** No net, no component, no polygon: Altium's 0xffff. */
export const NONE = 0xffff
/** The polygon index of a track that belongs to the board itself (an old outline), not to a pour. */
export const POLYGON_BOARD = 0xfffe

export const isCopper = (layer: number) => layer >= LAYER.top && layer <= LAYER.bottom
export const isPlane = (layer: number) => layer >= LAYER.plane1 && layer <= LAYER.plane16

/** A layer of a newer file (`LAYER_V7`, `V7_LAYER`) as the V6 number the rest uses: mechanical 17 and up keep their V7 number. */
export function v7Layer(v6: number, v7: number | undefined): number {
  if (v7 === undefined || v7 === 0) return v6
  if (v7 >= 0x01020011 && v7 <= 0x0102ffff) return v7
  return v6
}

/** A layer's name in a property list (`TOP`, `MID3`, `PLANE2`, `MECHANICAL13`, `MULTILAYER`) as its number; mechanical 17 and up as their V7 number. */
export function layerFromName(name: string): number {
  const n = name.trim().toUpperCase()
  if (n === "TOP") return LAYER.top
  if (n === "BOTTOM") return LAYER.bottom
  const mid = /^MID(\d+)$/.exec(n)
  if (mid) return 1 + Number(mid[1])
  const plane = /^PLANE(\d+)$/.exec(n)
  if (plane) return LAYER.plane1 - 1 + Number(plane[1])
  const mech = /^MECHANICAL(\d+)$/.exec(n)
  if (mech) return Number(mech[1]) <= 16 ? LAYER.mech1 - 1 + Number(mech[1]) : 0x01020000 + Number(mech[1])
  const fixed: Record<string, number> = {
    TOPOVERLAY: 33,
    BOTTOMOVERLAY: 34,
    TOPPASTE: 35,
    BOTTOMPASTE: 36,
    TOPSOLDER: 37,
    BOTTOMSOLDER: 38,
    DRILLGUIDE: 55,
    KEEPOUT: 56,
    DRILLDRAWING: 73,
    MULTILAYER: 74,
  }
  return fixed[n] ?? 0
}

export interface Vec {
  x: number
  y: number
}

/** A vertex of an outline (`Board6`, `Polygons6`, a shape-based region): a point, or an arc about `center` from `start` to `end` degrees, counter-clockwise. */
export interface Vertex {
  x: number
  y: number
  arc: boolean
  center: Vec
  radius: number
  start: number
  end: number
}

export interface StackLayer {
  /** Altium's layer number. */
  id: number
  name: string
  next: number
  prev: number
  copperThickness: number
  dielectricThickness: number
  dielectricConstant: number
  dielectricMaterial: string
  mechEnabled: boolean
  mechKind: string
}

export interface AltiumBoardSettings {
  origin: Vec
  vertices: Vertex[]
  layers: Map<number, StackLayer>
  /** The copper layers top to bottom, by following `next` from the top layer, as Altium stacks them (inner planes included). */
  copper: number[]
  /** The net named for each inner plane (`PLANE1NETNAME`), when it names one. */
  planeNets: Map<number, string>
  props: Props
}

export interface AltiumClass {
  name: string
  /** 0 nets, 1 source schematic, 3 pads, 4 layers, 6 differential pairs, 7 polygons... */
  kind: number
  members: string[]
}

export interface AltiumComponent {
  layer: number
  x: number
  y: number
  rotation: number
  locked: boolean
  nameOn: boolean
  commentOn: boolean
  designator: string
  pattern: string
  footprintLibrary: string
  libReference: string
  description: string
  uniqueId: string
  hierarchicalPath: string
  height: number
  /** Every property of the record, for what the converter reads beside these. */
  props: Props
}

/** A pad's shape on one layer: 1 round (a pill when its sides differ), 2 rectangle, 3 octagon; `round` is a rounded rectangle's corner as a percent of half its shorter side. */
export interface PadShape {
  w: number
  h: number
  shape: number
  round?: number
  /** The copper's offset from the hole (Altium's hole offset). */
  offset: Vec
}

export interface AltiumPad {
  name: string
  layer: number
  net: number
  component: number
  x: number
  y: number
  top: PadShape
  mid: PadShape
  bottom: PadShape
  /** Mid-layers 2 to 30 when the pad has a full stack: inner[0] is mid-layer 2. */
  inner: PadShape[] | null
  hole: number
  /** 0 round, 1 square, 2 slot. */
  holeShape: number
  slotLength: number
  slotRotation: number
  rotation: number
  plated: boolean
  /** 0 simple, 1 top-middle-bottom, 2 full stack. */
  mode: number
  tentTop: boolean
  tentBottom: boolean
  pasteMode: number
  pasteManual: number
  maskMode: number
  maskManual: number
  dieLength: number
  recordLength: number
}

export interface AltiumVia {
  net: number
  component: number
  x: number
  y: number
  diameter: number
  hole: number
  from: number
  to: number
  tentTop: boolean
  tentBottom: boolean
  mode: number
  /** The land on each of the 32 copper layers of a via with a stack. */
  diameters: number[] | null
  maskManual: boolean
  maskFromHole: boolean
  maskFront: number
  maskBack: number
}

export interface AltiumTrack {
  layer: number
  net: number
  polygon: number
  component: number
  keepout: boolean
  keepoutRestrictions: number
  polygonOutline: boolean
  a: Vec
  b: Vec
  width: number
}

export interface AltiumArc {
  layer: number
  net: number
  polygon: number
  component: number
  keepout: boolean
  keepoutRestrictions: number
  polygonOutline: boolean
  center: Vec
  radius: number
  start: number
  end: number
  width: number
}

export interface AltiumFill {
  layer: number
  net: number
  component: number
  keepout: boolean
  keepoutRestrictions: number
  a: Vec
  b: Vec
  rotation: number
}

export interface AltiumText {
  layer: number
  component: number
  x: number
  y: number
  height: number
  rotation: number
  mirrored: boolean
  strokeWidth: number
  comment: boolean
  designator: boolean
  /** 0 stroke, 1 TrueType, 2 barcode. */
  fontType: number
  bold: boolean
  italic: boolean
  fontName: string
  inverted: boolean
  frame: boolean
  frameWidth: number
  frameHeight: number
  /** A frame's margin between its edge and its text. */
  margin: number
  /** Altium's justification (1 left top ... 9 right bottom) when the record says it holds. */
  justification: number | null
  text: string
}

export interface AltiumRegion {
  layer: number
  net: number
  polygon: number
  component: number
  keepout: boolean
  /** 0 copper, 1 polygon cutout, 2 dashed outline, 4 cavity; a board cutout is a copper kind with `boardCutout`. */
  kind: number
  boardCutout: boolean
  keepoutRestrictions: number
  outline: Vertex[]
  holes: Vec[][]
  props: Props
}

export interface AltiumPolygon {
  layer: number
  net: number
  locked: boolean
  pourIndex: number
  hatchStyle: string
  trackWidth: number
  gridSize: number
  vertices: Vertex[]
  props: Props
}

export interface AltiumRule {
  kind: string
  name: string
  priority: number
  enabled: boolean
  scope1: string
  scope2: string
  props: Props
}

export interface AltiumBody {
  component: number
  layer: number
  modelId: string
  modelName: string
  embedded: boolean
  props: Props
}

export interface AltiumDimension {
  layer: number
  kind: number
  props: Props
}

export interface AltiumModel {
  id: string
  name: string
  embedded: boolean
  props: Props
}

export interface AltiumPcb {
  board: AltiumBoardSettings
  nets: string[]
  classes: AltiumClass[]
  components: AltiumComponent[]
  pads: AltiumPad[]
  vias: AltiumVia[]
  tracks: AltiumTrack[]
  arcs: AltiumArc[]
  fills: AltiumFill[]
  texts: AltiumText[]
  /** `Regions6`: a pour's copper, in older files also regions of their own. */
  regions: AltiumRegion[]
  /** `ShapeBasedRegions6`: regions of their own (copper, cutouts, keep-outs), with arcs in their outlines. */
  shapeRegions: AltiumRegion[]
  polygons: AltiumPolygon[]
  rules: AltiumRule[]
  bodies: AltiumBody[]
  dimensions: AltiumDimension[]
  models: AltiumModel[]
  /** The newest Altium release whose features the file records (`FileVersionInfo`), as Altium names it ("Release 23.6", "Summer 09"). */
  release: string | null
  /** Storages the converter does not read that hold something, by name and count. */
  unread: { name: string; count: number }[]
}

const toVertexList = (p: Props): Vertex[] => {
  const out: Vertex[] = []
  for (let i = 0; p.has(`VX${i}`) && p.has(`VY${i}`); i++) {
    out.push({
      x: p.mm(`VX${i}`),
      y: p.mm(`VY${i}`),
      arc: p.int(`KIND${i}`) !== 0,
      center: { x: p.mm(`CX${i}`), y: p.mm(`CY${i}`) },
      radius: p.mm(`R${i}`),
      start: p.num(`SA${i}`),
      end: p.num(`EA${i}`),
    })
  }
  return out
}

function readBoard(p: Props): AltiumBoardSettings {
  const layers = new Map<number, StackLayer>()
  const layer = (prefix: string, id: number): StackLayer => ({
    id: p.int(`${prefix}LAYERID`, id),
    name: p.str(`${prefix}NAME`),
    next: p.int(`${prefix}NEXT`),
    prev: p.int(`${prefix}PREV`),
    copperThickness: p.mm(`${prefix}COPTHICK`, 0.03556),
    dielectricThickness: p.mm(`${prefix}DIELHEIGHT`, 1.524),
    dielectricConstant: p.num(`${prefix}DIELCONST`),
    dielectricMaterial: p.str(`${prefix}DIELMATERIAL`, "FR-4"),
    mechEnabled: !p.str(`${prefix}MECHENABLED`).toUpperCase().includes("FALSE"),
    mechKind: p.str(`${prefix}MECHKIND`),
  })
  for (let i = 1; p.has(`LAYER${i}NAME`); i++) layers.set(i, layer(`LAYER${i}`, i))
  // The newest files list the mechanical layers past 16 as LAYERV7_n with their V7 number.
  for (let i = 0; p.has(`LAYERV7_${i}NAME`); i++) {
    const l = layer(`LAYERV7_${i}`, 0)
    if (l.id) layers.set(l.id, l)
  }
  // The copper stack: from the top layer along `next` until the bottom, as KiCad's reader follows it.
  const copper: number[] = []
  const seen = new Set<number>()
  for (let id: number = LAYER.top; id !== 0 && !seen.has(id); id = layers.get(id)?.next ?? 0) {
    seen.add(id)
    copper.push(id)
    if (id === LAYER.bottom) break
  }
  if (copper[copper.length - 1] !== LAYER.bottom) {
    if (!copper.includes(LAYER.bottom)) copper.push(LAYER.bottom)
  }
  const planeNets = new Map<number, string>()
  for (let i = 1; i <= 16; i++) {
    const net = p.str(`PLANE${i}NETNAME`)
    if (net && net !== "(No Net)" && net !== "(Multiple Nets)") planeNets.set(LAYER.plane1 - 1 + i, net)
  }
  return { origin: { x: p.mm("ORIGINX"), y: p.mm("ORIGINY") }, vertices: toVertexList(p), layers, copper, planeNets, props: p }
}

/** The records of a binary stream: a type byte, then `subs` length-prefixed subrecords each. */
function binary(data: Uint8Array | undefined, what: string, type: number, read: (subs: Cursor[], c: Cursor) => void, subs: number) {
  if (!data) return
  const c = new Cursor(data, what)
  while (c.left > 0) {
    const t = c.u8()
    if (t !== type) throw new AltiumFormatError(`${what} has a record of type ${t}`)
    const blocks: Cursor[] = []
    for (let i = 0; i < subs; i++) blocks.push(c.block(what))
    read(blocks, c)
  }
}

const pos = (c: Cursor): Vec => ({ x: units(c.i32()), y: units(c.i32()) })

function readPad(subs: Cursor[]): AltiumPad {
  const name = subs[0].left ? subs[0].pascal() : ""
  const r = subs[4]
  const length = r.bytes.length
  if (length < 110) throw new AltiumFormatError(`Pads6 has a pad record of ${length} bytes`)
  const layer = r.u8()
  const flags1 = r.u8()
  r.u8()
  const net = r.u16()
  r.skip(2)
  const component = r.u16()
  r.skip(4)
  const at = pos(r)
  const size = () => ({ w: units(r.i32()), h: units(r.i32()) })
  const ts = size()
  const ms = size()
  const bs = size()
  const hole = units(r.i32())
  const tShape = r.u8()
  const mShape = r.u8()
  const bShape = r.u8()
  const rotation = r.f64()
  const plated = r.u8() !== 0
  r.skip(1)
  const mode = r.u8()
  r.skip(23)
  const pasteManual = units(r.i32())
  const maskManual = units(r.i32())
  r.skip(7)
  const pasteMode = r.u8()
  const maskMode = r.u8()
  r.skip(3)
  let dieLength = 0
  if (length >= 202) {
    // 106: the hole's rotation (8), 114: the layers a pad spans (4), then 40 bytes nobody has named, the pad-to-die length.
    r.skip(8 + 4 + 40)
    dieLength = units(r.i32())
  }
  const zero: Vec = { x: 0, y: 0 }
  const pad: AltiumPad = {
    name,
    layer,
    net,
    component,
    x: at.x,
    y: at.y,
    top: { ...ts, shape: tShape, offset: zero },
    mid: { ...ms, shape: mShape, offset: zero },
    bottom: { ...bs, shape: bShape, offset: zero },
    inner: null,
    hole,
    holeShape: 0,
    slotLength: 0,
    slotRotation: 0,
    rotation,
    plated,
    mode,
    tentTop: (flags1 & 0x20) !== 0,
    tentBottom: (flags1 & 0x40) !== 0,
    pasteMode,
    pasteManual,
    maskMode,
    maskManual,
    dieLength,
    recordLength: length,
  }
  // The size and shape block: 29 inner sizes and shapes, the hole's shape and slot, 32 hole offsets, and 32 alternative shapes and corner radii
  // (top, mid-layers 1 to 30, bottom).
  const s = subs[5]
  if (s.bytes.length >= 596) {
    const ws = Array.from({ length: 29 }, () => units(s.i32()))
    const hs = Array.from({ length: 29 }, () => units(s.i32()))
    const shapes = Array.from({ length: 29 }, () => s.u8())
    s.skip(1)
    pad.holeShape = s.u8()
    pad.slotLength = units(s.i32())
    pad.slotRotation = s.f64()
    const ox = Array.from({ length: 32 }, () => units(s.i32()))
    const oy = Array.from({ length: 32 }, () => units(s.i32()))
    s.skip(1)
    const alt = Array.from({ length: 32 }, () => s.u8())
    const corner = Array.from({ length: 32 }, () => s.u8())
    const finish = (shape: PadShape, i: number): PadShape => ({ ...shape, offset: { x: ox[i], y: oy[i] }, ...(alt[i] === 9 && shape.shape === 1 ? { round: corner[i] } : {}) })
    pad.top = finish(pad.top, 0)
    pad.mid = finish(pad.mid, 1)
    pad.bottom = finish(pad.bottom, 31)
    if (mode === 2) pad.inner = ws.map((w, i) => finish({ w, h: hs[i], shape: shapes[i], offset: zero }, i + 2))
  }
  return pad
}

function readVia(subs: Cursor[]): AltiumVia {
  const r = subs[0]
  const length = r.bytes.length
  r.skip(1)
  const flags1 = r.u8()
  r.u8()
  const net = r.u16()
  r.skip(2)
  const component = r.u16()
  r.skip(4)
  const at = pos(r)
  const diameter = units(r.i32())
  const hole = units(r.i32())
  const from = r.u8()
  const to = r.u8()
  const via: AltiumVia = {
    net,
    component,
    x: at.x,
    y: at.y,
    diameter,
    hole,
    from,
    to,
    tentTop: (flags1 & 0x20) !== 0,
    tentBottom: (flags1 & 0x40) !== 0,
    mode: 0,
    diameters: null,
    maskManual: false,
    maskFromHole: false,
    maskFront: 0,
    maskBack: 0,
  }
  if (length > 74) {
    r.u8()
    r.i32() // thermal relief air gap
    r.u8() // conductor count
    r.skip(1)
    r.i32() // conductor width
    r.i32()
    r.i32()
    r.skip(4)
    via.maskFront = units(r.i32())
    via.maskBack = via.maskFront
    r.skip(8)
    via.maskManual = (r.u8() & 0x02) !== 0
    via.maskFromHole = (r.u8() & 0x01) !== 0
    r.skip(6)
    via.mode = r.u8()
    via.diameters = Array.from({ length: 32 }, () => units(r.i32()))
  }
  if (length >= 246) {
    r.skip(38)
    const linked = (r.u8() & 0x01) !== 0
    const back = units(r.i32())
    via.maskBack = linked ? via.maskFront : back
  }
  return via
}

/** The flags, net, polygon and component every primitive starts with. */
function head(r: Cursor) {
  const layer = r.u8()
  const flags1 = r.u8()
  const flags2 = r.u8()
  const net = r.u16()
  const polygon = r.u16()
  const component = r.u16()
  r.skip(4)
  return { layer, polygonOutline: (flags1 & 0x02) !== 0, keepout: flags2 === 2, net, polygon, component }
}

const ALL_KEEPOUTS = 0x1f

function readTrack(subs: Cursor[]): AltiumTrack {
  const r = subs[0]
  const h = head(r)
  const a = pos(r)
  const b = pos(r)
  const width = units(r.i32())
  r.u16() // sub-polygon index
  r.skip(1)
  const remaining = r.left
  let layer = h.layer
  if (remaining >= 9) {
    r.u32() // union index
    r.skip(1)
    layer = v7Layer(h.layer, r.u32())
  }
  const keepoutRestrictions = remaining >= 10 ? r.u8() : h.keepout ? ALL_KEEPOUTS : 0
  return { layer, net: h.net, polygon: h.polygon, component: h.component, keepout: h.keepout, keepoutRestrictions, polygonOutline: h.polygonOutline, a, b, width }
}

function readArc(subs: Cursor[]): AltiumArc {
  const r = subs[0]
  const h = head(r)
  const center = pos(r)
  const radius = units(r.i32())
  const start = r.f64()
  const end = r.f64()
  const width = units(r.i32())
  r.u16() // sub-polygon index
  const remaining = r.left
  let layer = h.layer
  if (remaining >= 9) {
    r.skip(1)
    r.u32() // union index
    layer = v7Layer(h.layer, r.u32())
  }
  const keepoutRestrictions = remaining >= 10 ? r.u8() : h.keepout ? ALL_KEEPOUTS : 0
  return { layer, net: h.net, polygon: h.polygon, component: h.component, keepout: h.keepout, keepoutRestrictions, polygonOutline: h.polygonOutline, center, radius, start, end, width }
}

function readFill(subs: Cursor[]): AltiumFill {
  const r = subs[0]
  const h = head(r)
  const a = pos(r)
  const b = pos(r)
  const rotation = r.f64()
  const remaining = r.left
  let layer = h.layer
  if (remaining >= 9) {
    r.skip(5)
    layer = v7Layer(h.layer, r.u32())
  }
  const keepoutRestrictions = remaining >= 10 ? r.u8() : h.keepout ? ALL_KEEPOUTS : 0
  return { layer, net: h.net, component: h.component, keepout: h.keepout, keepoutRestrictions, a, b, rotation }
}

function readText(subs: Cursor[], table: Map<number, string>): AltiumText {
  const r = subs[0]
  const length = r.bytes.length
  const v6 = r.u8()
  r.skip(6)
  const component = r.u16()
  r.skip(4)
  const at = pos(r)
  const height = units(r.i32())
  r.u16() // stroke font
  const rotation = r.f64()
  const mirrored = r.u8() !== 0
  const strokeWidth = units(r.i32())
  const text: AltiumText = {
    layer: v6,
    component,
    x: at.x,
    y: at.y,
    height,
    rotation,
    mirrored,
    strokeWidth,
    comment: false,
    designator: false,
    fontType: 0,
    bold: false,
    italic: false,
    fontName: "",
    inverted: false,
    frame: false,
    frameWidth: 0,
    frameHeight: 0,
    margin: 0,
    justification: null,
    text: "",
  }
  let wide = -1
  if (length >= 123) {
    text.comment = r.u8() !== 0
    text.designator = r.u8() !== 0
    r.skip(1)
    text.fontType = r.u8()
    text.bold = r.u8() !== 0
    text.italic = r.u8() !== 0
    const font = r.take(64)
    text.fontName = new TextDecoder("utf-16le").decode(font).split("\0")[0]
    text.inverted = r.u8() !== 0
    const marginBorder = units(r.i32())
    wide = r.u32()
    r.skip(4)
    r.u8() // inverted rectangle
    text.frameWidth = units(r.i32())
    text.frameHeight = units(r.i32())
    const justification = r.u8()
    const textOffset = units(r.i32())
    text.margin = marginBorder
    const remaining = r.left
    if (remaining >= 93) {
      r.skip(8 + 8 + 4 + 1 + 1 + 1)
      text.fontType = r.u8()
      r.skip(64 + 1)
      text.layer = v7Layer(v6, r.u32())
    }
    if (remaining >= 103) {
      text.frame = r.u8() !== 0
      if (r.u8() !== 0) text.margin = textOffset
      r.skip(8)
    } else text.frame = text.frameWidth !== 0 && text.frameHeight !== 0
    if (remaining >= 115 && r.u8() !== 0) text.justification = justification
  }
  // The text: the wide string table's entry when it has one (every file since Altium 14), else the 8-bit copy, cut at 255 characters.
  const legacy = subs[1].left ? subs[1].pascal() : ""
  text.text = (table.get(wide) ?? legacy).replace(/\r\n/g, "\n")
  if (text.fontType !== 1) text.inverted = false
  return text
}

function readRegion(subs: Cursor[], shapeBased: boolean): AltiumRegion {
  const r = subs[0]
  const v6 = r.u8()
  r.u8()
  const flags2 = r.u8()
  const net = r.u16()
  const polygon = r.u16()
  const component = r.u16()
  r.skip(5)
  const holeCount = r.u16()
  r.skip(2)
  const props = r.props()
  const layer = v7Layer(v6, props.has("V7_LAYER") ? layerFromName(props.str("V7_LAYER")) : undefined)
  const kind = props.int("KIND")
  const outline: Vertex[] = []
  const count = r.u32() + (shapeBased ? 1 : 0)
  for (let i = 0; i < count; i++) {
    if (shapeBased) {
      const arc = r.u8() !== 0
      const p = pos(r)
      const center = pos(r)
      const radius = units(r.i32())
      const start = r.f64()
      const end = r.f64()
      outline.push({ ...p, arc, center, radius, start, end })
    } else {
      outline.push({ x: units(r.f64()), y: units(r.f64()), arc: false, center: { x: 0, y: 0 }, radius: 0, start: 0, end: 0 })
    }
  }
  // A shape-based outline repeats its first vertex at the end.
  if (shapeBased && outline.length > 1) outline.pop()
  const holes: Vec[][] = []
  for (let k = 0; k < holeCount; k++) {
    const n = r.u32()
    const ring: Vec[] = []
    for (let i = 0; i < n; i++) ring.push({ x: units(r.f64()), y: units(r.f64()) })
    holes.push(ring)
  }
  return {
    layer,
    net,
    polygon,
    component,
    keepout: flags2 === 2,
    kind,
    boardCutout: props.bool("ISBOARDCUTOUT"),
    keepoutRestrictions: props.int("KEEPOUTRESTRICTIONS", ALL_KEEPOUTS),
    outline,
    holes,
    props,
  }
}

function readBody(subs: Cursor[]): AltiumBody {
  const r = subs[0]
  const layer = r.u8()
  r.skip(6)
  const component = r.u16()
  r.skip(9)
  const props = r.props()
  return {
    component,
    layer: props.has("V7_LAYER") ? layerFromName(props.str("V7_LAYER")) || layer : layer,
    modelId: props.str("MODELID"),
    modelName: props.str("MODEL.NAME"),
    embedded: props.bool("MODEL.EMBED"),
    props,
  }
}

/** The storages read, by name; any other with records is listed in `unread`. */
const READ = new Set([
  "Board6",
  "Nets6",
  "Classes6",
  "Components6",
  "Pads6",
  "Vias6",
  "Tracks6",
  "Arcs6",
  "Fills6",
  "Texts6",
  "Regions6",
  "ShapeBasedRegions6",
  "Polygons6",
  "Rules6",
  "ComponentBodies6",
  "Dimensions6",
  "Models",
  "WideStrings6",
  "FileVersionInfo",
])

/** The board of a `.PcbDoc`'s streams (`readCfb`). */
export function readPcbDoc(streams: Map<string, Uint8Array>): AltiumPcb {
  const data = (name: string) => streams.get(`${name}/Data`)
  const boardData = data("Board6")
  if (!boardData) throw new AltiumFormatError("Board6 is missing")
  const boardProps = propRecords(boardData, "Board6")[0]
  if (!boardProps) throw new AltiumFormatError("Board6 is empty")
  const board = readBoard(boardProps)
  const nets = (data("Nets6") ? propRecords(data("Nets6")!, "Nets6") : []).map((p) => p.str("NAME"))
  const classes = (data("Classes6") ? propRecords(data("Classes6")!, "Classes6") : []).map((p) => {
    const members: string[] = []
    for (let i = 0; p.has(`M${i}`); i++) members.push(p.str(`M${i}`))
    return { name: p.str("NAME"), kind: p.int("KIND", -1), members }
  })
  const components = (data("Components6") ? propRecords(data("Components6")!, "Components6") : []).map(
    (p): AltiumComponent => ({
      layer: layerFromName(p.str("LAYER")),
      x: p.mm("X"),
      y: p.mm("Y"),
      rotation: p.num("ROTATION"),
      locked: p.bool("LOCKED"),
      nameOn: p.bool("NAMEON", true),
      commentOn: p.bool("COMMENTON"),
      designator: p.str("SOURCEDESIGNATOR"),
      pattern: p.str("PATTERN"),
      footprintLibrary: p.str("SOURCEFOOTPRINTLIBRARY"),
      libReference: p.str("SOURCELIBREFERENCE"),
      description: p.str("SOURCEDESCRIPTION"),
      uniqueId: p.str("SOURCEUNIQUEID").replace(/^\\/, ""),
      hierarchicalPath: p.str("SOURCEHIERARCHICALPATH"),
      height: p.mm("HEIGHT"),
      props: p,
    }),
  )

  const pads: AltiumPad[] = []
  binary(data("Pads6"), "Pads6", 2, (s) => pads.push(readPad(s)), 6)
  const vias: AltiumVia[] = []
  binary(data("Vias6"), "Vias6", 3, (s) => vias.push(readVia(s)), 1)
  const tracks: AltiumTrack[] = []
  binary(data("Tracks6"), "Tracks6", 4, (s) => tracks.push(readTrack(s)), 1)
  const arcs: AltiumArc[] = []
  binary(data("Arcs6"), "Arcs6", 1, (s) => arcs.push(readArc(s)), 1)
  const fills: AltiumFill[] = []
  binary(data("Fills6"), "Fills6", 6, (s) => fills.push(readFill(s)), 1)
  const table = wideStrings(data("WideStrings6"))
  const texts: AltiumText[] = []
  binary(data("Texts6"), "Texts6", 5, (s) => texts.push(readText(s, table)), 2)
  const regions: AltiumRegion[] = []
  binary(data("Regions6"), "Regions6", 11, (s) => regions.push(readRegion(s, false)), 1)
  const shapeRegions: AltiumRegion[] = []
  binary(data("ShapeBasedRegions6"), "ShapeBasedRegions6", 11, (s) => shapeRegions.push(readRegion(s, true)), 1)
  const bodies: AltiumBody[] = []
  binary(data("ComponentBodies6"), "ComponentBodies6", 12, (s) => bodies.push(readBody(s)), 1)

  const polygons = (data("Polygons6") ? propRecords(data("Polygons6")!, "Polygons6") : []).map(
    (p): AltiumPolygon => ({
      layer: v7Layer(layerFromName(p.str("LAYER")), p.has("LAYER_V7") ? layerFromName(p.str("LAYER_V7")) : undefined),
      net: p.int("NET", NONE),
      locked: p.bool("LOCKED"),
      pourIndex: p.int("POURINDEX"),
      hatchStyle: p.str("HATCHSTYLE"),
      trackWidth: p.mm("TRACKWIDTH"),
      gridSize: p.mm("GRIDSIZE"),
      vertices: toVertexList(p),
      props: p,
    }),
  )
  const rules: AltiumRule[] = []
  const rulesData = data("Rules6")
  if (rulesData) {
    const c = new Cursor(rulesData, "Rules6")
    while (c.left >= 6) {
      c.skip(2)
      const p = c.props()
      rules.push({ kind: p.str("RULEKIND"), name: p.str("NAME"), priority: p.int("PRIORITY", 1), enabled: p.bool("ENABLED", true), scope1: p.str("SCOPE1EXPRESSION"), scope2: p.str("SCOPE2EXPRESSION"), props: p })
    }
  }
  const dimensions: AltiumDimension[] = []
  const dimData = data("Dimensions6")
  if (dimData) {
    const c = new Cursor(dimData, "Dimensions6")
    while (c.left >= 6) {
      c.skip(2)
      const p = c.props()
      dimensions.push({ layer: v7Layer(layerFromName(p.str("LAYER")), p.has("LAYER_V7") ? layerFromName(p.str("LAYER_V7")) : undefined), kind: p.int("DIMENSIONKIND"), props: p })
    }
  }
  const models = (data("Models") ? propRecords(data("Models")!, "Models") : []).map((p) => ({ id: p.str("ID"), name: p.str("NAME"), embedded: p.bool("EMBED"), props: p }))

  let release: string | null = null
  const versionData = data("FileVersionInfo")
  if (versionData) {
    const p = propRecords(versionData, "FileVersionInfo")[0]
    const decode = (v: string) =>
      v
        .split(",")
        .map((n) => String.fromCharCode(Number(n)))
        .join("")
    if (p) for (let i = p.int("COUNT") - 1; i >= 0 && !release; i--) release = decode(p.str(`VER${i}`)).trim() || null
  }

  const unread: { name: string; count: number }[] = []
  for (const [path, bytes] of streams) {
    const m = /^([^/]+)\/Header$/.exec(path)
    if (!m || READ.has(m[1]) || bytes.length < 4) continue
    const count = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true)
    if (count > 0) unread.push({ name: m[1], count })
  }
  return { board, nets, classes, components, pads, vias, tracks, arcs, fills, texts, regions, shapeRegions, polygons, rules, bodies, dimensions, models, release, unread }
}
