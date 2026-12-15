import { uuidFrom } from "../../export/kicadUuid"
import type { GeneratedFile } from "../foreign/types"
import { libIdOf } from "./board"
import { arcMid, flattenRing, normDeg, place, rotatePt, samePt, type Pt } from "./geometry"
import { counted, type Notes } from "./notes"
import { findLibrary, getNoCase, NO_ROT, type EAttr, type EDevice, type EDeviceset, type EGate, type ELibrary, type EPart, type EPin, type ESchematic, type ESegment, type ESheet, type ESymbol, type EText, type EWire, type Rot } from "./read"
import { q, write, type Item, type Node } from "./sexpr"
import { eagleText, netName, textPose } from "./text"

// An EAGLE schematic as KiCad 9 schematic files (`.kicad_sch`, stamp 20250114). Each device of a library
// becomes a symbol of the file's cache, its gates the symbol's units and each pin one KiCad pin per pad it
// connects; each instance a placed unit; each net segment its wires, junctions and labels. EAGLE's nets are
// one namespace across every sheet, so a named net is held together by global labels, as KiCad's own EAGLE
// importer does: every label EAGLE draws is a global label, and a segment that has none but needs its name
// (it is one of several pieces of its net, or the name is the user's) gets one. Supply symbols are KiCad
// power symbols of their net. One EAGLE sheet is the root file; several are each a file under a root that
// holds one sheet symbol for each. References are EAGLE's part names, so every footprint finds its symbol.

/** The KiCad 9 schematic stamp. */
export const SCHEMATIC_VERSION = 20250114

export interface SchematicOptions {
  /** The design's name: the root file is `<base>.kicad_sch`, beside the board's `<base>.kicad_pcb`. */
  base: string
}

export interface SchematicOutput {
  files: GeneratedFile[]
  /** The path each footprint names its symbol by (`/<sheet uuid>/<symbol uuid>`), by part name in upper case. */
  paths: Map<string, string>
}

const PIN_TYPE: Record<string, string> = {
  sup: "power_in",
  pwr: "power_in",
  pas: "passive",
  out: "output",
  in: "input",
  nc: "no_connect",
  io: "bidirectional",
  oc: "open_collector",
  hiz: "tri_state",
}
const PIN_SHAPE: Record<string, string> = { dot: "inverted", clk: "clock", dotclk: "inverted_clock" }
const PIN_LENGTH: Record<string, number> = { point: 0, short: 2.54, middle: 5.08, long: 7.62 }
const PIN_TEXT = 1.524

/** A KiCad name for a library or symbol: no colon or slash, which a library id cannot hold. */
const idPart = (s: string) => s.replace(/[:/\\\s]+/g, "_") || "_"
const round6 = (n: number) => Math.round(n * 1e6) / 1e6
/** A pin's name without EAGLE's `@n`, which only tells apart pins that share a name. */
const pinLabel = (name: string) => name.replace(/@[^@]*$/, "")
const isAutoNet = (name: string) => /^N\$\d+$/.test(name)

/** EAGLE's value for a part that was given none: the device set's name, with the technology for `*` and the device for `?` (appended where there is no such mark). */
function defaultValue(part: EPart): string {
  let s = part.deviceset
  s = s.includes("*") ? s.replace("*", part.technology) : s + part.technology
  s = s.includes("?") ? s.replace("?", part.device) : s + part.device
  return s
}

interface Resolved {
  part: EPart
  lib: ELibrary
  deviceset: EDeviceset
  device: EDevice
  /** A supply symbol: one gate whose symbol has one pin, a supply pin. It names its net and has no footprint. */
  supply: boolean
  /** A drawing frame: dropped. */
  frame: boolean
  kicadRef: string
}

interface Placed {
  inst: ESheet["instances"][number]
  r: Resolved
  gate: EGate
  symbol: ESymbol
  unit: number
}

interface PageFrame {
  ox: number
  oy: number
  paper: Node
}

export function writeSchematic(sch: ESchematic, notes: Notes, opts: SchematicOptions): SchematicOutput {
  const base = opts.base
  const rootUuid = uuidFrom(`eagle-sch:root:${base}`)
  const multi = sch.sheets.length > 1
  if (!sch.sheets.length) throw new Error("the schematic has no sheet")

  // ---------- parts ----------
  const resolved = new Map<string, Resolved>()
  const usedRefs = new Set<string>()
  let powerN = 0
  for (const part of sch.parts) {
    const lib = findLibrary(sch.libraries, part.library, part.libraryUrn)
    const deviceset = lib && getNoCase(lib.devicesets, part.deviceset)
    const device = deviceset && (deviceset.devices.find((d) => d.name === part.device) ?? deviceset.devices.find((d) => d.name.toLowerCase() === part.device.toLowerCase()))
    if (!lib || !deviceset || !device) {
      notes.add("sch-missing-device", (n) => ({ object: `${counted(n, "part")} whose device is not in the schematic (${part.name})`, why: "The schematic names a library device it does not hold, so the part was left out." }))
      continue
    }
    const symbols = deviceset.gates.map((g) => getNoCase(lib.symbols, g.symbol))
    const frame = !device.package && symbols.some((s) => s && s.frames > 0 && s.pins.length === 0)
    const only = deviceset.gates.length === 1 ? symbols[0] : undefined
    const supply = !device.package && !!only && only.pins.length === 1 && only.pins[0].direction === "sup"
    resolved.set(part.name.toUpperCase(), { part, lib, deviceset, device, supply, frame, kicadRef: "" })
  }
  // KiCad's references: EAGLE's part names, which the board's elements share; a part with no package is on no board, and KiCad marks those with #.
  for (const r of resolved.values()) {
    if (r.frame) continue
    let ref = r.supply ? `#PWR${String(++powerN).padStart(2, "0")}` : r.device.package ? r.part.name : `#${r.part.name}`
    while (usedRefs.has(ref.toUpperCase())) ref = r.supply ? `#PWR${String(++powerN).padStart(2, "0")}` : `${ref}_`
    usedRefs.add(ref.toUpperCase())
    r.kicadRef = ref
  }

  // ---------- connectivity facts ----------
  const pinNet = new Map<string, string>()
  const pinKey = (part: string, gate: string, pin: string) => `${part.toUpperCase()}\u0000${gate.toUpperCase()}\u0000${pin}`
  const sheetsOfNet = new Map<string, Set<number>>()
  sch.sheets.forEach((s, i) => {
    for (const n of s.nets) {
      ;(sheetsOfNet.get(n.name) ?? sheetsOfNet.set(n.name, new Set()).get(n.name)!).add(i)
      for (const seg of n.segments) for (const p of seg.pinrefs) pinNet.set(pinKey(p.part, p.gate, p.pin), n.name)
    }
  })

  // ---------- library symbols ----------
  /** The KiCad library symbol of a device, keyed by its id; supply symbols take one per net they name. */
  const libSymbols = new Map<string, Node>()
  // A schematic can hold two libraries of one name (one from the library manager with its URN, an older local copy without), whose devices
  // differ: each gets a name of its own, the second with a number, so a symbol of one is never drawn with the other's pins.
  const libNames = new Map<ELibrary, string>()
  const takenLibNames = new Set<string>()
  for (const lib of sch.libraries) {
    const base = idPart(lib.name)
    let name = base
    for (let n = 2; takenLibNames.has(name.toLowerCase()); n++) name = `${base}_${n}`
    takenLibNames.add(name.toLowerCase())
    libNames.set(lib, name)
  }
  // A symbol's name is its device set's and device's run together, as KiCad names them, which two devices can share (`AB` with `C`, `A` with
  // `BC`), as two supply nets can (`A/B`, `A_B`): each device (and supply net) keeps the name it was first given, and a later one with the same
  // name takes a number, so no part is drawn with another's pins.
  const libIds = new Map<string, string>()
  const takenIds = new Set<string>()
  const libIdOfPart = (r: Resolved, net: string | null) => {
    const lib = libNames.get(r.lib) ?? idPart(r.lib.name)
    const key = [lib, r.deviceset.name, r.device.name, r.supply && net !== null ? net : ""].join("\u0000")
    const known = libIds.get(key)
    if (known) return known
    const base = idPart(`${r.deviceset.name}${r.device.name}`.replace(/\*/g, "")) + (r.supply && net !== null ? `_${idPart(net)}` : "")
    let name = base
    for (let n = 2; takenIds.has(`${lib}:${name}`); n++) name = `${base}_${n}`
    const id = `${lib}:${name}`
    takenIds.add(id)
    libIds.set(key, id)
    return id
  }
  function ensureLibSymbol(r: Resolved, net: string | null): string {
    const id = libIdOfPart(r, net)
    if (libSymbols.has(id)) return id
    const name = id.slice(id.indexOf(":") + 1)
    const units: Node[] = []
    let refField: { t: EText } | null = null
    let valueField: { t: EText } | null = null
    const allPins: { hideName: boolean; hideNumber: boolean }[] = []
    r.deviceset.gates.forEach((g, gi) => {
      const sym = getNoCase(r.lib.symbols, g.symbol)
      if (!sym) return
      const items: Node[] = []
      for (const w of sym.wires) {
        const d = libWire(w)
        if (d) items.push(d)
      }
      for (const c of sym.circles) items.push(["circle", ["center", round6(c.x), round6(c.y)], ["radius", round6(c.radius)], libStroke(c.width), ["fill", ["type", c.width === 0 ? "outline" : "none"]]])
      for (const rc of sym.rects) {
        if (rc.rot.angle === 0) items.push(["rectangle", ["start", round6(rc.x1), round6(rc.y1)], ["end", round6(rc.x2), round6(rc.y2)], libStroke(0), ["fill", ["type", "outline"]]])
        else items.push(["polyline", ["pts", ...closed(rectCorners(rc)).map(lxy)], libStroke(0), ["fill", ["type", "outline"]]])
      }
      for (const p of sym.polygons) if (p.vertices.length >= 3) items.push(["polyline", ["pts", ...closed(flattenRing(p.vertices, 0.01)).map(lxy)], libStroke(p.width), ["fill", ["type", "outline"]]])
      for (const t of sym.texts) {
        const raw = t.text.trim()
        if (/^>NAME$/i.test(raw)) {
          refField ??= { t }
          continue
        }
        if (/^>VALUE$/i.test(raw)) {
          valueField ??= { t }
          continue
        }
        if (raw.startsWith(">") || !raw) continue
        const pose = textPose(t.align, t.rot, NO_ROT)
        items.push(["text", q(eagleText(t.text)), ["at", round6(t.x), round6(t.y), (pose.angle % 180) * 10], textEffects(t.size, pose)])
      }
      if (sym.frames) notes.add("sch-symbol-frame", (n) => ({ object: `${counted(n, "frame")} drawn in symbols`, why: "Frames inside a symbol were left out." }), sym.frames)
      sym.pins.forEach((pin, pi) => {
        const pads = r.device.package ? (r.device.connects.find((c) => c.gate === g.name && c.pin === pin.name)?.pads ?? null) : [String(pi + 1)]
        if (!pads) return
        const hideName = pin.visible === "off" || pin.visible === "pad"
        const hideNumber = pin.visible === "off" || pin.visible === "pin" || r.supply
        allPins.push({ hideName, hideNumber })
        for (const pad of pads) items.push(libPin(pin, r.supply ? netName(net ?? pinLabel(pin.name)) : eagleText(pinLabel(pin.name)), pad, r.supply))
      })
      units.push([ "symbol", q(`${name}_${gi + 1}_1`), ...items ])
    })
    const hideAllNames = allPins.length > 0 && allPins.every((p) => p.hideName)
    const hideAllNumbers = allPins.length > 0 && allPins.every((p) => p.hideNumber)
    const field = (fname: string, value: string, f: { t: EText } | null, hidden: boolean): Node => {
      const pose = f ? textPose(f.t.align, f.t.rot, NO_ROT) : { angle: 0, h: "left" as const, v: "bottom" as const, mirror: false }
      return ["property", q(fname), q(value), ["at", f ? round6(f.t.x) : 0, f ? round6(f.t.y) : 0, pose.angle % 180], textEffects(f ? f.t.size : 1.27, pose, hidden || !f)]
    }
    const prefix = r.supply ? "#PWR" : r.device.package ? r.deviceset.prefix || "U" : `#${r.deviceset.prefix || "U"}`
    const value = r.supply ? netName(net ?? "") : defaultValue(r.part)
    libSymbols.set(id, [
      "symbol",
      q(id),
      r.supply ? ["power"] : null,
      // EAGLE writes a pin's name inside the body and its number on the pin: KiCad does the same with a name offset.
      ["pin_names", ["offset", 0.508], hideAllNames ? ["hide", "yes"] : null],
      hideAllNumbers ? ["pin_numbers", ["hide", "yes"]] : null,
      ["exclude_from_sim", "no"],
      ["in_bom", r.supply || !r.device.package ? "no" : "yes"],
      ["on_board", r.supply || !r.device.package ? "no" : "yes"],
      field("Reference", prefix, refField, false),
      field("Value", value, valueField, false),
      field("Footprint", "", null, true),
      field("Datasheet", "", null, true),
      field("Description", descriptionText(r.deviceset.description), null, true),
      ...units,
    ])
    return id
  }

  // ---------- the sheets ----------
  const files: GeneratedFile[] = []
  const paths = new Map<string, string>()
  const placedParts = new Set<string>()
  const placedGates = new Set<string>()
  for (const s of sch.sheets) for (const i of s.instances) placedGates.add(`${i.part.toUpperCase()}\u0000${i.gate.toUpperCase()}`)

  const sheetFiles: { name: string; file: string; uuid: string }[] = []
  sch.sheets.forEach((sheet, index) => {
    const fileUuid = multi ? uuidFrom(`eagle-sch:file:${base}:${index}`) : rootUuid
    const sheetUuid = uuidFrom(`eagle-sch:sheet:${base}:${index}`)
    const instancePath = multi ? `/${rootUuid}/${sheetUuid}` : `/${rootUuid}`
    const boardPath = multi ? `/${sheetUuid}` : ""
    const out = writeSheet(sheet, index, instancePath, boardPath, fileUuid)
    const fileName = multi ? `${base}_${index + 1}.kicad_sch` : `${base}.kicad_sch`
    files.push({ path: fileName, text: out })
    // KiCad's sheets of one parent need names of their own.
    let name = sheetName(sheet, index)
    if (sheetFiles.some((f) => f.name === name)) name = `${name} (${index + 1})`
    sheetFiles.push({ name, file: fileName, uuid: sheetUuid })
  })
  if (multi) files.unshift({ path: `${base}.kicad_sch`, text: rootFile() })

  const unplacedParts = sch.parts.filter((p) => !placedParts.has(p.name.toUpperCase()) && resolved.get(p.name.toUpperCase())?.frame === false)
  if (unplacedParts.length) notes.add("sch-unplaced", () => ({ object: `${counted(unplacedParts.length, "part")} on no sheet (${unplacedParts.slice(0, 3).map((p) => p.name).join(", ")})`, why: "EAGLE lists them but draws them nowhere, so the schematic has no symbol for them; their footprints are parts of the board alone." }))
  if (sch.modules) notes.once("sch-modules", counted(sch.modules, "module"), "EAGLE's modules (design blocks used as sheets of a hierarchy) are not carried: the parts inside them are not in the schematic, and their footprints come in as parts of the board alone.")
  if (sch.variants) notes.once("sch-variants", counted(sch.variants, "assembly variant"), "EAGLE's assembly variants are not carried; the schematic is the variant that was current.")
  return { files, paths }

  // ---------- one sheet ----------
  function writeSheet(sheet: ESheet, index: number, instancePath: string, boardPath: string, fileUuid: string): string {
    const items: Node[] = []
    const id = (kind: string, n: number | string) => uuidFrom(`eagle-sch:${base}:${index}:${kind}:${n}`)
    const placed: Placed[] = []
    for (const inst of sheet.instances) {
      const r = resolved.get(inst.part.toUpperCase())
      if (!r) continue
      if (r.frame) {
        notes.add("sch-frame", (n) => ({ object: counted(n, "drawing frame"), why: "EAGLE's frames and their title blocks were left out: Cherry Blossom draws a page border and title block of its own." }))
        continue
      }
      const gi = r.deviceset.gates.findIndex((g) => g.name.toUpperCase() === inst.gate.toUpperCase())
      const gate = r.deviceset.gates[gi]
      const symbol = gate && getNoCase(r.lib.symbols, gate.symbol)
      if (!gate || !symbol) continue
      placed.push({ inst, r, gate, symbol, unit: gi + 1 })
    }

    // Gates EAGLE never placed whose power pins still join their nets (a chip's supply gate, added on request) are placed below the drawing, with those nets' labels.
    const extra: Placed[] = []
    {
      for (const p of placed) {
        const key = p.r.part.name.toUpperCase()
        if (placedParts.has(key)) continue
        placedParts.add(key)
        p.r.deviceset.gates.forEach((g, gi) => {
          if (placedGates.has(`${key}\u0000${g.name.toUpperCase()}`)) return
          const sym = getNoCase(p.r.lib.symbols, g.symbol)
          if (!sym || !sym.pins.some((pin) => pin.direction === "pwr")) return
          extra.push({ inst: { part: p.r.part.name, gate: g.name, x: 0, y: 0, smashed: false, rot: NO_ROT, attrs: [] }, r: p.r, gate: g, symbol: sym, unit: gi + 1 })
          placedGates.add(`${key}\u0000${g.name.toUpperCase()}`)
        })
      }
    }

    // The drawing's extent, for the page and its place on it.
    const box = new Box()
    for (const p of placed) symbolBox(p.symbol, p.inst, box)
    for (const n of sheet.nets) for (const seg of n.segments) {
      for (const w of seg.wires) box.add(w.x1, w.y1).add(w.x2, w.y2)
      for (const l of seg.labels) box.add(l.x, l.y)
    }
    for (const t of sheet.plain.texts) box.add(t.x, t.y)
    for (const w of sheet.plain.wires) box.add(w.x1, w.y1).add(w.x2, w.y2)
    if (box.empty) box.add(0, 0)
    // Units placed here go in a row under the drawing.
    let cursor = box.minX
    const rowTop = box.minY - 10.16
    for (const e of extra) {
      const b = new Box()
      symbolBox(e.symbol, { ...e.inst, x: 0, y: 0 }, b)
      const w = b.empty ? 10.16 : b.maxX - b.minX
      e.inst = { ...e.inst, x: snap(cursor - (b.empty ? 0 : b.minX)), y: snap(rowTop - (b.empty ? 0 : b.maxY)) }
      cursor += w + 7.62
      symbolBox(e.symbol, e.inst, box)
    }
    if (extra.length) notes.add("sch-power-units", (n) => ({ object: `${counted(n, "unit")} EAGLE did not place`, why: "Their supply pins join their nets by name in EAGLE, so each was placed under the drawing with a global label of its net on each supply pin." }), extra.length)
    const frame = pageFrame(box)
    const at = (x: number, y: number): [number, number] => [round6(x + frame.ox), round6(frame.oy - y)]
    const sxy = (p: Pt): Node => ["xy", ...at(p.x, p.y)]

    // symbols
    const all = [...placed, ...extra]
    const libsHere = new Set<string>()
    const pinWorld = new Map<string, Pt>()
    for (const p of all) {
      const net = p.r.supply ? (pinNet.get(pinKey(p.r.part.name, p.gate.name, p.symbol.pins[0].name)) ?? pinLabel(p.symbol.pins[0].name)) : null
      const libId = ensureLibSymbol(p.r, net)
      libsHere.add(libId)
      const symUuid = uuidFrom(`eagle-sch:${base}:sym:${p.r.part.name}:${p.gate.name}`)
      const ref = p.r.kicadRef
      if (p.r.device.package && !paths.has(p.r.part.name.toUpperCase())) paths.set(p.r.part.name.toUpperCase(), `${boardPath}/${symUuid}`)
      const value = p.r.supply ? netName(net ?? "") : p.r.part.value && p.r.part.value !== "" ? p.r.part.value : defaultValue(p.r.part)
      const where = at(p.inst.x, p.inst.y)
      const fields = instanceFields(p, ref, value)
      for (const pin of p.symbol.pins) {
        pinWorld.set(pinKey(p.r.part.name, p.gate.name, pin.name), place(pin, p.inst, p.inst.rot))
        // A pin of several pads is one point in KiCad, which joins its pads; EAGLE joins them only once the pin is wired.
        const pads = p.r.device.connects.find((c) => c.gate === p.gate.name && c.pin === pin.name)?.pads ?? []
        if (pads.length > 1 && pin.direction !== "pwr" && !pinNet.has(pinKey(p.r.part.name, p.gate.name, pin.name))) {
          notes.add("sch-stacked-open", (n) => ({
            object: `${counted(n, "pin")} with several pads that nothing is wired to (${p.r.kicadRef} ${pinLabel(pin.name)})`,
            why: "Cherry Blossom joins the pads of one pin to each other, and EAGLE does so only once the pin is wired, so the board has these pads on no net and the schematic joins them: the import reports them as differing from the board.",
          }))
        }
      }
      items.push([
        "symbol",
        ["lib_id", q(libId)],
        ["at", where[0], where[1], normDeg(p.inst.rot.angle)],
        p.inst.rot.mirror ? ["mirror", "y"] : null,
        ["unit", p.unit],
        ["exclude_from_sim", "no"],
        ["in_bom", p.r.supply || !p.r.device.package ? "no" : "yes"],
        ["on_board", p.r.supply || !p.r.device.package ? "no" : "yes"],
        ["dnp", p.r.part.populate ? "no" : "yes"],
        ["uuid", q(symUuid)],
        ...fields,
        ["instances", ["project", q(base), ["path", q(instancePath), ["reference", q(ref)], ["unit", p.unit]]]],
      ])
    }

    function instanceFields(p: Placed, ref: string, value: string): Node[] {
      const attrs = new Map<string, EAttr>()
      for (const a of p.inst.attrs) attrs.set(a.name.toUpperCase(), a)
      const textOf = (key: string) => p.symbol.texts.find((t) => t.text.trim().toUpperCase() === `>${key}`)
      const field = (fname: string, key: string, fvalue: string, alwaysHidden = false): Node => {
        const a = attrs.get(key)
        const t = textOf(key)
        let pos: Pt = { x: p.inst.x, y: p.inst.y }
        let pose = textPose("bottom-left", NO_ROT, NO_ROT)
        let size = 1.778
        let hidden = alwaysHidden
        if (p.inst.smashed && a && a.x !== null && a.y !== null) {
          pos = { x: a.x, y: a.y }
          pose = textPose(a.align ?? t?.align ?? "bottom-left", a.rot, NO_ROT)
          size = a.size ?? t?.size ?? size
          hidden ||= a.display === "off" || a.display === "name"
        } else if (t && !p.inst.smashed) {
          pos = place(t, p.inst, p.inst.rot)
          pose = textPose(t.align, t.rot, p.inst.rot)
          size = t.size
        } else hidden = true
        if (p.r.supply && key === "NAME") hidden = true
        const xyk = at(pos.x, pos.y)
        // KiCad turns a field with its symbol: a field drawn level on a symbol turned a quarter turn is stored upright, and the other way round.
        const turned = normDeg(p.inst.rot.angle) % 180 === 90
        const drawnUpright = pose.angle % 180 === 90
        return ["property", q(fname), q(fvalue), ["at", xyk[0], xyk[1], drawnUpright !== turned ? 90 : 0], textEffects(size, pose, hidden)]
      }
      const out: Node[] = [field("Reference", "NAME", ref), field("Value", "VALUE", value)]
      out.push(["property", q("Footprint"), q(p.r.device.package ? libIdOf(`${p.r.lib.name}:${p.r.device.package}`) : ""), ["at", ...at(p.inst.x, p.inst.y), 0], textEffects(1.27, textPose("bottom-left", NO_ROT, NO_ROT), true)])
      out.push(["property", q("Datasheet"), q(""), ["at", ...at(p.inst.x, p.inst.y), 0], textEffects(1.27, textPose("bottom-left", NO_ROT, NO_ROT), true)])
      out.push(["property", q("Description"), q(descriptionText(p.r.deviceset.description)), ["at", ...at(p.inst.x, p.inst.y), 0], textEffects(1.27, textPose("bottom-left", NO_ROT, NO_ROT), true)])
      // The device's technology attributes, then the part's own, as fields; one the instance shows is drawn where EAGLE drew it.
      const fieldValues = new Map<string, string>()
      for (const a of p.r.device.technologies.get(p.r.part.technology) ?? []) if (a.value) fieldValues.set(a.name, a.value)
      for (const a of p.r.part.attrs) if (a.value !== null) fieldValues.set(a.name, a.value)
      const reserved = new Set(["NAME", "VALUE", "PART", "GATE", "REFERENCE", "FOOTPRINT", "DATASHEET", "DESCRIPTION"])
      for (const [fname, fvalue] of fieldValues) {
        if (reserved.has(fname.toUpperCase()) || !fvalue) continue
        out.push(field(fname, fname.toUpperCase(), fvalue, !(p.inst.smashed && attrs.get(fname.toUpperCase()) && attrs.get(fname.toUpperCase())!.display !== "off")))
      }
      return out
    }

    // nets
    const netSegments = new Map<string, number>()
    for (const n of sheet.nets) netSegments.set(n.name, (netSegments.get(n.name) ?? 0) + n.segments.length)
    let wireN = 0
    let labelN = 0
    let curved = 0
    const labelAt = (name: string, pt: Pt, angle: number, size: number) => {
      const xyk = at(pt.x, pt.y)
      const a = normDeg(angle)
      items.push([
        "global_label",
        q(netName(name)),
        ["shape", "passive"],
        ["at", xyk[0], xyk[1], a],
        ["fields_autoplaced", "yes"],
        ["effects", ["font", ["size", round6(size), round6(size)]], ["justify", a === 180 || a === 270 ? "right" : "left"]],
        ["uuid", q(id("label", ++labelN))],
      ])
    }
    // EAGLE joins wires by the net they are drawn in, never by where they end, and Cherry Blossom joins wires that touch: a loose end of one net's
    // wire on another net's wire (a stub drawn up to a neighbour) would join the two. Such an end is pulled back off it, a grid step (1.27 mm),
    // and a wire no longer than that is left out; the net's own connections are where they were.
    const sheetWires = sheet.nets.flatMap((n) => n.segments.flatMap((seg) => seg.wires.map((w) => ({ net: n.name, w, a: { x: w.x1, y: w.y1 }, b: { x: w.x2, y: w.y2 } }))))
    const pinPoints = (seg: ESegment) => seg.pinrefs.flatMap((p) => pinWorld.get(pinKey(p.part, p.gate, p.pin)) ?? [])
    const looseEndOnOther = (net: string, seg: ESegment, wire: EWire, p: Pt) =>
      sheetWires.some((o) => o.net !== net && onSegment(p, o.a, o.b)) &&
      !sheetWires.some((o) => o.net === net && o.w !== wire && onSegment(p, o.a, o.b)) &&
      !pinPoints(seg).some((q) => samePt(q, p)) &&
      !seg.junctions.some((j) => samePt(j, p))
    let pulled = 0
    const teeJunctions: Pt[] = []
    /** The nets whose drawn wires end at each point, to find two nets that meet end to end. */
    const endsAt = new Map<string, Set<string>>()
    for (const n of sheet.nets) {
      const joinedByName = (netSegments.get(n.name) ?? 0) > 1 || (sheetsOfNet.get(n.name)?.size ?? 0) > 1
      for (const seg of n.segments) {
        const segs: [Pt, Pt][] = []
        for (const w of seg.wires) {
          let a = { x: w.x1, y: w.y1 }
          let b = { x: w.x2, y: w.y2 }
          if (samePt(a, b)) continue
          const [aLoose, bLoose] = [looseEndOnOther(n.name, seg, w, a), looseEndOnOther(n.name, seg, w, b)]
          if (aLoose || bLoose) {
            pulled++
            const len = Math.hypot(b.x - a.x, b.y - a.y)
            const back = 1.27 * ((aLoose ? 1 : 0) + (bLoose ? 1 : 0))
            if (len <= back + 1e-6) continue
            const ux = (b.x - a.x) / len
            const uy = (b.y - a.y) / len
            if (aLoose) a = { x: round6(a.x + ux * 1.27), y: round6(a.y + uy * 1.27) }
            if (bLoose) b = { x: round6(b.x - ux * 1.27), y: round6(b.y - uy * 1.27) }
          }
          if (w.curve) curved++
          segs.push([a, b])
          for (const e of [a, b]) {
            const key = `${round6(e.x)},${round6(e.y)}`
            ;(endsAt.get(key) ?? endsAt.set(key, new Set()).get(key)!).add(n.name)
          }
          items.push(["wire", ["pts", sxy(a), sxy(b)], ["stroke", ["width", 0], ["type", "default"]], ["uuid", q(id("wire", ++wireN))]])
        }
        for (const j of seg.junctions) items.push(["junction", ["at", ...at(j.x, j.y)], ["diameter", 0], ["color", 0, 0, 0, 0], ["uuid", q(id("junction", ++wireN))]])
        // EAGLE joins every wire of a segment, junction dot or not; a wire that ends on the side of another of its net gets the dot, which is what
        // joins a wire's end to another wire's side in Cherry Blossom.
        for (const p of segs.flat()) {
          if (seg.junctions.some((j) => samePt(j, p)) || teeJunctions.some((j) => samePt(j, p))) continue
          if (!sheetWires.some((o) => o.net === n.name && onSegment(p, o.a, o.b) && !samePt(p, o.a) && !samePt(p, o.b))) continue
          teeJunctions.push(p)
          items.push(["junction", ["at", ...at(p.x, p.y)], ["diameter", 0], ["color", 0, 0, 0, 0], ["uuid", q(id("junction", ++wireN))]])
        }
        let labelled = false
        for (const l of seg.labels) {
          const pt = segs.length ? nearestOn(segs, l) : (firstPin(seg) ?? l)
          labelAt(n.name, pt, labelAngle(l.rot), l.size * 0.7)
          labelled = true
        }
        // A supply symbol on the segment names it already.
        if (seg.pinrefs.some((p) => resolved.get(p.part.toUpperCase())?.supply)) labelled = true
        // A segment that is one of several pieces of its net needs the net's name to join the others, and a name the user chose is kept even on a lone piece.
        if (!labelled && (joinedByName || !isAutoNet(n.name))) {
          const first = segs[0]
          if (first) labelAt(n.name, first[0], first[1].x > first[0].x ? 180 : first[1].x < first[0].x ? 0 : first[1].y > first[0].y ? 270 : 90, 1.016)
          else {
            const pin = firstPin(seg)
            if (pin) labelAt(n.name, pin, 0, 1.016)
          }
        }
      }
    }
    function firstPin(seg: ESegment): Pt | null {
      for (const p of seg.pinrefs) {
        const w = pinWorld.get(pinKey(p.part, p.gate, p.pin))
        if (w) return w
      }
      return null
    }
    // Wires of two nets that both end at one point (a corner of each, drawn on one spot) are joined there by Cherry Blossom, as by KiCad: said, since
    // no grid step pulls apart a corner whose two wires are both its net's.
    const meetings = [...endsAt.values()].filter((nets) => nets.size > 1)
    if (meetings.length) {
      const named = [...new Set(meetings.flatMap((nets) => [...nets]))].slice(0, 4).map(netName).join(", ")
      notes.add("sch-nets-meet", (n) => ({ object: `${counted(n, "point")} where wires of different nets end together (${named})`, why: "EAGLE keeps nets apart wherever their wires are drawn, and Cherry Blossom joins wires that end at one point, so the schematic joins these nets there and they differ from the board's. Move one net's wire off the point." }), meetings.length)
    }
    if (pulled) notes.add("sch-loose-ends", (n) => ({ object: `${counted(n, "wire")} ending on another net's wire`, why: "EAGLE keeps wires of different nets apart where they touch, and Cherry Blossom joins them: the loose end of each was pulled back off the other net's wire, a grid step, so the two nets stay apart." }), pulled)
    if (curved) notes.add("sch-curved-wire", (n) => ({ object: `${counted(n, "curved net wire")}`, why: "Wires are straight in Cherry Blossom, so each was drawn straight between its ends; the connection is the same." }), curved)

    // EAGLE joins a power pin nothing is wired to with the net of its name: a global label of that name on the pin does the same in KiCad.
    for (const p of all) {
      for (const pin of p.symbol.pins) {
        if (pin.direction !== "pwr" || pinNet.has(pinKey(p.r.part.name, p.gate.name, pin.name))) continue
        if (p.r.device.package && !p.r.device.connects.some((c) => c.gate === p.gate.name && c.pin === pin.name)) continue
        const w = place(pin, p.inst, p.inst.rot)
        // the label leaves the pin away from the symbol's body
        const dir = normDeg((p.inst.rot.mirror ? 180 - (pin.rot.angle + p.inst.rot.angle) : pin.rot.angle + p.inst.rot.angle) + 180)
        labelAt(pinLabel(pin.name), w, dir, 1.016)
        notes.add("sch-implicit-power", (n) => ({ object: `${counted(n, "supply pin")} joined to a net by name`, why: "EAGLE joins a supply pin that nothing is wired to with the net of its name; each has a global label of that name on it, which joins it to that net in the same way." }))
      }
    }

    // buses: EAGLE's buses only gather nets for the eye, so they are drawn as lines.
    for (const b of sheet.busses) for (const seg of b.segments) {
      for (const w of seg.wires) items.push(["polyline", ["pts", sxy({ x: w.x1, y: w.y1 }), sxy({ x: w.x2, y: w.y2 })], ["stroke", ["width", 0.3048], ["type", "solid"]], ["uuid", q(id("bus", ++wireN))]])
      for (const l of seg.labels) items.push(["text", q(b.name), ["exclude_from_sim", "no"], ["at", ...at(l.x, l.y), 0], textEffects(l.size, textPose("bottom-left", l.rot, NO_ROT)), ["uuid", q(id("bustext", ++wireN))]])
    }
    if (sheet.busses.length) notes.add("sch-bus", (n) => ({ object: counted(n, "bus", "buses"), why: "EAGLE's buses gather nets for the eye and join nothing (the nets join by name). They are drawn as plain lines with their names." }), sheet.busses.length)

    // what the sheet draws
    for (const w of sheet.plain.wires) {
      const a = { x: w.x1, y: w.y1 }
      const b = { x: w.x2, y: w.y2 }
      if (samePt(a, b)) continue
      const pts = w.curve ? flattenRing([{ ...a, curve: w.curve }, { ...b, curve: 0 }], 0.05).concat([b]) : [a, b]
      items.push(["polyline", ["pts", ...pts.map(sxy)], ["stroke", ["width", round6(w.width)], ["type", w.style === "continuous" ? "solid" : w.style === "longdash" || w.style === "shortdash" ? "dash" : "dash_dot"]], ["uuid", q(id("line", ++wireN))]])
    }
    for (const c of sheet.plain.circles) items.push(["circle", ["center", ...at(c.x, c.y)], ["radius", round6(c.radius)], ["stroke", ["width", round6(c.width)], ["type", "solid"]], ["fill", ["type", c.width === 0 ? "color" : "none"], c.width === 0 ? ["color", 0, 0, 0, 1] : null], ["uuid", q(id("circle", ++wireN))]])
    for (const r of sheet.plain.rects) items.push(["polyline", ["pts", ...closed(rectCorners(r)).map(sxy)], ["stroke", ["width", 0], ["type", "solid"]], ["fill", ["type", "color"], ["color", 0, 0, 0, 1]], ["uuid", q(id("rect", ++wireN))]])
    for (const p of sheet.plain.polygons) if (p.vertices.length >= 3) items.push(["polyline", ["pts", ...closed(flattenRing(p.vertices, 0.05)).map(sxy)], ["stroke", ["width", round6(p.width)], ["type", "solid"]], ["fill", ["type", "color"], ["color", 0, 0, 0, 1]], ["uuid", q(id("poly", ++wireN))]])
    for (const t of sheet.plain.texts) {
      if (!t.text.trim()) continue
      const pose = textPose(t.align, t.rot, NO_ROT)
      items.push(["text", q(eagleText(t.text)), ["exclude_from_sim", "no"], ["at", ...at(t.x, t.y), pose.angle % 180], textEffects(t.size, pose), ["uuid", q(id("text", ++wireN))]])
    }
    if (sheet.plain.frames) notes.add("sch-frame", (n) => ({ object: counted(n, "drawing frame"), why: "EAGLE's frames and their title blocks were left out: Cherry Blossom draws a page border and title block of its own." }), sheet.plain.frames)

    const libs = [...libsHere].sort().map((l) => libSymbols.get(l)!)
    return write([
      "kicad_sch",
      ["version", SCHEMATIC_VERSION],
      ["generator", q("cherryblossom")],
      ["generator_version", q("9.0")],
      ["uuid", q(fileUuid)],
      frame.paper,
      ["lib_symbols", ...libs],
      ...items,
      multi ? null : ["sheet_instances", ["path", q("/"), ["page", q("1")]]],
    ])
  }

  function rootFile(): string {
    const sheets: Node[] = []
    let x = 25.4
    let y = 25.4
    sheetFiles.forEach((s, i) => {
      const w = 50.8
      const h = 25.4
      if (x + w > 270) {
        x = 25.4
        y += h + 15.24
      }
      sheets.push([
        "sheet",
        ["at", round6(x), round6(y)],
        ["size", w, h],
        ["exclude_from_sim", "no"],
        ["in_bom", "yes"],
        ["on_board", "yes"],
        ["dnp", "no"],
        ["fields_autoplaced", "yes"],
        ["stroke", ["width", 0.1524], ["type", "solid"]],
        ["fill", ["color", 0, 0, 0, 0]],
        ["uuid", q(s.uuid)],
        ["property", q("Sheetname"), q(s.name), ["at", round6(x), round6(y - 0.7116), 0], ["effects", ["font", ["size", 1.27, 1.27]], ["justify", "left", "bottom"]]],
        ["property", q("Sheetfile"), q(s.file), ["at", round6(x), round6(y + h + 0.5884), 0], ["effects", ["font", ["size", 1.27, 1.27]], ["justify", "left", "top"]]],
        ["instances", ["project", q(base), ["path", q(`/${rootUuid}`), ["page", q(String(i + 2))]]]],
      ])
      x += w + 15.24
    })
    return write([
      "kicad_sch",
      ["version", SCHEMATIC_VERSION],
      ["generator", q("cherryblossom")],
      ["generator_version", q("9.0")],
      ["uuid", q(rootUuid)],
      ["paper", q("A4")],
      ["lib_symbols"],
      ...sheets,
      ["sheet_instances", ["path", q("/"), ["page", q("1")]]],
    ])
  }
}

// ---------- pieces ----------

const lxy = (p: Pt): Node => ["xy", round6(p.x), round6(p.y)]
const libStroke = (width: number): Node => ["stroke", ["width", round6(width)], ["type", "default"]]
const closed = (ring: Pt[]) => (ring.length && !samePt(ring[0], ring[ring.length - 1]) ? [...ring, ring[0]] : ring)
const snap = (v: number) => Math.round(v / 2.54) * 2.54

function libWire(w: EWire): Node | null {
  const a = { x: w.x1, y: w.y1 }
  const b = { x: w.x2, y: w.y2 }
  if (samePt(a, b)) return null
  if (w.curve) return ["arc", ["start", round6(a.x), round6(a.y)], ["mid", ...(([m]) => [round6(m.x), round6(m.y)])([arcMid(a, b, w.curve)])], ["end", round6(b.x), round6(b.y)], libStroke(w.width), ["fill", ["type", "none"]]]
  return ["polyline", ["pts", lxy(a), lxy(b)], libStroke(w.width), ["fill", ["type", "none"]]]
}

function libPin(pin: EPin, name: string, number: string, hidden: boolean): Node {
  const nameSize = pin.visible === "off" || pin.visible === "pad" ? 0 : PIN_TEXT
  const numberSize = pin.visible === "off" || pin.visible === "pin" ? 0 : PIN_TEXT
  return [
    "pin",
    PIN_TYPE[pin.direction] ?? "bidirectional",
    PIN_SHAPE[pin.function] ?? "line",
    ["at", round6(pin.x), round6(pin.y), normDeg(Math.round(pin.rot.angle / 90) * 90)],
    ["length", PIN_LENGTH[pin.length] ?? 7.62],
    hidden ? ["hide", "yes"] : null,
    ["name", q(name), ["effects", ["font", ["size", nameSize, nameSize]]]],
    ["number", q(number), ["effects", ["font", ["size", numberSize, numberSize]]]],
  ]
}

function textEffects(size: number, pose: ReturnType<typeof textPose>, hidden = false): Node {
  const justify: Item[] = ["justify", pose.h === "center" ? null : pose.h, pose.v === "center" ? null : pose.v]
  return ["effects", ["font", ["size", round6(size), round6(size)]], justify.some((x, i) => i > 0 && x) ? justify : null, hidden ? ["hide", "yes"] : null]
}

function rectCorners(r: { x1: number; y1: number; x2: number; y2: number; rot: Rot }): Pt[] {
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

const descriptionText = (html: string) =>
  html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)[0] ?? ""

/** A sheet's name: EAGLE's description of it, else its number. KiCad's sheet names hold no slash. */
const sheetName = (s: ESheet, i: number) => (descriptionText(s.description) || `Sheet ${i + 1}`).replace(/\//g, "-")

/** Whether `p` is on the wire from `a` to `b`, its ends included. */
function onSegment(p: Pt, a: Pt, b: Pt, eps = 1e-4): boolean {
  const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)
  if (Math.abs(cross) > eps * Math.max(1, Math.hypot(b.x - a.x, b.y - a.y))) return false
  return p.x >= Math.min(a.x, b.x) - eps && p.x <= Math.max(a.x, b.x) + eps && p.y >= Math.min(a.y, b.y) - eps && p.y <= Math.max(a.y, b.y) + eps
}

/** KiCad's label angle for EAGLE's label turn: the label's text runs the way EAGLE's does. */
function labelAngle(rot: Rot): number {
  const a = Math.round(rot.angle / 90) * 90
  if (rot.mirror) return normDeg(a + 180)
  return normDeg(a)
}

/**
 * The point nearest `p` on any of the wires, where a label EAGLE drew beside its wire is put to touch it (EAGLE joins a label to its segment
 * wherever it is drawn). On a level or upright wire that is the point beside it; on a slanted one, the nearer end: a point inside a slanted
 * wire is off the grid, rounded off the wire, and joins nothing.
 */
function nearestOn(segs: [Pt, Pt][], p: Pt): Pt {
  let best = segs[0][0]
  let dist = Infinity
  const consider = (c: Pt) => {
    const d = Math.hypot(c.x - p.x, c.y - p.y)
    if (d < dist) {
      dist = d
      best = c
    }
  }
  for (const [a, b] of segs) {
    const dx = b.x - a.x
    const dy = b.y - a.y
    if (Math.abs(dx) > 1e-9 && Math.abs(dy) > 1e-9) {
      consider(a)
      consider(b)
      continue
    }
    const len = dx * dx + dy * dy
    const t = len ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len)) : 0
    consider({ x: a.x + t * dx, y: a.y + t * dy })
  }
  return { x: round6(best.x), y: round6(best.y) }
}

class Box {
  minX = Infinity
  minY = Infinity
  maxX = -Infinity
  maxY = -Infinity
  get empty() {
    return this.minX > this.maxX
  }
  add(x: number, y: number) {
    this.minX = Math.min(this.minX, x)
    this.minY = Math.min(this.minY, y)
    this.maxX = Math.max(this.maxX, x)
    this.maxY = Math.max(this.maxY, y)
    return this
  }
}

function symbolBox(sym: ESymbol, inst: { x: number; y: number; rot: Rot }, box: Box) {
  const add = (x: number, y: number) => {
    const w = place({ x, y }, inst, inst.rot)
    box.add(w.x, w.y)
  }
  for (const w of sym.wires) {
    add(w.x1, w.y1)
    add(w.x2, w.y2)
  }
  for (const p of sym.pins) add(p.x, p.y)
  for (const r of sym.rects) {
    add(r.x1, r.y1)
    add(r.x2, r.y2)
  }
  for (const c of sym.circles) {
    add(c.x - c.radius, c.y - c.radius)
    add(c.x + c.radius, c.y + c.radius)
  }
  if (!sym.wires.length && !sym.pins.length) box.add(inst.x, inst.y)
}

const PAPERS: [string, number, number][] = [
  ["A4", 297, 210],
  ["A3", 420, 297],
  ["A2", 594, 420],
  ["A1", 841, 594],
  ["A0", 1189, 841],
]

/** The page that holds the drawing with a margin, and the shift that centres the drawing on it on the 100 mil grid (y flipped: EAGLE's y is up, the sheet's down). */
function pageFrame(box: Box): PageFrame {
  const w = box.maxX - box.minX
  const h = box.maxY - box.minY
  const margin = 30
  const fit = PAPERS.find(([, pw, ph]) => pw >= w + 2 * margin && ph >= h + 2 * margin)
  const [name, pw, ph] = fit ?? ["User", Math.ceil(w + 2 * margin), Math.ceil(h + 2 * margin)]
  const ox = snap((pw - w) / 2 - box.minX)
  const oy = snap((ph - h) / 2 + box.maxY)
  return { ox, oy, paper: name === "User" ? ["paper", q("User"), pw, ph] : ["paper", q(name)] }
}
