import type { PartIndexPart } from "@cherryblossom/api-contract"
import { customPartId, registerProjectParts } from "../../model/customParts"
import { libraryFootprint } from "../../model/footprintLibrary"
import { draftFromIndexPart } from "../../model/indexPart"
import { schematicBounds } from "../../model/instances"
import { librarySymbolsOf } from "../../model/kicad/schematic/libraries"
import { drawingFromLib, resolveLibSymbol, specFromSymbol } from "../../model/kicad/schematic/symbols"
import type { LibSymbol } from "../../model/kicad/schematic/types"
import { findPart, unitTwinId } from "../../model/library"
import { addComponent, createProject } from "../../model/ops"
import { supplierFootprint } from "../../model/supplier/build"
import type { ComponentInstance, CustomPartSpec, FootprintDef, PartDef, Project, SymbolDrawing } from "../../model/types"
import type { PartLibrarySource } from "./types"

// The part as a project of its own: the one part, every unit of it placed on the sheet and the part on a board just big enough
// for it, so the editor's own exporters (KiCad's, Altium's) write it as they write any board, and the EAGLE writer reads it the
// way the others do. Built in the caller's scope (`model/scope.ts`): it registers the part and its land pattern.

/** A name safe as a file name and as a symbol or footprint name in KiCad, Altium and EAGLE: letters, digits and `._-+`. */
export const safeName = (text: string, fallback = "part") =>
  text
    .replace(/[^A-Za-z0-9._+-]+/g, "_")
    .replace(/^[_.]+|_+$/g, "")
    .slice(0, 80) || fallback

/**
 * The land pattern's name in every library: KiCad's own footprint name, or the supplier's package and record (`SOT-223_C6186`); for a
 * footprint taken from elsewhere than the record (`PartLibrarySource.origin`), the name it has there.
 */
export function footprintName(part: PartIndexPart, given?: string): string {
  const kicad = given ?? (part.source === "kicad" ? part.provenance.footprint?.slice(part.provenance.footprint.indexOf(":") + 1) : undefined)
  const name = kicad ? safeName(kicad) : safeName(`${part.package ?? "Footprint"}_${part.lcsc ?? part.sourceKey}`)
  // A name the editor's own library has would resolve to that land, not this one.
  return libraryFootprint(name) ? `${name}_1` : name
}

export interface OnePart {
  project: Project
  /** The part on the board: unit 1, at the origin of the sheet and of the board. */
  component: ComponentInstance
  /** Every placed unit, unit 1 first. */
  units: ComponentInstance[]
  part: PartDef
  spec: CustomPartSpec
  land: FootprintDef
  /** Whether the symbol is KiCad's own drawing or the editor's, drawn from the pins (a box, or the supplier's kind of symbol). */
  drawn: "kicad" | "editor"
  notes: string[]
}

/** Where a project part made from a stored part says it came from. */
const props = (part: PartIndexPart): Record<string, string> => ({
  value: part.mpn,
  mpn: part.mpn,
  ...(part.manufacturer ? { manufacturer: part.manufacturer } : {}),
  ...(part.datasheet ? { datasheet: part.datasheet } : {}),
  ...(part.lcsc ? { lcsc: part.lcsc } : {}),
})

/** Every symbol of KiCad symbol files, by name; a text that isn't a symbol library adds none. */
function librarySymbols(texts: string[]): Map<string, LibSymbol> {
  const out = new Map<string, LibSymbol>()
  for (const text of texts) {
    let symbols: Map<string, LibSymbol>
    try {
      symbols = librarySymbolsOf(text)
    } catch {
      continue
    }
    for (const [name, lib] of symbols) out.set(name, lib)
  }
  return out
}

/** KiCad's own drawing of the symbol, as a part on `land`; null when there is no KiCad symbol, and a reason when it can't be drawn. */
function kicadSymbolPart(source: PartLibrarySource, land: FootprintDef, draft: Omit<CustomPartSpec, "id">): { spec: CustomPartSpec; drawing: SymbolDrawing; key: string } | { error: string } | null {
  const symbol = source.kicad?.symbol
  if (!symbol) return null
  let libs: Map<string, LibSymbol>
  try {
    libs = librarySymbols([symbol.text, ...(source.kicad?.base ? [source.kicad.base.text] : [])])
  } catch (e) {
    return { error: `KiCad's symbol file could not be read: ${e instanceof Error ? e.message : String(e)}` }
  }
  const name = symbol.ref.slice(symbol.ref.indexOf(":") + 1)
  const own = libs.get(name)
  if (!own) return { error: `KiCad's symbol file has no symbol ${name}` }
  let resolved
  try {
    resolved = resolveLibSymbol(own, (n) => libs.get(n))
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
  const { drawing, problems } = drawingFromLib(resolved)
  if (problems.length) return { error: `KiCad's drawing of the symbol has what the editor can't draw: ${problems[0]}` }
  // The pads must be the pins' numbers: the stored record paired them, and a drawing whose pins have no pad is not this part.
  const padNumbers = new Set(land.pads.flatMap((p) => (p.pin ? [p.pin] : [])))
  const lost = drawing.pins.filter((p) => p.number && !padNumbers.has(p.number) && p.type !== "no_connect")
  if (lost.length) return { error: `KiCad's symbol has pins with no pad on the footprint (${lost.slice(0, 4).map((p) => p.number).join(", ")})` }
  const { spec, key } = specFromSymbol(resolved, drawing, land.name)
  const full: Omit<CustomPartSpec, "id"> = {
    ...spec,
    name: draft.name,
    description: draft.description,
    category: draft.category,
    refPrefix: spec.refPrefix || draft.refPrefix,
    props: { ...spec.props, ...draft.props, value: draft.name },
    valueProp: "value",
    ...(draft.keywords ? { keywords: draft.keywords } : {}),
    ...(draft.source ? { source: draft.source } : {}),
  }
  return { spec: { id: customPartId(full), ...full }, drawing, key }
}

/**
 * The stored part as a project of one part. KiCad's parts are drawn with KiCad's own symbol when its file is given (the shapes, the units,
 * where its fields sit), and fall back to the editor's drawing from the pins when that file can't be drawn; a supplier's record is the
 * editor's drawing, as the editor places it. The land pattern is the record's own copper, silkscreen and courtyard, never the editor's
 * library land it may match, so the download is the source's land.
 */
export function onePartProject(source: PartLibrarySource): OnePart | { error: string } {
  const { part } = source
  const notes: string[] = []
  // A stored record always has pins and a land (the parts index's); a part read some other way may not.
  if (!part.pins?.length) return { error: `${part.mpn} has no pins` }
  if (!part.land?.pads?.length) return { error: `${part.mpn} has no land pattern` }
  const draft = draftFromIndexPart(part)
  if ("error" in draft) return { error: draft.error }
  const raw = supplierFootprint({ land: part.land, package: part.package, lcsc: part.lcsc ?? part.sourceKey })
  if (!raw) return { error: `${part.mpn} has no land pattern` }
  const land: FootprintDef = { ...raw, name: footprintName(part, source.origin?.footprintName) }
  const own: Omit<CustomPartSpec, "id"> = { ...draft.draft, footprint: land.name, props: { ...draft.draft.props, ...props(part) } }

  let spec: CustomPartSpec = { id: customPartId(own), ...own }
  let symbols: Record<string, SymbolDrawing> | undefined
  let drawn: OnePart["drawn"] = "editor"
  const kicad = kicadSymbolPart(source, land, own)
  if (kicad && "error" in kicad) notes.push(`${kicad.error}, so the symbol is drawn from the part's pins instead.`)
  else if (kicad) {
    spec = kicad.spec
    symbols = { [kicad.key]: kicad.drawing }
    drawn = "kicad"
  }

  const base = createProject(part.mpn, part.description ?? "")
  const pad = 2
  const c = land.courtyard
  const board = {
    ...base.board,
    x: (c.minX + c.maxX) / 2,
    y: (c.minY + c.maxY) / 2,
    width: Math.max(5, Math.ceil(c.maxX - c.minX + 2 * pad)),
    height: Math.max(5, Math.ceil(c.maxY - c.minY + 2 * pad)),
    cornerRadius: 0,
  }
  let project: Project = { ...base, board, parts: [spec], footprints: [land], ...(symbols ? { symbols } : {}) }
  registerProjectParts(project)
  const def = findPart(spec.id)
  if (!def) return { error: `${part.mpn} could not be built as a part` }

  // Unit 1 is the part, on the board; the other units are placements of its twin, side by side on the sheet, one reference for all.
  const ref = `${spec.refPrefix || "U"}1`
  const count = def.units?.count ?? 1
  const units: ComponentInstance[] = []
  let x = 0
  for (let unit = 1; unit <= count; unit++) {
    const added = addComponent(project, unit === 1 ? spec.id : unitTwinId(spec.id), {
      ref,
      sch: { x, y: 0 },
      ...(unit === 1 ? { pcb: { x: 0, y: 0, placed: true } } : {}),
    })
    const placed: ComponentInstance = unit === 1 ? added.component : { ...added.component, unit }
    project = unit === 1 ? added.project : { ...added.project, components: [...project.components, placed] }
    units.push(placed)
    // The next unit starts clear of this one's right edge (units of a part are drawn alike), on the 0.1 grid.
    const b = schematicBounds(placed)
    x = Math.ceil((b.maxX - (b.minX - placed.sch.x) + 0.4) * 10) / 10
  }
  return { project, component: units[0], units, part: def, spec, land, drawn, notes }
}
