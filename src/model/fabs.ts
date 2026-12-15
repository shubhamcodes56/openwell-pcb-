import { round } from "../lib/geometry"
import { boardFinish, holesClearOfEdge, SURFACE_FINISHES } from "./board"
import { copperThickness } from "./rules"
import { copperCount } from "./stack"
import type { BoardDef, CopperWeight, DesignRules, Project, StackRow, SurfaceFinish } from "./types"

// Manufacturer profiles: a fab's stackups and the limits it builds to at its base price, applied to the board in one step, so the rules
// the router and Checks hold the board to are the fab's before any part is chosen. The figures are the fabs' own published ones, read on
// the date each profile gives; `docs/board-and-rules.md` ("Manufacturer profiles") says how each fab figure maps onto a rule.

/** The rules a fab's capabilities decide. Applied whole: the working sizes (trace width, via size) only grow to meet them. */
export interface FabLimits {
  minTraceWidth: number
  /** What every pair of nets is checked at unless a net class or a clearance rule says otherwise. */
  clearance: number
  /** The fab's floor: no class or clearance rule may go below it. */
  minClearance: number
  /** The smallest hole, via or through hole, at the base price. */
  minDrill: number
  minViaDiameter: number
  minAnnularRing: number
  holeClearance: number
  edgeClearance: number
}

/** One dielectric of a stackup, between two copper layers. */
interface Dielectric {
  type: "core" | "prepreg"
  thickness: number
  material: string
  epsilonR?: number
}

/** The layers outside the outer copper, each side. */
interface Coating {
  mask: number
  silk?: number
}

export interface FabStackup {
  /** The fab's own name for it (`JLC04161H-7628`), or ours for a fab that names none. */
  id: string
  layers: number
  /** Finished thickness; null for a two-layer board built at any of the fab's thicknesses. */
  thickness: number | null
  /** Outer copper the stackup is for; absent: any the fab offers. */
  copperWeight?: CopperWeight
  /** One line on what sets it apart, for the Inspector and the assistant. */
  note: string
  /** The stackup rows for a board of this thickness and copper weight. */
  rows: (board: Pick<BoardDef, "thickness" | "copperWeight">) => StackRow[]
}

export interface FabProfile {
  id: string
  name: string
  /** Where its figures come from, and the date they were read. */
  sources: { label: string; url: string }[]
  checked: string
  /** Copper layer counts the profile has stackups for. */
  layers: number[]
  thicknesses: number[]
  copperWeights: CopperWeight[]
  finishes: SurfaceFinish[]
  /** The only solder mask and silkscreen colours it makes, where it makes one; absent: the board's own colours are kept. */
  maskColor?: string
  silkColor?: string
  limits: (layers: number) => FabLimits
  /** Its stackups for a board of `layers` copper layers, the default first. */
  stackups: (layers: number) => FabStackup[]
}

// ---------- building stackup rows ----------

const INNER_HALF_OZ = 0.0152

/** KiCad's rows for a stackup, front to back: silkscreen, paste and mask each side, the copper layers and the dielectrics between them. */
function stackRows(dielectrics: Dielectric[], outer: number, inner: number, coat: Coating): StackRow[] {
  const n = dielectrics.length + 1
  const mask = (side: "Top" | "Bottom", name: string): StackRow => ({ name, type: `${side} Solder Mask`, thickness: coat.mask, material: "LPI" })
  const silk = (side: "Top" | "Bottom", name: string): StackRow => ({ name, type: `${side} Silk Screen`, ...(coat.silk ? { thickness: coat.silk } : {}), material: "Epoxy ink" })
  const rows: StackRow[] = [silk("Top", "F.SilkS"), { name: "F.Paste", type: "Top Solder Paste" }, mask("Top", "F.Mask"), { name: "F.Cu", type: "copper", thickness: outer }]
  dielectrics.forEach((d, i) => {
    rows.push({ name: `dielectric ${i + 1}`, type: d.type, thickness: d.thickness, material: d.material, ...(d.epsilonR !== undefined ? { epsilonR: d.epsilonR } : {}) })
    if (i < n - 2) rows.push({ name: `In${i + 1}.Cu`, type: "copper", thickness: inner })
  })
  rows.push({ name: "B.Cu", type: "copper", thickness: outer }, mask("Bottom", "B.Mask"), { name: "B.Paste", type: "Bottom Solder Paste" }, silk("Bottom", "B.SilkS"))
  return rows
}

/** A two-layer board: one core, as thick as the board less its copper and mask. */
function twoLayerRows(core: Omit<Dielectric, "thickness" | "type">, coat: Coating) {
  return (b: Pick<BoardDef, "thickness" | "copperWeight">): StackRow[] => {
    const cu = copperThickness(b.copperWeight ?? 1)
    const left = round(Math.max(0.1, b.thickness - 2 * cu - 2 * coat.mask - 2 * (coat.silk ?? 0)), 4)
    return stackRows([{ type: "core", thickness: left, ...core }], cu, cu, coat)
  }
}

/** A multilayer stackup as the fab lists it: outer copper of the board's weight, half-ounce inner copper. */
const multiRows = (dielectrics: Dielectric[], coat: Coating, inner = INNER_HALF_OZ) => (b: Pick<BoardDef, "thickness" | "copperWeight">) => stackRows(dielectrics, copperThickness(b.copperWeight ?? 1), inner, coat)

// ---------- JLCPCB ----------

// jlcpcb.com/impedance lists each stackup's prepreg by its glass style, with these dielectric constants; every core is 4.6.
const JLC_DK = { "7628": 4.4, "3313": 4.1, "2116": 4.16, "1080": 3.91, core: 4.6 } as const
const jlcPrepreg = (style: "7628" | "3313" | "2116" | "1080", thickness: number): Dielectric => ({ type: "prepreg", thickness, material: `FR-4 ${style}`, epsilonR: JLC_DK[style] })
const jlcCore = (thickness: number): Dielectric => ({ type: "core", thickness, material: "FR-4 core", epsilonR: JLC_DK.core })
const JLC_COAT: Coating = { mask: 0.01 }

/** A JLCPCB four-layer stackup: prepreg, core, prepreg. */
const jlc4 = (id: string, style: "7628" | "3313" | "2116" | "1080", prepreg: number, core: number, note: string): FabStackup => ({
  id,
  layers: 4,
  thickness: 1.6,
  copperWeight: 1,
  note,
  rows: multiRows([jlcPrepreg(style, prepreg), jlcCore(core), jlcPrepreg(style, prepreg)], JLC_COAT),
})

/** A JLCPCB six-layer stackup: prepreg, core, prepreg, core, prepreg. */
const jlc6 = (id: string, outer: ["7628" | "3313" | "2116" | "1080", number], core: number, middle: ["7628" | "3313" | "2116" | "1080", number], note: string): FabStackup => ({
  id,
  layers: 6,
  thickness: 1.6,
  copperWeight: 1,
  note,
  rows: multiRows([jlcPrepreg(...outer), jlcCore(core), jlcPrepreg(...middle), jlcCore(core), jlcPrepreg(...outer)], JLC_COAT),
})

const JLC_STACKUPS: FabStackup[] = [
  jlc4("JLC04161H-7628", "7628", 0.2104, 1.065, "JLCPCB's default: 7628 prepreg, 0.21 mm from each outer layer to the plane under it"),
  jlc4("JLC04161H-3313", "3313", 0.0994, 1.265, "3313 prepreg, 0.1 mm to the planes: narrower traces for a given impedance"),
  jlc4("JLC04161H-2116", "2116", 0.1164, 1.265, "2116 prepreg, 0.12 mm to the planes"),
  jlc4("JLC04161H-1080", "1080", 0.0764, 1.265, "1080 prepreg, 0.08 mm to the planes: the thinnest"),
  jlc6("JLC06161H-3313", ["3313", 0.0994], 0.55, ["2116", 0.1088], "3313 prepreg, 0.1 mm from each outer layer to the plane under it: nearest JLCPCB's default"),
  jlc6("JLC06161H-7628", ["7628", 0.2104], 0.4, ["7628", 0.2028], "7628 prepreg, 0.21 mm to the planes"),
  jlc6("JLC06161H-1080", ["1080", 0.0764], 0.55, ["7628", 0.2104], "1080 prepreg, 0.08 mm to the planes: the thinnest"),
]

const JLC_TWO_LAYER: FabStackup = {
  id: "JLC FR-4 2 layer",
  layers: 2,
  thickness: null,
  note: "One FR-4 core, at any thickness JLCPCB makes",
  rows: twoLayerRows({ material: "FR-4 core", epsilonR: JLC_DK.core }, JLC_COAT),
}

/**
 * JLCPCB at its base price. One rule stands for several of its figures, and takes the strictest it would otherwise let through, except where that
 * would refuse JLCPCB's own standard via: copper to copper 0.15 mm (its pad to pad; tracks may go to 0.1 mm, the floor, through a class or a
 * clearance rule), holes 0.3 mm and over (smaller ones cost extra), a 0.45 mm via with a 0.075 mm ring (its preferred via, the hole plus 0.15 mm;
 * its through-hole pads want 0.15 mm or more, which footprints have), holes 0.2 mm apart (its via to via), and copper 0.4 mm from the edge (a
 * V-cut panel's; 0.2 mm for a routed edge). Traces of 4 mil (0.1 mm) cost nothing extra on any layer count; 3.5 mil costs 20% more.
 */
const JLCPCB: FabProfile = {
  id: "jlcpcb",
  name: "JLCPCB",
  sources: [
    { label: "capabilities", url: "https://jlcpcb.com/capabilities/pcb-capabilities" },
    { label: "stackups", url: "https://jlcpcb.com/impedance" },
    { label: "extra charges", url: "https://jlcpcb.com/help/article/In-what-cases-will-there-be-charged-extra" },
  ],
  checked: "November 2026",
  layers: [2, 4, 6],
  thicknesses: [0.4, 0.6, 0.8, 1, 1.2, 1.6, 2],
  copperWeights: [1, 2],
  finishes: ["hasl", "lf-hasl", "enig", "osp"],
  limits: () => ({ minTraceWidth: 0.1, clearance: 0.15, minClearance: 0.1, minDrill: 0.3, minViaDiameter: 0.45, minAnnularRing: 0.075, holeClearance: 0.2, edgeClearance: 0.4 }),
  stackups: (layers) => (layers === 2 ? [JLC_TWO_LAYER] : JLC_STACKUPS.filter((s) => s.layers === layers)),
}

// ---------- OSH Park ----------

// docs.oshpark.com: FR408HR on four and six layers (dielectric constants at 1 GHz), Kingboard KB6167F FR-4 on two (4.5 at 10 MHz). Solder resist and
// silkscreen are 0.6 mil each side; the outer copper is 1 oz clad and plated (1.7 mil), the inner half-ounce clad (0.68 mil).
const OSH_COAT: Coating = { mask: 0.0152, silk: 0.0152 }
const OSH_INNER = 0.0175

const OSH_TWO: FabStackup = {
  id: "OSH Park 2 layer",
  layers: 2,
  thickness: 1.6,
  copperWeight: 1,
  note: "Its two-layer service: 1.6 mm, 1 oz copper, FR-4 (KB6167F)",
  rows: twoLayerRows({ material: "FR-4 KB6167F", epsilonR: 4.5 }, OSH_COAT),
}

const OSH_TWO_THIN: FabStackup = {
  id: "OSH Park 2oz 0.8mm",
  layers: 2,
  thickness: 0.8,
  copperWeight: 2,
  note: "Its 2 oz service: 0.8 mm thick, 2 oz copper, for current",
  rows: twoLayerRows({ material: "FR-4 KB6167F", epsilonR: 4.5 }, OSH_COAT),
}

const OSH_FOUR: FabStackup = {
  id: "OSH Park 4 layer",
  layers: 4,
  thickness: 1.6,
  copperWeight: 1,
  note: "FR408HR: 0.2 mm prepreg from each outer layer to the plane under it",
  rows: () =>
    stackRows(
      [
        { type: "prepreg", thickness: 0.1999, material: "FR408HR 2113", epsilonR: 3.61 },
        { type: "core", thickness: 0.9906, material: "FR408HR" },
        { type: "prepreg", thickness: 0.1999, material: "FR408HR 2113", epsilonR: 3.61 },
      ],
      0.0432,
      OSH_INNER,
      OSH_COAT,
    ),
}

const OSH_SIX: FabStackup = {
  id: "OSH Park 6 layer",
  layers: 6,
  thickness: 1.6,
  copperWeight: 1,
  note: "FR408HR: 0.11 mm prepreg from each outer layer to the plane under it",
  rows: () =>
    stackRows(
      [
        { type: "prepreg", thickness: 0.1107, material: "FR408HR 106", epsilonR: 3.23 },
        { type: "core", thickness: 0.1016, material: "FR408HR 2113", epsilonR: 3.66 },
        { type: "core", thickness: 0.9256, material: "FR408HR" },
        { type: "core", thickness: 0.1016, material: "FR408HR 2113", epsilonR: 3.66 },
        { type: "prepreg", thickness: 0.1107, material: "FR408HR 106", epsilonR: 3.23 },
      ],
      0.0432,
      OSH_INNER,
      OSH_COAT,
    ),
}

/**
 * OSH Park, from its KiCad design rules: its spacing is one figure for every pair of copper, so the clearance is its floor too. Copper keeps 15 mil
 * (0.381 mm) from the board's edge. Its boards are ENIG with purple mask and white silkscreen, nothing else.
 */
const OSH_PARK: FabProfile = {
  id: "oshpark",
  name: "OSH Park",
  sources: [
    { label: "services", url: "https://docs.oshpark.com/services/" },
    { label: "design rules", url: "https://docs.oshpark.com/design-tools/kicad/kicad-design-rules/" },
  ],
  checked: "November 2026",
  layers: [2, 4, 6],
  thicknesses: [0.8, 1.6],
  copperWeights: [1, 2],
  finishes: ["enig"],
  maskColor: "#4b2373",
  silkColor: "#f4f4f0",
  limits: (layers) =>
    layers === 2
      ? { minTraceWidth: 0.1524, clearance: 0.1524, minClearance: 0.1524, minDrill: 0.254, minViaDiameter: 0.508, minAnnularRing: 0.127, holeClearance: 0.127, edgeClearance: 0.381 }
      : layers === 4
        ? { minTraceWidth: 0.127, clearance: 0.127, minClearance: 0.127, minDrill: 0.254, minViaDiameter: 0.4572, minAnnularRing: 0.1016, holeClearance: 0.127, edgeClearance: 0.381 }
        : { minTraceWidth: 0.127, clearance: 0.127, minClearance: 0.127, minDrill: 0.2032, minViaDiameter: 0.4064, minAnnularRing: 0.1016, holeClearance: 0.127, edgeClearance: 0.381 },
  stackups: (layers) => (layers === 2 ? [OSH_TWO, OSH_TWO_THIN] : layers === 4 ? [OSH_FOUR] : layers === 6 ? [OSH_SIX] : []),
}

// ---------- PCBWay ----------

// pcbway.com/multi-layer-laminated-structure.html lists its through-hole stackups by layer count, thickness, copper and inner residual copper, each
// prepreg by glass style with these dielectric constants (every core is 4.6) and its thickness after lamination. The profile takes, for each
// thickness, its first 1 oz outer, 1 oz inner stackup at 70% residual copper (the usual plane layers). Its KiCad rules give the mask as 0.01 mm.
const PCBWAY_DK = { "7628": 4.74, "2116": 4.45, "3313": 4.45, "1080": 4.21, core: 4.6 } as const
type PcbwayStyle = Exclude<keyof typeof PCBWAY_DK, "core">
const pp = (style: PcbwayStyle, thickness: number, sheets = 1): Dielectric => ({ type: "prepreg", thickness, material: sheets > 1 ? `FR-4 ${style} x${sheets}` : `FR-4 ${style}`, epsilonR: PCBWAY_DK[style] })
const core = (thickness: number): Dielectric => ({ type: "core", thickness, material: "FR-4 core", epsilonR: PCBWAY_DK.core })
const PCBWAY_COAT: Coating = { mask: 0.01 }

/** A PCBWay stackup, named by its layers and thickness, with its number in PCBWay's list for that layer count. */
function pcbway(layers: number, thickness: number, no: number, dielectrics: Dielectric[]): FabStackup {
  const outer = dielectrics[0]
  return {
    id: `PCBWay ${layers}L ${thickness}mm`,
    layers,
    thickness,
    copperWeight: 1,
    note: `No. ${no} of PCBWay's ${layers}-layer stackups: ${outer.material.replace("FR-4 ", "")} prepreg, ${round(outer.thickness, 2)} mm from each outer layer to the plane under it, 1 oz inner copper`,
    rows: multiRows(dielectrics, PCBWAY_COAT, copperThickness(1)),
  }
}

// The 1.6 mm one of each layer count first: the default where the board's thickness has none.
const PCBWAY_STACKUPS: FabStackup[] = [
  pcbway(4, 1.6, 1, [pp("7628", 0.1855), core(1.03), pp("7628", 0.1855)]),
  pcbway(4, 0.4, 40, [pp("1080", 0.0705), core(0.065), pp("1080", 0.0705)]),
  pcbway(4, 0.6, 35, [pp("3313", 0.0925), core(0.23), pp("3313", 0.0925)]),
  pcbway(4, 0.8, 29, [pp("7628", 0.1855), core(0.23), pp("7628", 0.1855)]),
  pcbway(4, 1, 23, [pp("7628", 0.1855), core(0.43), pp("7628", 0.1855)]),
  pcbway(4, 1.2, 17, [pp("7628", 0.1855), core(0.63), pp("7628", 0.1855)]),
  pcbway(4, 2, 11, [pp("2116", 0.1195), core(1.53), pp("2116", 0.1195)]),
  pcbway(6, 1.6, 1, [pp("2116", 0.1195), core(0.43), pp("7628", 0.175), core(0.43), pp("2116", 0.1195)]),
  pcbway(6, 0.6, 21, [pp("1080", 0.0705), core(0.065), pp("1080", 0.06), core(0.065), pp("1080", 0.0705)]),
  pcbway(6, 0.8, 18, [pp("3313", 0.0925), core(0.13), pp("3313", 0.082), core(0.13), pp("3313", 0.0925)]),
  pcbway(6, 1, 16, [pp("2116", 0.1195), core(0.13), pp("2116", 0.239, 2), core(0.13), pp("2116", 0.1195)]),
  pcbway(6, 1.2, 12, [pp("2116", 0.1195), core(0.23), pp("2116", 0.239, 2), core(0.23), pp("2116", 0.1195)]),
  pcbway(6, 2, 8, [pp("3313", 0.0925), core(0.73), pp("3313", 0.082), core(0.73), pp("3313", 0.0925)]),
  pcbway(8, 1.6, 1, [pp("2116", 0.1195), core(0.23), pp("7628", 0.175), core(0.23), pp("7628", 0.175), core(0.23), pp("2116", 0.1195)]),
  pcbway(8, 1, 16, [pp("1080", 0.0705), core(0.13), pp("1080", 0.06), core(0.13), pp("1080", 0.06), core(0.13), pp("1080", 0.0705)]),
  pcbway(8, 1.2, 13, [pp("2116", 0.1195), core(0.13), pp("2116", 0.109), core(0.13), pp("2116", 0.109), core(0.13), pp("2116", 0.1195)]),
  pcbway(8, 2, 9, [pp("7628", 0.1855), core(0.33), pp("7628", 0.175), core(0.33), pp("7628", 0.175), core(0.33), pp("7628", 0.1855)]),
]

const PCBWAY_TWO_LAYER: FabStackup = {
  id: "PCBWay 2L",
  layers: 2,
  thickness: null,
  note: "One FR-4 core, at any thickness PCBWay makes",
  rows: twoLayerRows({ material: "FR-4 core", epsilonR: PCBWAY_DK.core }, PCBWAY_COAT),
}

/**
 * PCBWay at its base price, from its KiCad DRC rules and its tolerances page. Traces and spacing of 6 mil (0.1524 mm): PCBWay advises them "to save
 * cost", though its rules let 5 mil through on two layers. One clearance of 0.2 mm, its plated pad to track and copper to pour, which also keeps its
 * via's hole 0.254 mm from a track; the floor is 6 mil. Holes from 0.3 mm (smaller ones cost extra), with its standard via (0.5 mm on two layers,
 * 0.45 mm on more) and that via's ring. Holes of different nets 0.5 mm apart (its same-net vias may go to 0.254 mm, which one rule can't tell apart),
 * and copper 0.3 mm from a routed edge (0.4 mm from a V-cut).
 */
const PCBWAY: FabProfile = {
  id: "pcbway",
  name: "PCBWay",
  sources: [
    { label: "capabilities", url: "https://www.pcbway.com/capabilities.html" },
    { label: "tolerances", url: "https://www.pcbway.com/pcb_prototype/PCB_Manufacturing_tolerances.html" },
    { label: "stackups", url: "https://www.pcbway.com/multi-layer-laminated-structure.html" },
    { label: "DRC rules", url: "https://www.pcbway.com/helpcenter/design_instruction/PCBWay_Custom_Design_Rules.html" },
  ],
  checked: "November 2026",
  layers: [2, 4, 6, 8],
  thicknesses: [0.4, 0.6, 0.8, 1, 1.2, 1.6, 2],
  copperWeights: [1, 2],
  finishes: ["hasl", "lf-hasl", "enig", "osp"],
  limits: (layers) => ({
    minTraceWidth: 0.1524,
    clearance: 0.2,
    minClearance: 0.1524,
    minDrill: 0.3,
    minViaDiameter: layers === 2 ? 0.5 : 0.45,
    minAnnularRing: layers === 2 ? 0.1 : 0.075,
    holeClearance: 0.5,
    edgeClearance: 0.3,
  }),
  stackups: (layers) => (layers === 2 ? [PCBWAY_TWO_LAYER] : PCBWAY_STACKUPS.filter((s) => s.layers === layers)),
}

export const FABS: FabProfile[] = [JLCPCB, PCBWAY, OSH_PARK]

export const findFab = (id: string | undefined): FabProfile | undefined => (id === undefined ? undefined : FABS.find((f) => f.id === id.toLowerCase().replace(/[\s_-]/g, "")))

/** The board's fab and stackup, where it has one the editor knows; the stackup is null when the profile has none for the board's layers or the name is unknown. */
export function boardFab(board: Pick<BoardDef, "fab" | "stack">): { fab: FabProfile; stackup: FabStackup | null } | null {
  const fab = findFab(board.fab?.id)
  if (!fab) return null
  const options = fab.stackups(copperCount(board))
  return { fab, stackup: options.find((s) => s.id === board.fab?.stackup) ?? null }
}

/**
 * A stackup of the fab's for a board of `layers`, by its name (any case). With no name: the one for the board's thickness (and copper weight, where
 * two are that thick), else the fab's default.
 */
export function findFabStackup(fab: FabProfile, layers: number, id?: string, board?: Pick<BoardDef, "thickness" | "copperWeight">): FabStackup | undefined {
  const options = fab.stackups(layers)
  if (id === undefined) {
    const thick = board ? options.filter((s) => s.thickness === board.thickness) : []
    return thick.find((s) => s.copperWeight === (board?.copperWeight ?? 1)) ?? thick[0] ?? options[0]
  }
  const want = id.trim().toLowerCase()
  return options.find((s) => s.id.toLowerCase() === want)
}

const LIMIT_KEYS = ["minTraceWidth", "clearance", "minClearance", "minDrill", "minViaDiameter", "minAnnularRing", "holeClearance", "edgeClearance"] as const satisfies readonly (keyof FabLimits & keyof DesignRules)[]

/** The rules with the fab's limits, growing any working size that would now break them: the default trace width, the via, the preferred widths. */
export function applyFabLimits(rules: DesignRules, limits: FabLimits): DesignRules {
  const next: DesignRules = { ...rules, ...limits }
  // The fab's smallest hole is a via's too.
  delete next.minViaDrill
  next.traceWidth = Math.max(next.traceWidth, limits.minTraceWidth)
  next.viaDrill = Math.max(next.viaDrill, limits.minDrill)
  next.viaDiameter = round(Math.max(next.viaDiameter, limits.minViaDiameter, next.viaDrill + 2 * limits.minAnnularRing), 4)
  next.preferredWidths = rules.preferredWidths.filter((w) => w >= limits.minTraceWidth - 1e-9)
  if (!next.preferredWidths.length) next.preferredWidths = [next.traceWidth]
  return next
}

/** Whether the rules hold exactly the fab's limits for a board of `layers`. */
export function rulesMatchFab(rules: DesignRules, fab: FabProfile, layers: number): boolean {
  const limits = fab.limits(layers)
  return rules.minViaDrill === undefined && LIMIT_KEYS.every((k) => rules[k] !== undefined && Math.abs((rules[k] as number) - limits[k]) < 1e-9)
}

const mm = (v: number) => `${round(v, 4)} mm`
const list = (xs: (string | number)[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`)
const finishLabel = (f: SurfaceFinish) => SURFACE_FINISHES.find((o) => o.value === f)?.label ?? f

export type ApplyFabResult = { project: Project; changed: string[] } | { error: string }

/**
 * Make the board for a fab: the stackup asked for (the one it has, if it is the fab's and of the board's thickness, else the fab's for the board's layers and thickness, else the one it has, else its default), with its thickness and
 * copper weight, a finish and colours the fab offers, and the fab's limits in the rules (`applyFabLimits`; with `rules: false` they are left as they are).
 * The layer count stays: a fab whose profile has no stackup for it is refused, as is a stackup it doesn't list. One edit, with what changed in words.
 */
export function applyFab(project: Project, fabId: string, opts: { stackup?: string; rules?: boolean } = {}): ApplyFabResult {
  const fab = findFab(fabId)
  if (!fab) return { error: `No manufacturer profile "${fabId}": there are ${list(FABS.map((f) => `${f.id} (${f.name})`))}` }
  const b = project.board
  const n = copperCount(b)
  if (!fab.layers.includes(n)) return { error: `${fab.name}'s profile has stackups for ${list(fab.layers)} copper layers, and this board has ${n}: change the layer count first` }
  // With none asked for: the one the board has, unless its thickness was changed to one the fab has another stackup for.
  const kept = b.fab?.id === fab.id && b.fab.stackup !== undefined ? findFabStackup(fab, n, b.fab.stackup) : undefined
  const fitted = findFabStackup(fab, n, undefined, b)
  const stackup = opts.stackup !== undefined ? findFabStackup(fab, n, opts.stackup) : kept && (kept.thickness === null || kept.thickness === b.thickness || fitted?.thickness !== b.thickness) ? kept : fitted
  if (!stackup) return { error: `${fab.name} has no stackup "${opts.stackup}" for ${n} layers: ${list(fab.stackups(n).map((s) => s.id))}` }
  const changed: string[] = []
  const board: BoardDef = { ...b }
  const thickness = stackup.thickness ?? (fab.thicknesses.includes(b.thickness) ? b.thickness : 1.6)
  if (thickness !== b.thickness) {
    board.thickness = thickness
    changed.push(`${thickness} mm thick`)
  }
  const weight = stackup.copperWeight ?? (fab.copperWeights.includes(b.copperWeight ?? 1) ? (b.copperWeight ?? 1) : fab.copperWeights[0])
  if (weight !== (b.copperWeight ?? 1)) {
    board.copperWeight = weight
    changed.push(`${weight} oz copper`)
  }
  if (!fab.finishes.includes(boardFinish(b))) {
    board.finish = fab.finishes[0]
    changed.push(finishLabel(board.finish))
  }
  if (fab.maskColor && b.maskColor !== fab.maskColor) {
    board.maskColor = fab.maskColor
    changed.push(`${fab.name}'s solder mask colour`)
  }
  if (fab.silkColor && b.silkColor !== fab.silkColor) board.silkColor = fab.silkColor
  board.stack = { ...(b.stack ?? { copper: [{}, {}] }), rows: stackup.rows(board) }
  board.fab = { id: fab.id, stackup: stackup.id }
  changed.unshift(`${fab.name}'s ${stackup.id} stackup`)
  let rules = project.rules
  if (opts.rules !== false) {
    const limits = fab.limits(n)
    rules = applyFabLimits(project.rules, limits)
    changed.push(`its limits: ${mm(limits.minTraceWidth)} trace, ${mm(limits.clearance)} clearance (${mm(limits.minClearance)} floor), ${mm(limits.minDrill)} drill, ${mm(limits.minViaDiameter)} via, ${mm(limits.minAnnularRing)} ring, ${mm(limits.holeClearance)} hole to hole, ${mm(limits.edgeClearance)} to the edge`)
  }
  // The corner holes keep the edge clearance, which the fab's may have changed.
  if (board.mountingHoles) board.mountingHoles = holesClearOfEdge(board.mountingHoles, board, rules.edgeClearance)
  return { project: { ...project, board, rules, updatedAt: Date.now() }, changed }
}

/**
 * The board's fab again after its layer count changed: the fab's stackup for the new count (for the board's thickness, else its default), and its limits for it when the rules held the fab's
 * limits for the old count (rules changed by hand stay). A board the fab's profile has no stackup for keeps its fab, which `fabIssues` then names.
 */
export function refitFab(project: Project, oldLayers: number): Project {
  const fab = findFab(project.board.fab?.id)
  if (!fab || !fab.layers.includes(copperCount(project.board))) return project
  const res = applyFab({ ...project, board: { ...project.board, fab: { id: fab.id } } }, fab.id, { rules: rulesMatchFab(project.rules, fab, oldLayers) })
  return "error" in res ? project : res.project
}

/** The board without a fab: its stackup and rules stay as they are. */
export function forgetFab(project: Project): Project {
  if (!project.board.fab) return project
  const { fab: _fab, ...board } = project.board
  return { ...project, board, updatedAt: Date.now() }
}

/** Whether two stackups are the same rows, whatever order their fields were written in. */
function sameRows(a: StackRow[], b: StackRow[]): boolean {
  const near = (x: number | undefined, y: number | undefined) => (x === undefined ? y === undefined : y !== undefined && Math.abs(x - y) < 1e-6)
  return a.length === b.length && a.every((r, i) => r.name === b[i].name && r.type === b[i].type && (r.material ?? "") === (b[i].material ?? "") && near(r.thickness, b[i].thickness) && near(r.epsilonR, b[i].epsilonR) && !r.sub?.length)
}

const RULE_WORDS: Record<(typeof LIMIT_KEYS)[number], string> = {
  minTraceWidth: "The minimum trace width",
  clearance: "The copper clearance",
  minClearance: "The minimum clearance",
  minDrill: "The minimum drill",
  minViaDiameter: "The minimum via diameter",
  minAnnularRing: "The minimum annular ring",
  holeClearance: "The hole to hole clearance",
  edgeClearance: "The copper to edge clearance",
}

/**
 * Where the board is no longer what its fab makes, in words: a layer count, thickness, copper weight, finish or mask colour it doesn't offer, a stackup changed
 * by hand, and each rule below the fab's limit (a rule above it is stricter, and fine). Nothing for a board with no fab, or one that matches.
 */
export function fabIssues(project: Project): string[] {
  const b = project.board
  const fab = findFab(b.fab?.id)
  if (!fab) return []
  const n = copperCount(b)
  if (!fab.layers.includes(n)) return [`${fab.name}'s profile has stackups for ${list(fab.layers)} copper layers, and the board has ${n}`]
  const stackup = findFabStackup(fab, n, b.fab?.stackup ?? "")
  const issues: string[] = []
  if (!stackup) issues.push(`${fab.name} has no stackup "${b.fab?.stackup ?? ""}" for ${n} layers`)
  if (stackup?.thickness != null && Math.abs(stackup.thickness - b.thickness) > 1e-6) issues.push(`${stackup.id} is ${stackup.thickness} mm thick, and the board is set to ${b.thickness} mm`)
  else if (!fab.thicknesses.includes(b.thickness)) issues.push(`${fab.name} makes boards ${list(fab.thicknesses)} mm thick, and this one is set to ${b.thickness} mm`)
  const weight = b.copperWeight ?? 1
  if (stackup?.copperWeight !== undefined && stackup.copperWeight !== weight) issues.push(`${stackup.id} is for ${stackup.copperWeight} oz copper, and the board is set to ${weight} oz`)
  else if (!fab.copperWeights.includes(weight)) issues.push(`${fab.name} makes ${list(fab.copperWeights)} oz copper`)
  if (!fab.finishes.includes(boardFinish(b))) issues.push(`${fab.name} offers ${list(fab.finishes.map(finishLabel))} only`)
  if (fab.maskColor && b.maskColor !== fab.maskColor) issues.push(`${fab.name} makes one solder mask colour, and the board has another`)
  if (stackup && !sameRows(b.stack?.rows ?? [], stackup.rows(b))) issues.push(`The stackup is no longer ${stackup.id} as ${fab.name} lists it`)
  const limits = fab.limits(n)
  const r = project.rules
  for (const k of LIMIT_KEYS) {
    const v = r[k]
    if (v === undefined) issues.push(`${RULE_WORDS[k]} is not set; ${fab.name}'s is ${mm(limits[k])}`)
    else if (v < limits[k] - 1e-9) issues.push(`${RULE_WORDS[k]} is ${mm(v)}, below ${fab.name}'s ${mm(limits[k])}`)
  }
  if (r.minViaDrill !== undefined && r.minViaDrill < limits.minDrill - 1e-9) issues.push(`The minimum via drill is ${mm(r.minViaDrill)}, below ${fab.name}'s ${mm(limits.minDrill)}`)
  return issues
}
