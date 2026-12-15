import type { GeneratedFile } from "../foreign/types"
import { readRules, ringDiameter } from "./board"
import { counted, type Notes } from "./notes"
import { parseLength, type EBoard } from "./read"
import { netName } from "./text"

// An EAGLE board's design rules and net classes as a KiCad project file (`.kicad_pro`, JSON), which the project import reads beside the
// board: KiCad 6 and later keep a design's rules there, not in the board. Only what the importer carries into the project's rules is
// written (`model/kicad/project/rules.ts`): the Default net class, the other classes with the nets EAGLE put in them, and the board's
// smallest clearance, track, drill, via, annular ring, hole to hole and edge distances. EAGLE's rules that have nothing to stand for them
// are left out, so nothing in the file is a setting the import would refuse or drop.

/** The KiCad 9 project file's version. */
const PRO_VERSION = 3

const round6 = (n: number) => Math.round(n * 1e6) / 1e6

/** EAGLE's distances between copper of different signals, which a KiCad clearance stands for. */
const COPPER_DISTANCES = ["mdWireWire", "mdWirePad", "mdWireVia", "mdPadPad", "mdPadVia", "mdViaVia", "mdSmdPad", "mdSmdVia", "mdSmdSmd"]

/** The project file for an EAGLE board, or null when the board states no rules and no classes. */
export function writeProject(board: EBoard, notes: Notes, base: string): GeneratedFile | null {
  const len = (name: string) => {
    const v = parseLength(board.rules.get(name))
    return v !== null && v > 0 ? v : null
  }
  const rules = readRules(board)

  // ---- the board's rules ----
  // EAGLE checks wires, pads, vias and SMD pads each at a distance of its own; the project has one clearance, and takes the smallest, so
  // copper EAGLE passed is not reported here.
  const distances = COPPER_DISTANCES.map(len).filter((v): v is number => v !== null)
  const clearance = distances.length ? Math.min(...distances) : null
  if (distances.length && Math.max(...distances) - Math.min(...distances) > 1e-6) {
    notes.once(
      "rule-distances",
      "the design rules' distances",
      `EAGLE checks wires, pads, vias and SMD pads each at a distance of its own (from ${fmt(Math.min(...distances))} to ${fmt(Math.max(...distances))}); the project has one clearance, the smallest of them, ${fmt(Math.min(...distances))}.`,
    )
  }
  const minWidth = len("msWidth")
  const minDrill = len("msDrill")
  const viaRing = rules.restring.via
  const padRing = rules.restring.pad
  const designRules: Record<string, number | boolean> = {}
  if (clearance !== null) designRules.min_clearance = round6(clearance)
  if (minWidth !== null) designRules.min_track_width = round6(minWidth)
  if (minDrill !== null) {
    designRules.min_through_hole_diameter = round6(minDrill)
    designRules.min_via_diameter = round6(ringDiameter(minDrill, 0, [0, viaRing[1], viaRing[1]]))
  }
  if (board.rules.has("rlMinViaOuter") || board.rules.has("rlMinPadTop")) designRules.min_via_annular_width = round6(Math.min(viaRing[1], padRing[1]))
  const holeToHole = len("mdDrill")
  if (holeToHole !== null) designRules.min_hole_to_hole = round6(holeToHole)
  const edge = len("mdCopperDimension")
  if (edge !== null) designRules.min_copper_edge_clearance = round6(edge)
  const blind = board.signals.some((s) => s.vias.some((v) => !(v.from <= 1 && v.to >= 16)))
  if (blind) designRules.allow_blind_buried_vias = true

  // ---- net classes ----
  const byNumber = new Map(board.classes.map((c) => [c.number, c]))
  // EAGLE's clearances between two classes, the larger where both classes state one.
  const pair = new Map<string, number>()
  const pairKey = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`)
  for (const c of board.classes) for (const x of c.clearances) if (x.value > 0) pair.set(pairKey(c.number, x.cls), Math.max(pair.get(pairKey(c.number, x.cls)) ?? 0, x.value))
  const clearancesOf = (n: number) => [...pair].filter(([k]) => k.split(":").map(Number).includes(n)).map(([, v]) => v)
  let approximated = 0
  /** A class's clearance: the largest EAGLE gives it to any class (a class's clearance holds against every other net here), never below the board's. */
  const classClearance = (n: number): number | undefined => {
    const own = clearancesOf(n)
    if (!own.length) return undefined
    if (Math.max(...own) - Math.min(...own) > 1e-6) approximated++
    return round6(Math.max(...own, clearance ?? 0))
  }
  const via = (drill: number) => round6(ringDiameter(drill, 0, viaRing))

  const def = byNumber.get(0)
  const defWidth = Math.max(def?.width ?? 0, minWidth ?? 0)
  const defDrill = Math.max(def?.drill ?? 0, minDrill ?? 0)
  // The default class's own clearance is its clearance to itself: one a class sets to the default class is that class's, which holds
  // against the default nets as it is (the larger of two classes' clearances is the one between them), and would hold every net apart by it here.
  const defClearance = Math.max(clearance ?? 0, pair.get(pairKey(0, 0)) ?? 0)
  const defaultClass: Record<string, unknown> = { name: "Default" }
  if (defClearance > 0) defaultClass.clearance = round6(defClearance)
  if (defWidth > 0) defaultClass.track_width = round6(defWidth)
  if (defDrill > 0) {
    defaultClass.via_diameter = via(defDrill)
    defaultClass.via_drill = round6(defDrill)
  }

  const classes: Record<string, unknown>[] = [defaultClass]
  const names = new Map<number, string>()
  const used = new Set(["default"])
  for (const c of board.classes) {
    if (c.number === 0) continue
    let name = c.name.trim() || `Class ${c.number}`
    if (used.has(name.toLowerCase())) name = `${name} (${c.number})`
    used.add(name.toLowerCase())
    names.set(c.number, name)
    const entry: Record<string, unknown> = { name }
    const cl = classClearance(c.number)
    if (cl !== undefined) entry.clearance = cl
    if (c.width > 0) entry.track_width = round6(c.width)
    if (c.drill > 0) {
      entry.via_diameter = via(c.drill)
      entry.via_drill = round6(c.drill)
    }
    classes.push(entry)
  }
  if (approximated) {
    notes.once("class-clearances", "the net classes' clearances", "EAGLE gives a net class a clearance to each other class; here a class has one clearance against every other net, the largest EAGLE gave it.")
  }
  const assignments: Record<string, string> = {}
  for (const s of board.signals) {
    const name = names.get(s.cls)
    if (!name || !(s.contacts.length || s.wires.length || s.vias.length || s.polygons.length)) continue
    assignments[netName(s.name)] = name
  }
  const unknown = board.signals.filter((s) => s.cls !== 0 && !byNumber.has(s.cls)).length
  if (unknown) notes.add("class-missing", () => ({ object: `${counted(unknown, "net")} in a net class the board does not define`, why: "They are in the default class." }))

  if (!Object.keys(designRules).length && classes.length === 1 && Object.keys(defaultClass).length === 1) return null
  const json = {
    board: { design_settings: { rules: designRules } },
    meta: { filename: `${base}.kicad_pro`, version: PRO_VERSION },
    net_settings: {
      classes,
      meta: { version: 4 },
      netclass_assignments: assignments,
      netclass_patterns: [],
    },
  }
  return { path: `${base}.kicad_pro`, text: `${JSON.stringify(json, null, 2)}\n` }
}

const fmt = (mm: number) => `${round6(mm)} mm`
