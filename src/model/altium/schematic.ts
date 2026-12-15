import type { GeneratedFile } from "../foreign/types"
import { uuidFrom } from "../../export/kicadUuid"
import { Notes, plural } from "./notes"
import { isCopper, isPlane, LAYER, type AltiumPcb } from "./pcbDoc"
import type { AltiumProject, NetScope } from "./prjPcb"
import { outOfBom, type Props } from "./records"
import { coord, SCH, type AltiumSheet, type SchRecord } from "./schDoc"
import { q, render, type Sx } from "./sexpr"
import { kicadReference, overbar } from "./text"

// The schematic as `.kicad_sch` sheets (KiCad 9, stamp 20250114), for the KiCad importer. Altium stores a placed part already turned and
// mirrored, its drawing and pins where they are on the sheet, so each part is a symbol of its own whose drawing is the placed one (KiCad's own
// Altium importer does the same), placed unturned: the units of one designator are the units of one symbol. Wires, junctions, net labels,
// power ports (KiCad power symbols), ports (hierarchical or global labels by the project's net identifier scope), sheet symbols with their
// entries, and no-ERC marks on pins come across; references are the board's, found through the unique ids that tie Altium's board to its
// schematic, so the KiCad importer links each footprint to its symbol.
//
// Coordinates: Altium's sheet is y up from its bottom-left corner in 10 mils; KiCad's page is y down from its top-left in millimetres. A library
// symbol's own frame is y up in both.

export interface SchematicInput {
  sheets: AltiumSheet[]
  project: AltiumProject | null
  pcb: AltiumPcb | null
  /** The reference of each board component, by its index in `Components6`. */
  references: string[] | null
  name: string
  notes: Notes
}

interface Vec {
  x: number
  y: number
}

/** KiCad's paper sizes (landscape, mm) by Altium's sheet style. */
const PAPER: Record<number, [string, number, number]> = {
  0: ["A4", 297, 210],
  1: ["A3", 420, 297],
  2: ["A2", 594, 420],
  3: ["A1", 841, 594],
  4: ["A0", 1189, 841],
  5: ["A", 279.4, 215.9],
  6: ["B", 431.8, 279.4],
  7: ["C", 558.8, 431.8],
  8: ["D", 863.6, 558.8],
  9: ["E", 1117.6, 863.6],
  10: ["USLetter", 279.4, 215.9],
  11: ["USLegal", 355.6, 215.9],
  12: ["USLedger", 431.8, 279.4],
  13: ["A", 279.4, 215.9],
  14: ["B", 431.8, 279.4],
  15: ["C", 558.8, 431.8],
  16: ["D", 863.6, 558.8],
  17: ["E", 1117.6, 863.6],
}

const PIN_TYPES = ["input", "bidirectional", "output", "open_collector", "passive", "tri_state", "open_emitter", "power_in"]
const PORT_SHAPES = ["passive", "output", "input", "bidirectional"]
const FONT: Sx[] = ["font", ["size", 1.27, 1.27]]
const r4 = (n: number) => Math.round(n * 1e4) / 1e4

/** A part placed on a sheet, with the records it owns for its current unit and display mode. */
interface Part {
  record: SchRecord
  children: SchRecord[]
  designator: string
  unit: number
  units: number
  libReference: string
  description: string
  value: string
  footprint: string
  parameters: { name: string; text: string; record: SchRecord }[]
  location: Vec
  /** The ends of its pins, where wires and labels meet it, on the sheet. */
  tips: Vec[]
}

interface SheetSymbol {
  record: SchRecord
  /** Which of the record's files it is: a sheet symbol may name several (`a.SchDoc;b.SchDoc`), each a sheet of its own here. */
  part: number
  name: string
  file: string
  /** `Repeat(name, first, last)`: the channels it stands for. */
  repeat: { name: string; first: number; last: number } | null
  location: Vec
  size: Vec
  entries: { name: string; side: number; distance: number; io: number; repeat: boolean }[]
}

/** One Altium sheet read for the conversion. */
interface Sheet {
  source: AltiumSheet
  file: string
  parts: Part[]
  symbols: SheetSymbol[]
  paper: { name: string; w: number; h: number; portrait: boolean; custom: boolean }
}

const FILE_KEY = (s: string) => (s.split(/[\\/]/).pop() ?? s).toLowerCase().replace(/\.schdoc$/i, "")

export interface SchematicFiles {
  files: GeneratedFile[]
  /**
   * The name KiCad's schematic gives each net named by local labels on one sheet alone (`/S5` on the root, `/Power/EN` below it), by the
   * label's name in lower case, so the board can name it the same way (Altium's board names it `S5`).
   */
  netNames: Map<string, string>
  /** Every reference the schematic gives a part, so the board names its loose pads with none of them. */
  references: Set<string>
}

export function writeSchematics(input: SchematicInput): SchematicFiles {
  const { notes } = input
  const projectName = input.name

  // ---------- each sheet's parts, symbols and page ----------
  const usedFiles = new Set<string>()
  const sheets: Sheet[] = input.sheets.map((source) => {
    let stem = source.name.replace(/[^A-Za-z0-9_.-]+/g, "_") || "sheet"
    for (let i = 2; usedFiles.has(stem.toLowerCase()); i++) stem = `${source.name}_${i}`
    usedFiles.add(stem.toLowerCase())
    return { source, file: `${stem}.kicad_sch`, parts: readParts(source, notes), symbols: readSymbols(source), paper: paperOf(source.sheet) }
  })

  // ---------- the hierarchy ----------
  const byKey = new Map(sheets.map((s) => [FILE_KEY(s.source.name), s]))
  const childOf = (sym: SheetSymbol) => byKey.get(FILE_KEY(sym.file))
  // A sheet symbol is drawn when it leads to a sheet that is not already above it: a sheet that contains itself, directly or through others,
  // is cut there.
  // A sheet's file is shared by all its uses, so a symbol is cut wherever the files would make a loop: a depth-first walk over the files cuts each
  // symbol leading to a file still open above it. The walk starts at the sheets nothing names, then takes the others in the project's order, so
  // a loop through the top sheet (Top names Sub, Sub names Top) is cut below it.
  const cut = new Set<SheetSymbol>()
  const open = new Set<Sheet>()
  const done = new Set<Sheet>()
  const visit = (sheet: Sheet) => {
    open.add(sheet)
    for (const sym of sheet.symbols) {
      const child = childOf(sym)
      if (!child) continue
      if (open.has(child)) cut.add(sym)
      else if (!done.has(child)) visit(child)
    }
    open.delete(sheet)
    done.add(sheet)
  }
  const referencedBy = (keep: (sym: SheetSymbol) => boolean) => {
    const out = new Set<Sheet>()
    for (const s of sheets) for (const sym of s.symbols) {
      const child = childOf(sym)
      if (child && child !== s && keep(sym)) out.add(child)
    }
    return out
  }
  const named = referencedBy(() => true)
  for (const s of sheets) if (!named.has(s)) visit(s)
  for (const s of sheets) if (!done.has(s)) visit(s)
  // The top sheets are the ones no symbol left in names: every sheet is below one of them.
  const referenced = referencedBy((sym) => !cut.has(sym))
  const tops = sheets.filter((s) => !referenced.has(s))
  const hierarchical = sheets.some((s) => s.symbols.some((sym) => childOf(sym)))
  const missing = sheets.flatMap((s) => s.symbols.filter((sym) => !childOf(sym)).map((sym) => sym.file || sym.name))
  if (missing.length) notes.add("missing-sheets", (n) => ({ object: plural(n, "sheet symbol"), why: `These sheet symbols name schematics that were not among the files (${[...new Set(missing)].slice(0, 5).join(", ")}); they came across as empty sheets.` }), missing.length)
  const scope = scopeOf(input.project?.scope ?? "automatic", hierarchical, sheets)
  if (input.project?.scope === "strict") notes.once("strict", "the net identifier scope", "The project's scope is strict hierarchical (power ports local to their sheet); power ports came across as global, as in Altium's hierarchical scope.")

  // The KiCad root: the one top sheet, or a sheet of its own holding every top sheet when there are several (a flat project).
  const syntheticRoot = tops.length !== 1 || (tops.length === 1 && sheets.length > 1 && !hierarchical)
  // The root takes the project's name, as the board and project file do, so the three are read as one project; a root of its own takes another
  // when a sheet already has that name.
  // The root is found by that name, so it always takes it: a sheet below it (or beside it, under a root of its own) that has the name already
  // takes another file name, which nothing shows.
  const rootName = projectName.replace(/[^A-Za-z0-9_.-]+/g, "_") || "root"
  const rootFile = `${rootName}.kicad_sch`
  const rootSheet = syntheticRoot ? null : tops[0]
  for (const s of sheets) {
    if (s === rootSheet || s.file.toLowerCase() !== rootFile.toLowerCase()) continue
    let stem = `${rootName}_sheet`
    for (let i = 2; usedFiles.has(stem.toLowerCase()); i++) stem = `${rootName}_sheet${i}`
    usedFiles.add(stem.toLowerCase())
    s.file = `${stem}.kicad_sch`
  }
  if (rootSheet) rootSheet.file = rootFile
  const rootUuid = uuidFrom(`altium-sch:${projectName}:root`)

  // ---------- references, from the board's components ----------
  // Each board component names the schematic part it was made from by unique ids: the sheet symbols above it, then the part's own
  // (`\SHEETSYM\PART`, a channel of a repeated sheet as its index before the sheet symbol's id). The reference is the board's.
  const boardRef = new Map<string, string>()
  const boardByLast = new Map<string, string[]>()
  if (input.pcb && input.references) {
    input.pcb.components.forEach((c, i) => {
      const ref = input.references![i]
      if (!c.uniqueId || !ref) return
      boardRef.set(c.uniqueId.toUpperCase(), ref)
      const last = c.uniqueId.split("\\").pop()!.toUpperCase()
      ;(boardByLast.get(last) ?? boardByLast.set(last, []).get(last)!).push(ref)
    })
  }

  // ---------- net names, as Altium compares them ----------
  // Altium's net labels, ports and power ports name nets whatever their case (StatusLED_R and STATUSLED_R are one net); KiCad's do not. Each
  // name is written as the board spells it, else as it first appears.
  const spelling = new Map<string, string>()
  for (const raw of input.pcb?.nets ?? []) {
    const n = overbar(raw.trim())
    if (n && !spelling.has(n.toLowerCase())) spelling.set(n.toLowerCase(), n)
  }
  const canon = (name: string) => {
    const key = name.toLowerCase()
    const known = spelling.get(key)
    if (known !== undefined) return known
    spelling.set(key, name)
    return name
  }

  // ---------- instances: every use of every sheet, with its path of sheet uuids ----------
  interface Use {
    sheet: Sheet
    /** KiCad's path of the use: the root's uuid, then each sheet symbol's. */
    path: string[]
    /** Altium's unique ids of the sheet symbols above it, a channel's index before its symbol's id. */
    ids: string[]
    /** The sheet names of the path, the root's left out, as KiCad names a local net (`/Power/EN`). */
    names: string[]
    page: number
  }
  const uses: Use[] = []
  // A sheet symbol's uuid is its file's own (a sheet used twice has one file), and a use's path adds it to the path of the use it is drawn in.
  const symbolUuid = (owner: Sheet, sym: SheetSymbol, channel: number | null) => uuidFrom(`altium-sch:${projectName}:sheet:${owner.file}:${sym.record.index}:${sym.part}:${channel ?? ""}`)
  let page = 1
  const walked = new Set<SheetSymbol>()
  const walk = (sheet: Sheet, path: string[], ids: string[], depth: number, names: string[]) => {
    if (depth > 20) return
    uses.push({ sheet, path, ids, names, page: page++ })
    for (const sym of sheet.symbols) {
      const child = childOf(sym)
      if (!child || cut.has(sym)) continue
      walked.add(sym)
      const uid = sym.record.props.str("UNIQUEID").toUpperCase()
      const channels = sym.repeat ? range(sym.repeat.first, sym.repeat.last) : [null]
      for (const ch of channels) walk(child, [...path, symbolUuid(sheet, sym, ch)], [...ids, ch === null ? uid : `${ch}${uid}`], depth + 1, [...names, sym.repeat ? `${sym.repeat.name}${ch}` : sym.name || child.source.name])
    }
  }
  if (syntheticRoot) {
    page = 2
    tops.forEach((t) => walk(t, [rootUuid, uuidFrom(`altium-sch:${projectName}:top:${t.file}`)], [], 0, [t.source.name]))
  } else walk(tops[0], [rootUuid], [], 0, [])
  const cycles = cut.size
  if (cycles) notes.add("sheet-cycles", (k) => ({ object: plural(k, "sheet symbol"), why: "These sheet symbols lead back to a sheet above them, so the sheet would contain itself; they were left out." }), cycles)

  /** The reference of a part in one use: the board's, else its designator. */
  const unannotated = { n: 0 }
  // ---------- library symbols: one per designator, a unit per placed part ----------
  interface LibSymbol {
    id: string
    units: Map<number, Part>
    unitCount: number
  }
  const libs = new Map<string, LibSymbol[]>()
  const libOf = new Map<Part, LibSymbol>()
  const libIds = new Set<string>()
  for (const s of sheets) {
    for (const part of s.parts) {
      const annotated = part.designator && !part.designator.includes("?")
      const key = annotated ? `${part.designator}|${part.libReference}|${repeatedSheet(s, sheets) ? s.file : ""}` : `${s.file}|${part.record.index}`
      const list = libs.get(key) ?? libs.set(key, []).get(key)!
      let lib = list.find((l) => !l.units.has(part.unit))
      if (!lib) {
        const base = `${part.libReference || "Part"}_${part.designator || part.record.index}`.replace(/[^A-Za-z0-9_.+-]+/g, "_")
        let id = `Altium:${base}`
        for (let i = 2; libIds.has(id); i++) id = `Altium:${base}_${i}`
        libIds.add(id)
        lib = { id, units: new Map(), unitCount: 1 }
        list.push(lib)
      }
      lib.units.set(part.unit, part)
      lib.unitCount = Math.max(lib.unitCount, part.unit, part.units)
      libOf.set(part, lib)
    }
  }

  /** The board's reference of a part in one use, through its unique id. */
  const boardMatch = (part: Part, use: Use): string | null => {
    const uid = part.record.props.str("UNIQUEID").toUpperCase()
    if (!uid) return null
    const exact = boardRef.get([...use.ids, uid].join("\\"))
    if (exact) return exact
    const byLast = boardByLast.get(uid)
    return byLast && byLast.length === 1 ? byLast[0] : null
  }
  /** The reference of a part in one use: the board's (found through any unit of it: a board part names one), else its designator. */
  const referenceOf = (part: Part, use: Use): string => {
    const own = boardMatch(part, use)
    if (own) return own
    for (const other of libOf.get(part)?.units.values() ?? []) {
      const r = other !== part ? boardMatch(other, use) : null
      if (r) return r
    }
    const d = kicadReference(part.designator)
    if (!d || d.includes("?")) unannotated.n++
    return d || "U?"
  }

  // ---------- power symbols: one per net ----------
  const powerLibs = new Map<string, { id: string; style: number }>()

  // ---------- which placed part carries its footprint ----------
  // A part of several units has its footprint on one of them, the first placed (the one the board's footprint links to): the others are units
  // of the same part, not parts of their own waiting for a footprint.
  const footprintPart = new Map<LibSymbol, Part>()
  const usedReferences = new Set<string>()
  for (const u of uses) for (const part of u.sheet.parts) {
    const lib = libOf.get(part)
    if (lib && !footprintPart.has(lib)) footprintPart.set(lib, part)
  }

  // ---------- hidden pins the board says are joined ----------
  // Altium joins a hidden pin to the net it names (`HIDDENNETNAME`) or nothing; some files hide pins the board still has on a supply (a dual
  // MOSFET's sources on GND). Such a pin takes its pad's supply net from the board, when that net is a power port's and joins other pads.
  const powerNets = new Set<string>()
  for (const s of sheets) for (const r of s.source.records) if (r.type === SCH.powerPort && r.props.str("TEXT")) powerNets.add(canon(r.props.str("TEXT")).toLowerCase())
  const padNet = new Map<string, string>()
  const padsOnNet = new Map<string, number>()
  // The board's parts with no pads (a logo, a drawing), which the board leaves out of the bill of materials: their symbols say so too.
  const padless = new Set<string>()
  if (input.pcb && input.references) {
    const withPads = new Set(input.pcb.pads.filter((p) => isCopper(p.layer) || isPlane(p.layer) || p.layer === LAYER.multi).map((p) => p.component))
    input.references.forEach((ref, i) => {
      if (ref && !withPads.has(i)) padless.add(ref)
    })
    for (const pad of input.pcb.pads) {
      const ref = input.references[pad.component]
      const raw = input.pcb.nets[pad.net]
      if (!ref || raw === undefined) continue
      const net = overbar(raw.trim())
      padNet.set(`${ref}\u0000${pad.name}`, net)
      padsOnNet.set(net, (padsOnNet.get(net) ?? 0) + 1)
    }
  }
  const hiddenOnBoard = new Map<SchRecord, string>()
  let hiddenJoined = 0
  for (const u of uses) for (const part of u.sheet.parts) {
    const ref = referenceOf(part, u)
    for (const pin of part.children) {
      if (pin.type !== SCH.pin || hiddenOnBoard.has(pin) || !(pin.props.int("PINCONGLOMERATE") & 0x04) || pin.props.str("HIDDENNETNAME").trim() || pin.props.int("ELECTRICAL") === 7) continue
      const net = padNet.get(`${ref}\u0000${pinNumber(pin)}`)
      if (net && powerNets.has(net.toLowerCase()) && (padsOnNet.get(net) ?? 0) > 1) {
        hiddenOnBoard.set(pin, canon(net))
        hiddenJoined++
      }
    }
  }
  if (hiddenJoined) notes.add("hidden-joined", (k) => ({ object: plural(k, "hidden pin"), why: "These pins are hidden in the schematic and name no net, but the board has their pads on a supply; each joins that supply, as the board does." }), hiddenJoined)

  // A port or sheet entry of a harness type carries a harness, whose signals no record of the sheet names: they are not joined through it.
  const harnessed = sheets.reduce((n, s) => n + s.source.records.filter((r) => (r.type === SCH.port || r.type === SCH.sheetEntry) && r.props.str("HARNESSTYPE").trim()).length, 0)
  notes.add("harness-ports", (k) => ({ object: plural(k, "harness port or sheet entry", "harness ports and sheet entries"), why: "These carry an Altium signal harness, which has no counterpart in the editor: the nets the harness carries are not joined through them, so their pins can differ from the board." }), harnessed)

  // ---------- local names the board joins ----------
  // Below the global scope a net label names a net on its own sheet only, but Altium's board has one net of a name: the local nets of one name on
  // two sheets are one net there (ERC reports them as Duplicate Nets), unless the project appends the sheet number to local nets. Such a name is
  // written global when the board has pads of parts on two of its sheets on that net, or, with no board, as Altium's board would have it. Names a
  // port, a sheet entry or a power port also gives go through the hierarchy or are global already, and a sheet used twice keeps its nets apart.
  const sharedLocal = new Set<string>()
  if (scope !== "global" && input.project?.design.get("appendsheetnumbertolocalnets") !== "1") {
    const sheetsOf = new Map<string, Set<Sheet>>()
    const travels = new Set<string>()
    for (const s of sheets) {
      for (const r of s.source.records) {
        const own = r.type === SCH.netLabel ? r.props.str("TEXT") : r.type === SCH.port || r.type === SCH.sheetEntry ? r.props.str("NAME") : r.type === SCH.powerPort ? r.props.str("TEXT") : ""
        const key = own.trim().toLowerCase()
        if (!key || key.includes("[")) continue
        if (r.type !== SCH.netLabel) travels.add(key)
        else if (r.owner < 0) (sheetsOf.get(key) ?? sheetsOf.set(key, new Set()).get(key)!).add(s)
      }
    }
    const onBoard = new Map<string, Set<string>>()
    for (const [pad, net] of padNet) (onBoard.get(net.toLowerCase()) ?? onBoard.set(net.toLowerCase(), new Set()).get(net.toLowerCase())!).add(pad.split("\u0000")[0])
    for (const [key, on] of sheetsOf) {
      if (on.size < 2 || travels.has(key)) continue
      const once = [...on].map((s) => uses.filter((u) => u.sheet === s)).filter((list) => list.length === 1)
      if (once.length !== on.size) continue
      const refs = onBoard.get(key)
      const joined = !input.pcb || (!!refs && once.filter(([u]) => u.sheet.parts.some((p) => refs.has(referenceOf(p, u)))).length >= 2)
      if (joined) sharedLocal.add(key)
    }
  }
  unannotated.n = 0

  // ---------- each file ----------
  const files: GeneratedFile[] = []
  const localNames = new Map<string, Set<string>>()
  /** A name a label, a port or a sheet's pin gives a net on one use of a sheet, as KiCad names it there (`/Power/EN`). */
  const nameAt = (text: string, u: Use) => (localNames.get(text) ?? localNames.set(text, new Set()).get(text)!).add(`/${u.names.map((n) => `${n}/`).join("")}${text}`)
  const globalNames = new Set<string>()
  let pwr = 1
  let snapped = 0
  let repeatedChannels = 0
  const written = new Set<Sheet>()
  for (const sheet of sheets) {
    if (written.has(sheet)) continue
    written.add(sheet)
    const sheetUses = uses.filter((u) => u.sheet === sheet)
    if (!sheetUses.length) continue
    const H = sheet.paper.portrait ? sheet.paper.w : sheet.paper.h
    const P = (x: number, y: number): [number, number] => [r4(x), r4(H - y)]
    const isRoot = !syntheticRoot && sheet === tops[0]
    const fileUuid = isRoot ? rootUuid : uuidFrom(`altium-sch:${projectName}:file:${sheet.file}`)
    let n = 0
    const uuid = (kind: string) => q(uuidFrom(`altium-sch:${projectName}:${sheet.file}:${kind}:${n++}`))
    const items: Sx[] = []
    const usedLibs = new Set<LibSymbol>()
    const usedPower = new Set<string>()
    const recs = sheet.source.records
    const free = recs.filter((r) => r.owner < 0)
    const tips = sheet.parts.flatMap((p) => p.tips)

    // Wires and junctions.
    const wireEnds: Vec[] = []
    const segments: [Vec, Vec][] = []
    const wireSegs: [Vec, Vec][] = []
    const busSegs: [Vec, Vec][] = []
    for (const r of free) {
      if (r.type !== SCH.wire && r.type !== SCH.bus) continue
      const pts = points(r.props)
      for (let i = 0; i + 1 < pts.length; i++) {
        segments.push([pts[i], pts[i + 1]])
        ;(r.type === SCH.wire ? wireSegs : busSegs).push([pts[i], pts[i + 1]])
      }
      for (let i = 0; i + 1 < pts.length; i++) {
        if (Math.abs(pts[i].x - pts[i + 1].x) < 1e-6 && Math.abs(pts[i].y - pts[i + 1].y) < 1e-6) continue
        items.push([r.type === SCH.wire ? "wire" : "bus", ["pts", ["xy", ...P(pts[i].x, pts[i].y)], ["xy", ...P(pts[i + 1].x, pts[i + 1].y)]], ["stroke", ["width", 0], ["type", "default"]], ["uuid", uuid("wire")]])
      }
      if (r.type === SCH.wire && pts.length) wireEnds.push(pts[0], pts[pts.length - 1])
    }
    // Altium joins a label, a port or a power port to a wire it touches, the wire's width included; KiCad only to one its point is on. A point
    // within half a small wire (5 mils) of a wire is put on it.
    const onWire = (p: Vec): Vec => {
      let best = p
      let bd = 0.13
      for (const [a, b] of segments) {
        const dx = b.x - a.x
        const dy = b.y - a.y
        const len2 = dx * dx + dy * dy
        const t = len2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0
        const c = { x: a.x + t * dx, y: a.y + t * dy }
        const d = Math.hypot(c.x - p.x, c.y - p.y)
        if (d < 1e-9) return p
        if (d < bd) {
          bd = d
          best = c
        }
      }
      if (best !== p) snapped++
      return best
    }
    const at = (r: SchRecord) => onWire({ x: coord(r.props, "LOCATION.X"), y: coord(r.props, "LOCATION.Y") })
    for (const r of free) {
      if (r.type === SCH.junction) items.push(["junction", ["at", ...P(coord(r.props, "LOCATION.X"), coord(r.props, "LOCATION.Y"))], ["diameter", 0], ["color", 0, 0, 0, 0], ["uuid", uuid("junction")]])
      else if (r.type === SCH.busEntry) {
        const a = { x: coord(r.props, "LOCATION.X"), y: coord(r.props, "LOCATION.Y") }
        const b = { x: coord(r.props, "CORNER.X"), y: coord(r.props, "CORNER.Y") }
        items.push(["bus_entry", ["at", ...P(a.x, a.y)], ["size", r4(b.x - a.x), r4(a.y - b.y)], ["stroke", ["width", 0], ["type", "default"]], ["uuid", uuid("busentry")]])
      }
    }
    const near = (a: Vec, b: Vec) => Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01
    const terminal = (p: Vec) => wireEnds.some((e) => near(e, p)) || tips.some((t) => near(t, p))
    // Altium joins a wire (or a bus) that ends on the side of another, junction or not; a file may hold no junction there. One is drawn, which is
    // what joins an end to a side in Cherry Blossom.
    const dots = free.filter((r) => r.type === SCH.junction).map((r) => ({ x: coord(r.props, "LOCATION.X"), y: coord(r.props, "LOCATION.Y") }))
    const inside = (p: Vec, [a, b]: [Vec, Vec]) => {
      const dx = b.x - a.x
      const dy = b.y - a.y
      const len = Math.hypot(dx, dy)
      if (len < 1e-9 || near(p, a) || near(p, b)) return false
      const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / (len * len)
      return t > 0 && t < 1 && Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx) / len < 0.005
    }
    for (const segs of [wireSegs, busSegs]) {
      for (const p of segs.flat()) {
        if (dots.some((d) => near(d, p)) || !segs.some((s) => inside(p, s))) continue
        dots.push(p)
        items.push(["junction", ["at", ...P(p.x, p.y)], ["diameter", 0], ["color", 0, 0, 0, 0], ["uuid", uuid("junction")]])
      }
    }

    // Labels: net labels, ports, power ports.
    const label = (as: "label" | "global_label" | "hierarchical_label", raw: string, at: Vec, angle: number, given: string | null) => {
      // A bus label keeps its range as written; the case of every name follows the project's spelling.
      const text = /\[/.test(raw) ? raw : canon(raw)
      const shared = as === "label" && sharedLocal.has(text.toLowerCase())
      const kind = shared ? "global_label" : as
      const shape = shared ? "passive" : given
      if (kind === "global_label") globalNames.add(text)
      else for (const u of sheetUses) nameAt(text, u)
      const justify = angle === 180 || angle === 270 ? "right" : "left"
      const node: Sx[] = [kind, q(text)]
      if (shape) node.push(["shape", shape])
      node.push(["at", ...P(at.x, at.y), angle], ["fields_autoplaced", "yes"], ["effects", FONT, ["justify", justify, ...(kind === "label" ? ["bottom"] : [])]], ["uuid", uuid("label")])
      if (kind === "global_label") node.push(["property", q("Intersheetrefs"), q("${INTERSHEET_REFS}"), ["at", ...P(at.x, at.y), 0], ["effects", FONT, ["hide", "yes"]]])
      items.push(node)
    }
    const netLabelKind = scope === "global" ? "global_label" : "label"
    for (const r of free) {
      if (r.type !== SCH.netLabel) continue
      const text = r.props.str("TEXT")
      if (!text) continue
      label(netLabelKind, text, at(r), 90 * r.props.int("ORIENTATION"), netLabelKind === "global_label" ? "passive" : null)
    }
    for (const r of free) {
      if (r.type !== SCH.port) continue
      const name = r.props.str("NAME")
      if (!name) continue
      const style = r.props.int("STYLE")
      const vertical = style >= 4
      const raw = { x: coord(r.props, "LOCATION.X"), y: coord(r.props, "LOCATION.Y") }
      const width = coord(r.props, "WIDTH")
      const start = onWire(raw)
      const end = onWire(vertical ? { x: raw.x, y: raw.y + width } : { x: raw.x + width, y: raw.y })
      const atStart = terminal(start)
      const atEnd = terminal(end)
      const at = atStart || !atEnd ? start : end
      const angle = vertical ? (atStart || !atEnd ? 270 : 90) : atStart || !atEnd ? 180 : 0
      const shape = PORT_SHAPES[r.props.int("IOTYPE")] ?? "passive"
      const kind = scope === "hierarchical" ? (tops.includes(sheet) ? "label" : "hierarchical_label") : "global_label"
      label(kind, name, at, angle, kind === "label" ? null : shape)
      if (atStart && atEnd) {
        items.push(["wire", ["pts", ["xy", ...P(start.x, start.y)], ["xy", ...P(end.x, end.y)]], ["stroke", ["width", 0], ["type", "default"]], ["uuid", uuid("wire")]])
      }
    }
    for (const r of free) {
      if (r.type !== SCH.powerPort) continue
      const net = canon(r.props.str("TEXT"))
      if (!net) continue
      globalNames.add(net)
      const style = r.props.int("STYLE")
      let lib = powerLibs.get(net)
      if (!lib) {
        lib = { id: `power:${net.replace(/[^A-Za-z0-9_.+-]+/g, "_")}_${powerLibs.size + 1}`, style }
        powerLibs.set(net, lib)
      }
      usedPower.add(net)
      const pos = at(r)
      const angle = [270, 0, 90, 180][r.props.int("ORIENTATION")] ?? 0
      const ref = `#PWR${String(pwr++).padStart(3, "0")}`
      const symbolNode: Sx[] = [
        "symbol",
        ["lib_id", q(lib.id)],
        ["at", ...P(pos.x, pos.y), angle],
        ["unit", 1],
        ["exclude_from_sim", "no"],
        ["in_bom", "yes"],
        ["on_board", "yes"],
        ["dnp", "no"],
        ["uuid", uuid("power")],
        ["property", q("Reference"), q(ref), ["at", ...P(pos.x, pos.y), 0], ["effects", FONT, ["hide", "yes"]]],
        ["property", q("Value"), q(net), ["at", ...P(pos.x, pos.y + 2.54), 0], ["effects", FONT, ...(r.props.bool("SHOWNETNAME", true) ? [] : [["hide", "yes"] as Sx[]])]],
        ["property", q("Footprint"), q(""), ["at", ...P(pos.x, pos.y), 0], ["effects", FONT, ["hide", "yes"]]],
        ["property", q("Datasheet"), q(""), ["at", ...P(pos.x, pos.y), 0], ["effects", FONT, ["hide", "yes"]]],
        ["property", q("Description"), q(""), ["at", ...P(pos.x, pos.y), 0], ["effects", FONT, ["hide", "yes"]]],
        ["pin", q("1"), ["uuid", uuid("pin")]],
        ["instances", ["project", q(projectName), ...sheetUses.map((u): Sx[] => ["path", q(`/${u.path.join("/")}`), ["reference", q(ref)], ["unit", 1]])]],
      ]
      items.push(symbolNode)
    }

    // No-ERC marks on pins, as KiCad's no-connect flags; one anywhere else marks nothing that KiCad has.
    let looseNoErc = 0
    for (const r of free) {
      if (r.type !== SCH.noErc) continue
      const at = { x: coord(r.props, "LOCATION.X"), y: coord(r.props, "LOCATION.Y") }
      if (tips.some((t) => near(t, at)) && !wireEnds.some((e) => near(e, at))) items.push(["no_connect", ["at", ...P(at.x, at.y)], ["uuid", uuid("nc")]])
      else looseNoErc++
    }
    if (looseNoErc) notes.add("no-erc", (k) => ({ object: plural(k, "No ERC mark"), why: "These marks are not on a pin, and the editor's no-connect flag only marks pins, so they were left out." }), looseNoErc)

    // Free texts and drawings of the sheet.
    for (const r of free) items.push(...sheetGraphic(r, P, uuid, notes))

    // Parts.
    for (const part of sheet.parts) {
      const lib = libOf.get(part)!
      usedLibs.add(lib)
      const refs = sheetUses.map((u) => referenceOf(part, u))
      for (const r of refs) usedReferences.add(r)
      const at = part.location
      const fields: Sx[] = []
      const field = (name: string, value: string, rec: SchRecord | null, hidden: boolean) => {
        const pos = rec ? { x: coord(rec.props, "LOCATION.X"), y: coord(rec.props, "LOCATION.Y") } : at
        const { angle, justify } = rec ? textPlacement(rec.props) : { angle: 0, justify: ["justify"] as Sx[] }
        fields.push(["property", q(name), q(value), ["at", ...P(pos.x, pos.y), angle], ["effects", FONT, ...(justify.length > 1 ? [justify] : []), ...(hidden ? [["hide", "yes"] as Sx[]] : [])]])
      }
      const designatorRec = part.children.find((c) => c.type === SCH.designator) ?? null
      field("Reference", refs[0], designatorRec, designatorRec ? designatorRec.props.bool("ISHIDDEN") : true)
      const commentRec = part.parameters.find((p) => /^comment$/i.test(p.name))?.record ?? null
      field("Value", part.value, commentRec, commentRec ? commentRec.props.bool("ISHIDDEN") : true)
      // A graphical part (a logo, a note drawn as a part) is never put on the board, so it names no footprint.
      const graphical = part.record.props.int("COMPONENTKIND", 0) === 2
      field("Footprint", part.footprint && footprintPart.get(lib) === part && !graphical ? `Altium:${part.footprint}` : "", null, true)
      field("Datasheet", "", null, true)
      field("Description", part.description, null, true)
      const taken = new Set(["reference", "value", "footprint", "datasheet", "description", "comment"])
      for (const p of part.parameters) {
        const key = p.name.trim()
        if (!key || taken.has(key.toLowerCase()) || !p.text || p.text.startsWith("=") || p.text === "*") continue
        taken.add(key.toLowerCase())
        field(key, p.text, p.record, true)
      }
      const pins = part.children.filter((c) => c.type === SCH.pin)
      items.push([
        "symbol",
        ["lib_id", q(lib.id)],
        ["at", ...P(at.x, at.y), 0],
        ["unit", lib.unitCount > 1 ? part.unit : 1],
        ["exclude_from_sim", "no"],
        ["in_bom", outOfBom(part.record.props) || refs.every((r) => padless.has(r)) ? "no" : "yes"],
        ["on_board", graphical ? "no" : "yes"],
        ["dnp", "no"],
        ["uuid", uuid("symbol")],
        ...fields,
        ...pins.map((p): Sx[] => ["pin", q(pinNumber(p)), ["uuid", uuid("pin")]]),
        ["instances", ["project", q(projectName), ...sheetUses.map((u, i): Sx[] => ["path", q(`/${u.path.join("/")}`), ["reference", q(refs[i])], ["unit", lib.unitCount > 1 ? part.unit : 1]])]],
      ])
    }

    // Sheet symbols.
    for (const sym of sheet.symbols) {
      const child = childOf(sym)
      // A sheet symbol naming a schematic that was not given, or leading back to a sheet above it, is left out (a note says which); its
      // entries' wires end at nothing.
      if (!child || !walked.has(sym)) continue
      const channels = sym.repeat ? range(sym.repeat.first, sym.repeat.last) : [null]
      const entryAt = (loc: Vec, e: SheetSymbol["entries"][number]): Vec =>
        e.side === 1 ? { x: loc.x + sym.size.x, y: loc.y - e.distance } : e.side === 2 ? { x: loc.x + e.distance, y: loc.y } : e.side === 3 ? { x: loc.x + e.distance, y: loc.y - sym.size.y } : { x: loc.x, y: loc.y - e.distance }
      // A repeated sheet's channels are drawn one under the other, below where Altium draws the one symbol, and joined by labels: a repeated
      // entry (`Repeat(X)`) of channel n is the net of the label on the wire or bus at it with n after it (a wire labelled VOUT, or a bus
      // VOUT[32..1], gives VOUT28 to channel 28), or Xn when nothing names it; any other entry the net its wire has there (named for it when it
      // has no name), the same for every channel.
      const shared = new Map<string, string>()
      const base = new Map<string, string>()
      if (sym.repeat) {
        for (const e of sym.entries) {
          if (e.repeat) {
            const named = netNameAt(entryAt(sym.location, e), [...wireSegs, ...busSegs], free, near, true)
            base.set(e.name, named ? named.replace(/\s*\[[^\]]*\]\s*$/, "") : e.name)
            continue
          }
          const p = entryAt(sym.location, e)
          const name = netNameAt(p, wireSegs, free, near) ?? `${sym.repeat.name}_${e.name}`
          shared.set(e.name, name)
          label("label", name, p, e.side === 1 ? 0 : e.side === 2 ? 90 : e.side === 3 ? 270 : 180, null)
        }
        repeatedChannels += channels.length
      }
      channels.forEach((ch, k) => {
        // The files of a sheet symbol that names several are drawn one under the other too, each a use of its sheet.
        const slot = sym.part * channels.length + k + (sym.repeat ? 1 : 0)
        const dy = slot * (sym.size.y + 5.08)
        const loc = { x: sym.location.x, y: sym.location.y - dy }
        const name = sym.repeat ? `${sym.repeat.name}${ch}` : sym.name || child.source.name
        const node: Sx[] = [
          "sheet",
          ["at", ...P(loc.x, loc.y)],
          ["size", r4(Math.max(sym.size.x, 2.54)), r4(Math.max(sym.size.y, 2.54))],
          ["fields_autoplaced", "no"],
          ["stroke", ["width", 0.1524], ["type", "solid"]],
          ["fill", ["color", 0, 0, 0, 0.0]],
          ["uuid", q(symbolUuid(sheet, sym, ch))],
          ["property", q("Sheetname"), q(name), ["at", ...P(loc.x, loc.y + 0.7), 0], ["effects", FONT, ["justify", "left", "bottom"]]],
          ["property", q("Sheetfile"), q(child.file), ["at", ...P(loc.x, loc.y - sym.size.y - 0.7), 0], ["effects", FONT, ["justify", "left", "top"], ["hide", "yes"]]],
        ]
        for (const e of sym.entries) {
          const pos = entryAt(loc, e)
          const angle = e.side === 1 ? 0 : e.side === 2 ? 90 : e.side === 3 ? 270 : 180
          if (!/\[/.test(e.name)) for (const u of sheetUses) nameAt(canon(e.name), u)
          node.push(["pin", q(/\[/.test(e.name) ? e.name : canon(e.name)), PORT_SHAPES[e.io] ?? "passive", ["at", ...P(pos.x, pos.y), angle], ["uuid", uuid("sheetpin")], ["effects", FONT, ["justify", e.side === 1 ? "left" : "right"]]])
          if (sym.repeat) label("label", e.repeat ? `${base.get(e.name)}${ch}` : shared.get(e.name)!, pos, angle, null)
        }
        node.push(["instances", ["project", q(projectName), ...sheetUses.map((u): Sx[] => ["path", q(`/${u.path.join("/")}`), ["page", q(String(uses.find((x) => x.path.join("/") === [...u.path, symbolUuid(sheet, sym, ch)].join("/"))?.page ?? 2))]])]])
        items.push(node)
      })
    }

    // The library symbols this file uses.
    const libNodes: Sx[] = []
    for (const lib of usedLibs) libNodes.push(libSymbol(lib.id, lib.units, lib.unitCount, canon, hiddenOnBoard))
    for (const net of usedPower) libNodes.push(powerSymbol(powerLibs.get(net)!.id, net, powerLibs.get(net)!.style))

    const paper: Sx[] = sheet.paper.custom ? ["paper", q("User"), r4(sheet.paper.w), r4(sheet.paper.h)] : ["paper", q(sheet.paper.name), ...(sheet.paper.portrait ? ["portrait"] : [])]
    const root: Sx[] = ["kicad_sch", ["version", 20250114], ["generator", q("cherryblossom")], ["generator_version", q("9.0")], ["uuid", q(fileUuid)], paper, ["lib_symbols", ...libNodes], ...items]
    if (isRoot) root.push(["sheet_instances", ["path", q("/"), ["page", q("1")]]])
    root.push(["embedded_fonts", "no"])
    files.push({ path: sheet.file, text: render(root) })
  }
  if (repeatedChannels) notes.once("channels", "repeated sheets", "Each channel of a repeated sheet symbol is drawn as a sheet of its own, one under the other, joined to the sheet above by labels: a repeated entry of channel n to the net with n after its name, as Altium joins it.")
  if (snapped) notes.add("snapped", (k) => ({ object: plural(k, "label or port", "labels and ports"), why: "These sat just off a wire (Altium joins what touches a wire's width); each was moved onto the wire, by less than 5 mils, so it joins it in the editor too." }), snapped)
  if (unannotated.n) notes.add("unannotated", (k) => ({ object: plural(k, "part"), why: "These parts have no designator on the board or in the schematic (R?), so they keep Altium's unannotated one." }), unannotated.n)

  // ---------- the root of a flat project ----------
  if (syntheticRoot) {
    const items: Sx[] = []
    tops.forEach((t, i) => {
      const x = 25.4 + (i % 4) * 63.5
      const y = 25.4 + Math.floor(i / 4) * 38.1
      const sheetUuid = uuidFrom(`altium-sch:${projectName}:top:${t.file}`)
      const use = uses.find((u) => u.path.length === 2 && u.path[1] === sheetUuid)
      items.push([
        "sheet",
        ["at", x, y],
        ["size", 50.8, 25.4],
        ["fields_autoplaced", "no"],
        ["stroke", ["width", 0.1524], ["type", "solid"]],
        ["fill", ["color", 0, 0, 0, 0.0]],
        ["uuid", q(sheetUuid)],
        ["property", q("Sheetname"), q(t.source.name), ["at", x, y - 0.7, 0], ["effects", FONT, ["justify", "left", "bottom"]]],
        ["property", q("Sheetfile"), q(t.file), ["at", x, y + 26.1, 0], ["effects", FONT, ["justify", "left", "top"], ["hide", "yes"]]],
        ["instances", ["project", q(projectName), ["path", q(`/${rootUuid}`), ["page", q(String(use?.page ?? i + 2))]]]],
      ])
    })
    const root: Sx[] = ["kicad_sch", ["version", 20250114], ["generator", q("cherryblossom")], ["generator_version", q("9.0")], ["uuid", q(rootUuid)], ["paper", q("A4")], ["lib_symbols"], ...items, ["sheet_instances", ["path", q("/"), ["page", q("1")]]], ["embedded_fonts", "no"]]
    files.unshift({ path: rootFile, text: render(root) })
  } else {
    const i = files.findIndex((f) => f.path === rootFile)
    if (i > 0) files.unshift(...files.splice(i, 1))
  }
  const netNames = new Map<string, string>()
  // A name on several sheets is the net KiCad names after its label on the highest sheet (the shortest path), when one sheet alone is highest.
  for (const [text, paths] of localNames) {
    if (globalNames.has(text)) continue
    const depth = (path: string) => path.split("/").length
    const least = Math.min(...[...paths].map(depth))
    const top = [...paths].filter((path) => depth(path) === least)
    if (top.length === 1) netNames.set(text.toLowerCase(), top[0])
  }
  return { files, netNames, references: usedReferences }
}

/**
 * The name of the net a wire carries at `p` on a sheet: a power port's, else a net label's, else a port's, found by following the wires from
 * `p` (a wire joins another at its ends, or where its end lies on it). Null for a net nothing names.
 */
function netNameAt(p: Vec, wires: [Vec, Vec][], free: SchRecord[], near: (a: Vec, b: Vec) => boolean, labelsOnly = false): string | null {
  const onSeg = (q: Vec, [a, b]: [Vec, Vec]) => {
    const dx = b.x - a.x
    const dy = b.y - a.y
    const len2 = dx * dx + dy * dy
    const t = len2 ? Math.max(0, Math.min(1, ((q.x - a.x) * dx + (q.y - a.y) * dy) / len2)) : 0
    return Math.hypot(a.x + t * dx - q.x, a.y + t * dy - q.y) < 0.13
  }
  const group = new Set<number>()
  const todo: number[] = []
  wires.forEach((w, i) => {
    if (onSeg(p, w)) {
      group.add(i)
      todo.push(i)
    }
  })
  while (todo.length) {
    const [a, b] = wires[todo.pop()!]
    wires.forEach((w, i) => {
      if (group.has(i)) return
      if (onSeg(a, w) || onSeg(b, w) || onSeg(w[0], [a, b]) || onSeg(w[1], [a, b])) {
        group.add(i)
        todo.push(i)
      }
    })
  }
  const on = (q: Vec) => near(q, p) || [...group].some((i) => onSeg(q, wires[i]))
  const at = (r: SchRecord) => ({ x: coord(r.props, "LOCATION.X"), y: coord(r.props, "LOCATION.Y") })
  if (labelsOnly) return free.find((r) => r.type === SCH.netLabel && on(at(r)) && r.props.str("TEXT"))?.props.str("TEXT") ?? null
  for (const type of [SCH.powerPort, SCH.netLabel]) {
    const hit = free.find((r) => r.type === type && on(at(r)) && r.props.str("TEXT"))
    if (hit) return hit.props.str("TEXT")
  }
  const port = free.find((r) => r.type === SCH.port && on(at(r)) && r.props.str("NAME"))
  return port ? port.props.str("NAME") : null
}

const range = (a: number, b: number) => {
  const out: number[] = []
  for (let i = Math.min(a, b); i <= Math.max(a, b) && out.length < 256; i++) out.push(i)
  return out
}

/** Whether a sheet is the child of a repeated sheet symbol (its parts are one set of units per channel, not per designator). */
function repeatedSheet(s: Sheet, sheets: Sheet[]): boolean {
  return sheets.some((p) => p.symbols.some((sym) => sym.repeat && FILE_KEY(sym.file) === FILE_KEY(s.source.name)))
}

/** The net identifier scope the project's setting and contents make. */
function scopeOf(setting: NetScope, hierarchical: boolean, sheets: Sheet[]): "hierarchical" | "flat" | "global" {
  if (setting === "flat") return "flat"
  if (setting === "global") return "global"
  if (setting === "hierarchical" || setting === "strict") return hierarchical ? "hierarchical" : "flat"
  // Automatic: hierarchical with sheet symbols, flat with ports, global otherwise.
  if (hierarchical) return "hierarchical"
  if (sheets.some((s) => s.source.records.some((r) => r.type === SCH.port))) return "flat"
  return sheets.length > 1 ? "global" : "flat"
}

function paperOf(sheet: Props | null): Sheet["paper"] {
  const portrait = sheet?.int("WORKSPACEORIENTATION") === 1
  if (sheet?.bool("USECUSTOMSHEET")) {
    const w = Math.max(coord(sheet, "CUSTOMX"), 50)
    const h = Math.max(coord(sheet, "CUSTOMY"), 50)
    return { name: "User", w, h, portrait: false, custom: true }
  }
  const [name, w, h] = PAPER[sheet?.int("SHEETSTYLE") ?? 0] ?? PAPER[0]
  return { name, w, h, portrait, custom: false }
}

const points = (p: Props): Vec[] => {
  const out: Vec[] = []
  // A count past the points the record has (a damaged file) ends at the last one, rather than adding points at the origin or running on. Altium
  // leaves out a coordinate of 0, so a point is missing only when none of its four keys is there.
  const n = p.int("LOCATIONCOUNT")
  const there = (i: number) => [`X${i}`, `X${i}_FRAC`, `Y${i}`, `Y${i}_FRAC`].some((k) => p.has(k))
  for (let i = 1; i <= n && there(i); i++) out.push({ x: coord(p, `X${i}`), y: coord(p, `Y${i}`) })
  return out
}

/** A pin's number as KiCad takes one (Altium's designator, trimmed). */
const pinNumber = (pin: SchRecord) => pin.props.str("DESIGNATOR").trim() || pin.props.str("NAME").trim() || "?"

/** The parts of a sheet with the records each owns for its current unit and display mode, found through the owners of owners. */
function readParts(sheet: AltiumSheet, notes: Notes): Part[] {
  const byIndex = new Map(sheet.records.map((r) => [r.index, r]))
  const topOwner = (r: SchRecord): SchRecord | null => {
    let cur: SchRecord | undefined = r
    for (let i = 0; i < 10 && cur && cur.owner >= 0; i++) {
      const o = byIndex.get(cur.owner)
      if (!o) return null
      if (o.type === SCH.component) return o
      cur = o
    }
    return null
  }
  const owned = new Map<number, SchRecord[]>()
  for (const r of sheet.records) {
    if (r.owner < 0) continue
    const o = topOwner(r)
    if (o) (owned.get(o.index) ?? owned.set(o.index, []).get(o.index)!).push(r)
  }
  const parts: Part[] = []
  let ieee = 0
  for (const r of sheet.records) {
    if (r.type !== SCH.component) continue
    const p = r.props
    const unit = Math.max(1, p.int("CURRENTPARTID", 1))
    const mode = p.int("DISPLAYMODE")
    const all = owned.get(r.index) ?? []
    // A part's records for its own unit and display mode, and those common to every unit (part id 0 or -1); parameters and designators whatever their unit.
    const children = all.filter((c) => c.type === SCH.designator || c.type === SCH.parameter || c.type === SCH.implementation || c.type === SCH.implementationList || ((c.ownerPart <= 0 || c.ownerPart === unit) && c.displayMode === mode))
    ieee += children.filter((c) => c.type === SCH.ieee).length
    const designator = children.find((c) => c.type === SCH.designator)?.props.str("TEXT") ?? ""
    const parameters = children.filter((c) => c.type === SCH.parameter && c.owner === r.index).map((c) => ({ name: c.props.str("NAME"), text: c.props.str("TEXT"), record: c }))
    const comment = parameters.find((x) => /^comment$/i.test(x.name))?.text ?? ""
    const valueParam = parameters.find((x) => /^value$/i.test(x.name))?.text ?? ""
    const value = comment && !comment.startsWith("=") ? comment : comment.startsWith("=") ? (parameters.find((x) => x.name.toLowerCase() === comment.slice(1).toLowerCase())?.text ?? valueParam) : valueParam || p.str("LIBREFERENCE")
    const impl = children.filter((c) => c.type === SCH.implementation && /PCBLIB/i.test(c.props.str("MODELTYPE")))
    const footprint = (impl.find((c) => c.props.bool("ISCURRENT")) ?? impl[0])?.props.str("MODELNAME") ?? ""
    const location = { x: coord(p, "LOCATION.X"), y: coord(p, "LOCATION.Y") }
    const tips = children.filter((c) => c.type === SCH.pin).map((c) => pinTip(c))
    parts.push({
      record: r,
      children,
      designator,
      unit,
      units: Math.max(1, p.int("PARTCOUNT", 2) - 1),
      libReference: p.str("LIBREFERENCE"),
      description: p.str("COMPONENTDESCRIPTION"),
      value: value || p.str("LIBREFERENCE"),
      footprint,
      parameters,
      location,
      tips,
    })
  }
  if (ieee) notes.add("ieee", (n) => ({ object: plural(n, "IEEE symbol"), why: "Altium's IEEE symbols inside parts (the small marks for a clock, a Schmitt input and the like) have no counterpart and were left out of the parts' drawings." }), ieee)
  return parts
}

/** Where a pin meets wires: its body end moved out by its length the way it points. */
function pinTip(pin: SchRecord): Vec {
  const p = pin.props
  const x = coord(p, "LOCATION.X")
  const y = coord(p, "LOCATION.Y")
  const len = coord(p, "PINLENGTH")
  switch (p.int("PINCONGLOMERATE") & 3) {
    case 0:
      return { x: x + len, y }
    case 1:
      return { x, y: y + len }
    case 2:
      return { x: x - len, y }
    default:
      return { x, y: y - len }
  }
}

function readSymbols(sheet: AltiumSheet): SheetSymbol[] {
  const out: SheetSymbol[] = []
  for (const r of sheet.records) {
    if (r.type !== SCH.sheetSymbol) continue
    const own = sheet.records.filter((c) => c.owner === r.index)
    const name = own.find((c) => c.type === SCH.sheetName)?.props.str("TEXT") ?? ""
    const files = (own.find((c) => c.type === SCH.fileName)?.props.str("TEXT") ?? "").split(";").map((f) => f.trim()).filter(Boolean)
    const rep = /^\s*repeat\s*\(\s*([^,]+?)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)\s*$/i.exec(name)
    ;(files.length ? files : [""]).forEach((file, part) => out.push({
      record: r,
      part,
      name: files.length > 1 ? `${name}_${part + 1}` : name,
      file,
      repeat: rep ? { name: rep[1], first: Number(rep[2]), last: Number(rep[3]) } : null,
      location: { x: coord(r.props, "LOCATION.X"), y: coord(r.props, "LOCATION.Y") },
      size: { x: coord(r.props, "XSIZE"), y: coord(r.props, "YSIZE") },
      entries: own
        .filter((c) => c.type === SCH.sheetEntry)
        .map((c) => ({
          name: c.props.str("NAME").replace(/^\s*repeat\s*\(\s*([^)]+?)\s*\)\s*$/i, "$1"),
          side: c.props.int("SIDE"),
          distance: Math.round((c.props.int("DISTANCEFROMTOP") * 100 + c.props.int("DISTANCEFROMTOP_FRAC1") / 10000) * 0.0254 * 1e5) / 1e5,
          io: c.props.int("IOTYPE"),
          repeat: /^\s*repeat\s*\(/i.test(c.props.str("NAME")),
        })),
    }))
  }
  return out
}

// ---------- drawings ----------

const DEG = Math.PI / 180

/** The drawing of one record in a frame (`P` maps Altium's sheet coordinates to the frame's), as KiCad's graphic nodes; nothing for what it has none for. */
function drawing(r: SchRecord, P: (x: number, y: number) => [number, number], lib: boolean): Sx[] {
  const p = r.props
  const width = Math.max(0, lineWidth(p))
  const stroke: Sx[] = ["stroke", ["width", width], ["type", p.int("LINESTYLE", p.int("LINESTYLEEXT")) === 1 ? "dash" : p.int("LINESTYLE", p.int("LINESTYLEEXT")) === 2 ? "dot" : "default"]]
  const fill = (solid: boolean): Sx[] => ["fill", ["type", solid ? (lib ? "background" : "color") : "none"], ...(solid && !lib ? [["color", ...rgb(p.int("AREACOLOR"))] as Sx[]] : [])]
  const pt = (x: number, y: number): Sx[] => ["xy", ...P(x, y)]
  switch (r.type) {
    case SCH.line:
      return [["polyline", ["pts", pt(coord(p, "LOCATION.X"), coord(p, "LOCATION.Y")), pt(coord(p, "CORNER.X"), coord(p, "CORNER.Y"))], stroke, fill(false)]]
    case SCH.polyline: {
      const pts = points(p)
      return pts.length >= 2 ? [["polyline", ["pts", ...pts.map((v) => pt(v.x, v.y))], stroke, fill(false)]] : []
    }
    case SCH.polygon: {
      const pts = points(p)
      if (pts.length < 2) return []
      return [["polyline", ["pts", ...[...pts, pts[0]].map((v) => pt(v.x, v.y))], stroke, fill(p.bool("ISSOLID"))]]
    }
    case SCH.rectangle:
    case SCH.roundRect: {
      const a = P(coord(p, "LOCATION.X"), coord(p, "LOCATION.Y"))
      const b = P(coord(p, "CORNER.X"), coord(p, "CORNER.Y"))
      return [["rectangle", ["start", ...a], ["end", ...b], stroke, fill(p.bool("ISSOLID") && !p.bool("TRANSPARENT"))]]
    }
    case SCH.arc:
    case SCH.ellipticalArc: {
      const c = { x: coord(p, "LOCATION.X"), y: coord(p, "LOCATION.Y") }
      const rx = coord(p, "RADIUS")
      const ry = r.type === SCH.ellipticalArc ? coord(p, "SECONDARYRADIUS") || rx : rx
      const s = p.num("STARTANGLE")
      let e = p.num("ENDANGLE")
      if (e <= s) e += 360
      const at = (deg: number) => P(c.x + rx * Math.cos(deg * DEG), c.y + ry * Math.sin(deg * DEG))
      if (rx <= 0) return []
      if (Math.abs(e - s - 360) < 1e-6 && Math.abs(rx - ry) < 1e-9) return [["circle", ["center", ...P(c.x, c.y)], ["radius", r4(rx)], stroke, fill(false)]]
      if (Math.abs(rx - ry) > 1e-9) {
        const n = Math.max(4, Math.ceil((e - s) / 10))
        return [["polyline", ["pts", ...Array.from({ length: n + 1 }, (_, i): Sx[] => ["xy", ...at(s + ((e - s) * i) / n)])], stroke, fill(false)]]
      }
      return [["arc", ["start", ...at(s)], ["mid", ...at((s + e) / 2)], ["end", ...at(e)], stroke, fill(false)]]
    }
    case SCH.ellipse: {
      const c = { x: coord(p, "LOCATION.X"), y: coord(p, "LOCATION.Y") }
      const rx = coord(p, "RADIUS")
      const ry = coord(p, "SECONDARYRADIUS") || rx
      if (rx <= 0) return []
      if (Math.abs(rx - ry) < 1e-9) return [["circle", ["center", ...P(c.x, c.y)], ["radius", r4(rx)], stroke, fill(p.bool("ISSOLID"))]]
      return [["polyline", ["pts", ...Array.from({ length: 37 }, (_, i): Sx[] => ["xy", ...P(c.x + rx * Math.cos(i * 10 * DEG), c.y + ry * Math.sin(i * 10 * DEG))])], stroke, fill(p.bool("ISSOLID"))]]
    }
    case SCH.bezier: {
      const pts = points(p)
      const out: Sx[] = []
      for (let i = 0; i + 3 < pts.length; i += 3) out.push(["bezier", ["pts", ...pts.slice(i, i + 4).map((v) => pt(v.x, v.y))], stroke, fill(false)])
      if (!out.length && pts.length >= 2) out.push(["polyline", ["pts", ...pts.map((v) => pt(v.x, v.y))], stroke, fill(false)])
      return out
    }
    case SCH.label: {
      const text = p.str("TEXT")
      if (!text.trim()) return []
      const { angle, justify } = textPlacement(p)
      // A text inside a library symbol has its angle in tenths of a degree, as KiCad reads it there; on a sheet, in degrees.
      return [["text", q(text), ["at", ...P(coord(p, "LOCATION.X"), coord(p, "LOCATION.Y")), lib ? angle * 10 : angle], ["effects", FONT, ...(justify.length > 1 ? [justify] : [])]]]
    }
    default:
      return []
  }
}

/**
 * A text's angle and justification from Altium's orientation (0 to 3 quarter turns) and justification (0 to 8, bottom-left to top-right). KiCad
 * keeps a text readable, at 0 or 90 degrees: one Altium turns a half turn more is anchored at its other corner, so both justifications swap,
 * as KiCad's own Altium importer does.
 */
function textPlacement(p: Props): { angle: number; justify: Sx[] } {
  const o = ((p.int("ORIENTATION") % 4) + 4) % 4
  const j = p.int("JUSTIFICATION")
  let hi = j % 3
  let vi = Math.floor(j / 3) % 3
  if (o >= 2) {
    hi = 2 - hi
    vi = 2 - vi
  }
  const h = ["left", "", "right"][hi]
  const v = ["bottom", "", "top"][vi]
  return { angle: 90 * (o % 2), justify: ["justify", ...(h ? [h] : []), ...(v ? [v] : [])] }
}

/** A border's width: Altium's small, medium and large lines (0, 1, 2, 3 for 1, 10, 30 and 50 mils) or a width of its own in the newest files. */
function lineWidth(p: Props): number {
  const w = p.int("LINEWIDTH")
  return [0.0254, 0.254, 0.762, 1.27][w] ?? 0.254
}

const rgb = (bgr: number): number[] => [bgr & 0xff, (bgr >> 8) & 0xff, (bgr >> 16) & 0xff, 1]

/** A drawing or text of the sheet itself, not of a part. */
function sheetGraphic(r: SchRecord, P: (x: number, y: number) => [number, number], uuid: (kind: string) => Sx, notes: Notes): Sx[] {
  if (r.type === SCH.image) {
    notes.add("images", (n) => ({ object: plural(n, "picture"), why: "Pictures on Altium sheets are not brought in yet." }))
    return []
  }
  if (r.type === SCH.textFrame || r.type === SCH.note) {
    const text = r.props.str("TEXT").replace(/~1/g, "\n")
    if (!text.trim()) return []
    const [x, y] = P(coord(r.props, "LOCATION.X"), coord(r.props, "CORNER.Y"))
    return [["text", q(text), ["exclude_from_sim", "no"], ["at", x, y, 0], ["effects", FONT, ["justify", "left", "top"]], ["uuid", uuid("text")]]]
  }
  if (r.type === SCH.harnessConnector || r.type === SCH.harnessEntry || r.type === SCH.harnessType || r.type === SCH.signalHarness) {
    notes.add("harness", (n) => ({ object: plural(n, "harness object"), why: "Altium's signal harnesses have no counterpart in the editor and were left out; the nets they carry are not joined through them." }))
    return []
  }
  const shapes = drawing(r, P, false)
  return shapes.map((s) => {
    const node = s as Sx[]
    if (node[0] === "text") return [...node.slice(0, 3), ["exclude_from_sim", "no"], ...node.slice(3), ["uuid", uuid("text")]]
    return [...node, ["uuid", uuid("drawing")]]
  })
}

/** A part's library symbol: a unit per placed part, its drawing and pins in the placed part's frame (y up, about the part's location). */
function libSymbol(id: string, units: Map<number, Part>, unitCount: number, canon: (name: string) => string, hiddenOnBoard: Map<SchRecord, string>): Sx[] {
  const name = id.split(":").pop()!
  const any = [...units.values()][0]
  const allPins = [...units.values()].flatMap((u) => u.children.filter((c) => c.type === SCH.pin))
  const namesShown = allPins.some((p) => (p.props.int("PINCONGLOMERATE") & 0x08) !== 0)
  const numbersShown = allPins.some((p) => (p.props.int("PINCONGLOMERATE") & 0x10) !== 0)
  const node: Sx[] = [
    "symbol",
    q(id),
    ...(numbersShown ? [] : [["pin_numbers", ["hide", "yes"]] as Sx[]]),
    ["pin_names", ["offset", 0.254], ...(namesShown ? [] : [["hide", "yes"] as Sx[]])],
    ["exclude_from_sim", "no"],
    ["in_bom", "yes"],
    ["on_board", "yes"],
    ["property", q("Reference"), q((any.designator.match(/^[A-Za-z_#]+/)?.[0] ?? "U") || "U"), ["at", 0, 0, 0], ["effects", FONT]],
    ["property", q("Value"), q(any.value), ["at", 0, 0, 0], ["effects", FONT]],
    ["property", q("Footprint"), q(""), ["at", 0, 0, 0], ["effects", FONT, ["hide", "yes"]]],
    ["property", q("Datasheet"), q(""), ["at", 0, 0, 0], ["effects", FONT, ["hide", "yes"]]],
    ["property", q("Description"), q(any.description), ["at", 0, 0, 0], ["effects", FONT, ["hide", "yes"]]],
  ]
  const unitNumbers = unitCount > 1 ? range(1, unitCount) : [1]
  for (const u of unitNumbers) {
    const part = units.get(unitCount > 1 ? u : [...units.keys()][0])
    const body: Sx[] = ["symbol", q(`${name}_${u}_1`)]
    if (part) {
      const L = (x: number, y: number): [number, number] => [r4(x - part.location.x), r4(y - part.location.y)]
      for (const c of part.children) {
        if (c.type === SCH.pin) continue
        for (const s of drawing(c, L, true)) body.push(s)
      }
      for (const pin of part.children.filter((c) => c.type === SCH.pin)) body.push(libPin(pin, L, canon, hiddenOnBoard.get(pin)))
    }
    node.push(body)
  }
  node.push(["embedded_fonts", "no"])
  return node
}

function libPin(pin: SchRecord, L: (x: number, y: number) => [number, number], canon: (name: string) => string, boardNet?: string): Sx[] {
  const p = pin.props
  const tip = pinTip(pin)
  const angle = [180, 270, 0, 90][p.int("PINCONGLOMERATE") & 3]
  const conglomerate = p.int("PINCONGLOMERATE")
  const hidden = (conglomerate & 0x04) !== 0
  let type = PIN_TYPES[p.int("ELECTRICAL", 0)] ?? "unspecified"
  let name = p.str("NAME").trim() || "~"
  // A hidden pin joins the net Altium names for it (`HIDDENNETNAME`), and a hidden power pin that names none the net of its own name, as older
  // files have it. KiCad joins a hidden power input to the net of its name, so such a pin is a hidden power input named for its net. Any other
  // hidden pin is shown, and joins what its end touches, as Altium joins it.
  const hiddenNet = p.str("HIDDENNETNAME").trim() || (type === "power_in" ? p.str("NAME").trim() : "") || boardNet || ""
  let hide = false
  if (hidden && hiddenNet) {
    type = "power_in"
    name = canon(hiddenNet)
    hide = true
  } else if (hidden && type === "power_in") type = "passive"
  const outer = p.int("SYMBOL_OUTEREDGE")
  const inner = p.int("SYMBOL_INNEREDGE")
  const shape = outer === 1 && inner === 3 ? "inverted_clock" : outer === 1 ? "inverted" : inner === 3 ? "clock" : "line"
  return [
    "pin",
    type,
    shape,
    ["at", ...L(tip.x, tip.y), angle],
    ["length", r4(coord(p, "PINLENGTH"))],
    ...(hide ? [["hide", "yes"] as Sx[]] : []),
    ["name", q(name), ["effects", FONT]],
    ["number", q(pinNumber(pin)), ["effects", FONT]],
  ]
}

/** A power symbol for a net, drawn as Altium draws its style (a bar, a ground, an arrow, a circle), pointing up from its pin. */
function powerSymbol(id: string, net: string, style: number): Sx[] {
  const name = id.split(":").pop()!
  const line = (pts: [number, number][], filled = false): Sx[] => ["polyline", ["pts", ...pts.map(([x, y]): Sx[] => ["xy", x, y])], ["stroke", ["width", 0], ["type", "default"]], ["fill", ["type", filled ? "outline" : "none"]]]
  const graphics: Sx[] = []
  if (style === 4 || style === 5 || style === 6 || style === 8 || style === 9) {
    // Grounds: a stem and bars getting shorter (power ground), a triangle (signal ground), or a rake (earth).
    graphics.push(line([[0, 0], [0, 1.27]]))
    if (style === 5) graphics.push(line([[-1.27, 1.27], [1.27, 1.27], [0, 2.54], [-1.27, 1.27]]))
    else if (style === 6 || style === 9) graphics.push(line([[-1.27, 1.27], [1.27, 1.27]]), line([[-1.27, 1.27], [-1.905, 2.54]]), line([[0, 1.27], [-0.635, 2.54]]), line([[1.27, 1.27], [0.635, 2.54]]))
    else graphics.push(line([[-1.27, 1.27], [1.27, 1.27]]), line([[-0.762, 1.778], [0.762, 1.778]]), line([[-0.254, 2.286], [0.254, 2.286]]))
  } else if (style === 0) {
    graphics.push(line([[0, 0], [0, 1.27]]), ["circle", ["center", 0, 1.778], ["radius", 0.508], ["stroke", ["width", 0], ["type", "default"]], ["fill", ["type", "none"]]])
  } else if (style === 1 || style === 7) {
    graphics.push(line([[0, 0], [0, 1.27]]), line([[-0.762, 1.27], [0, 2.54], [0.762, 1.27]]))
  } else if (style === 3) {
    graphics.push(line([[0, 0], [0, 1.27]]), ["arc", ["start", -1.27, 1.27], ["mid", -0.635, 1.905], ["end", 0, 1.27], ["stroke", ["width", 0], ["type", "default"]], ["fill", ["type", "none"]]], ["arc", ["start", 0, 1.27], ["mid", 0.635, 0.635], ["end", 1.27, 1.27], ["stroke", ["width", 0], ["type", "default"]], ["fill", ["type", "none"]]])
  } else graphics.push(line([[0, 0], [0, 1.27]]), line([[-1.27, 1.27], [1.27, 1.27]]))
  return [
    "symbol",
    q(id),
    ["power"],
    ["pin_numbers", ["hide", "yes"]],
    ["pin_names", ["offset", 0], ["hide", "yes"]],
    ["exclude_from_sim", "no"],
    ["in_bom", "yes"],
    ["on_board", "yes"],
    ["property", q("Reference"), q("#PWR"), ["at", 0, 0, 0], ["effects", FONT, ["hide", "yes"]]],
    ["property", q("Value"), q(net), ["at", 0, 3.81, 0], ["effects", FONT]],
    ["property", q("Footprint"), q(""), ["at", 0, 0, 0], ["effects", FONT, ["hide", "yes"]]],
    ["property", q("Datasheet"), q(""), ["at", 0, 0, 0], ["effects", FONT, ["hide", "yes"]]],
    ["property", q("Description"), q(`Power port ${net}`), ["at", 0, 0, 0], ["effects", FONT, ["hide", "yes"]]],
    ["symbol", q(`${name}_0_1`), ...graphics],
    ["symbol", q(`${name}_1_1`), ["pin", "power_in", "line", ["at", 0, 0, 90], ["length", 0], ["hide", "yes"], ["name", q(net), ["effects", FONT]], ["number", q("1"), ["effects", FONT]]]],
    ["embedded_fonts", "no"],
  ]
}
