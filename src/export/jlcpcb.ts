import type { SupplierLand } from "@cherryblossom/api-contract"
import JSZip from "jszip"
import { naturalCompare } from "../lib/natural"
import { normalizeAngle, transformPoint } from "../lib/geometry"
import { SURFACE_FINISHES } from "../model/board"
import { componentFootprint, isSchematicPart, valueText } from "../model/instances"
import { lcscNumberOf, type LcscLookup } from "../model/lcscMatch"
import { findPart } from "../model/library"
import { inBom, inPositionFile } from "../model/partFlags"
import { withRuleAreaFlags } from "../model/ruleAreas"
import { padsByNumber } from "../model/supplier/model"
import type { ComponentInstance, Project, Vec2 } from "../model/types"
import { csvRow } from "./bom"
import { buildGerberFiles, slugify } from "./bundle"
import { quoteBoard } from "./fabQuote"

// The files for an order at JLCPCB, in its own formats. JLCPCB prices and orders boards only on its own site: its API is for its
// approved partners' own orders, and it has no upload that fills a cart for another tool (the website's guide, "Board prices and
// carts"). So the Export dialog hands the user what its order page takes, to upload there by hand: the Gerbers and drill files as
// one .zip, and for assembly a BOM by LCSC part number and a pick-and-place file (its "CPL").
//
// The CPL's rotation is the hard part. JLCPCB turns each part from the way its own footprint of that LCSC part is drawn (EasyEDA's,
// whose CPL it takes as it is), and those differ part by part, not only package by package: two 0603 LEDs it sells are drawn half a
// turn apart, its SOT-23 is a half turn from KiCad's, an RP2040's QFN is drawn as KiCad draws it and an MPU-6050's QFN a quarter turn
// off (read off its own lands, November 2026). So each part's turn is worked out from JLCPCB's footprint of its own LCSC number:
//   - a part built from that LCSC record sits on that very land (or on a footprinter land matched to it pad for pad): it is JLC's turn;
//   - else the record's land is read (`lands`, looked up by the caller) and matched to the part's land pin by pin;
//   - else the package's usual turn from KiCad's drawing (`PACKAGE_TURNS`), which the user is told to check in JLC's preview.
// A part drawn as KiCad draws it is turned as KiCad's own position file turns it: JLC takes the rotation as seen from the part's side,
// so a part on the bottom is turned the other way (as Fabrication Toolkit, the KiCad plugin for JLCPCB, writes it).

/** Where a part's rotation in the CPL comes from. */
export type JlcpcbTurnBasis =
  /** The part sits on JLCPCB's own footprint of its LCSC part: the rotation is the part's. */
  | "jlc"
  /** JLCPCB's footprint of its LCSC part, matched to the part's land pin by pin. */
  | "matched"
  /** The package's usual turn from KiCad's drawing to JLCPCB's: a guess. */
  | "package"
  /** As the land is drawn, with nothing to go on. */
  | "drawn"

export interface JlcpcbPlacement {
  ref: string
  /** Where JLCPCB puts the part's middle, in the Gerbers' frame (mm, y up). */
  x: number
  y: number
  /** Degrees counter-clockwise, as seen from the part's side. */
  rotation: number
  side: "top" | "bottom"
  lcsc: string | null
  basis: JlcpcbTurnBasis
  /** Whether to check its rotation in JLCPCB's placement preview: a turn not read off JLCPCB's footprint, on a part a half turn changes. */
  check: boolean
}

export interface JlcpcbBomLine {
  comment: string
  refs: string[]
  footprint: string
  lcsc: string | null
}

/** A land as JLCPCB draws it: the pads of the LCSC part's own footprint, as the supplier record gives them. */
export type JlcpcbLand = Pick<SupplierLand, "pads">

export interface JlcpcbOrder {
  placements: JlcpcbPlacement[]
  bom: JlcpcbBomLine[]
}

/**
 * The usual turn from KiCad's drawing of a package to JLCPCB's, for a part with no LCSC number to read JLCPCB's own footprint by,
 * first match wins, on the land's name with everything but letters and digits taken out (KiCad's `SOT-23-5` and the footprinter's
 * `sot23_5` both read `SOT235`). Read off JLCPCB's lands where noted (`measured`), else where Fabrication Toolkit's table and
 * JLCKicadTools' agree. QFN, DFN, LGA and LEDs are not here: JLCPCB draws them differently from part to part.
 */
const PACKAGE_TURNS: [RegExp, number][] = [
  [/^SOT223/, 180], // measured: AMS1117 (C6186, C6187, C347222), LD1117 (C134077)
  [/^SOT235/, 180], // measured: AP2112K (C22365427)
  [/^SOT236/, 270], // measured: DW01A (C351410), USBLC6-2SC6 (C2687116)
  [/^TSOT23/, 180],
  [/^SOT23/, 180], // measured: XC6206 (C5446), AO3400A (C20917), AO3401A (C15127), 2N7002 (C8545), MMBT3904 (C20526), SS8050 (C2150)
  [/^SOT89/, 180],
  [/^SOT(353|363)/, 180],
  [/^(SOIC|SOP|SO)\d/, 270], // measured: NE555 (C7593, C18164403), LM358 (C2984960), INA219 (C138706), CH340C (C84681), W25Q128 (C2456298)
  [/^H?TSSOP/, 270], // measured: MCP2515 (C185941), FS8205A (C16052)
  [/^SSOP/, 270],
  [/^V?SSOP|^MSOP/, 270], // measured: ADS1115 MSOP-10 (C37593) and VSSOP-10 (C2868291)
  [/^[LT]?QFP/, 270], // measured: STM32F103C8T6 LQFP-48 (C8734), ATmega328P TQFP-32 (C14877)
]

const CHIP = /(?:^|[_-])(01005|0201|0402|0603|0805|1206|1210|1812|2010|2512)(?:[_-]|$)/i

/** The usual turn of a land's package from KiCad's drawing to JLCPCB's, or null when there is none to go by. */
export function packageTurn(landName: string): number | null {
  const key = landName.slice(landName.lastIndexOf(":") + 1).toUpperCase().replace(/[^A-Z0-9]/g, "")
  return PACKAGE_TURNS.find(([re]) => re.test(key))?.[1] ?? null
}

/** A quarter turn counter-clockwise, `q` times. */
const quarter = (p: Vec2, q: number): Vec2 => (q === 1 ? { x: -p.y, y: p.x } : q === 2 ? { x: -p.x, y: -p.y } : q === 3 ? { x: p.y, y: -p.x } : p)

/**
 * The quarter turn that puts JLCPCB's land of a part on the part's own, pin by pin, and where JLCPCB's origin (the point it places)
 * is then in the part's land: null when the pins don't say (another package, pads numbered otherwise, or two turns that fit alike).
 * The two lands may differ by a fraction of a millimetre (KiCad's SOT-23 pads are 0.14 mm further out than JLCPCB's), so this is
 * looser than the 3D model's `landTransform`, and asks instead that the turn found fit far better than any other.
 */
export function jlcpcbLandTurn(jlc: { number: string | null; x: number; y: number }[], ours: { number: string | null; x: number; y: number }[]): { turn: number; origin: Vec2 } | null {
  const a = padsByNumber(jlc)
  const b = padsByNumber(ours)
  const pairs = [...a].filter(([k]) => b.has(k)).map(([k, p]) => [p, b.get(k)!] as const)
  if (pairs.length < 2 || pairs.length < 0.75 * Math.max(a.size, b.size)) return null
  const mean = (pts: Vec2[]) => ({ x: pts.reduce((s, p) => s + p.x, 0) / pts.length, y: pts.reduce((s, p) => s + p.y, 0) / pts.length })
  const target = mean(pairs.map(([, q]) => q))
  const reach = 2 * Math.max(...pairs.map(([, q]) => Math.hypot(q.x - target.x, q.y - target.y)))
  if (reach < 1e-3) return null
  const fits = [0, 1, 2, 3]
    .map((q) => {
      const turned = pairs.map(([p]) => quarter(p, q))
      const c = mean(turned)
      const shift = { x: target.x - c.x, y: target.y - c.y }
      const error = Math.max(...turned.map((p, i) => Math.hypot(p.x + shift.x - pairs[i][1].x, p.y + shift.y - pairs[i][1].y)))
      return { q, shift, error }
    })
    .sort((m, n) => m.error - n.error)
  const [best, next] = fits
  if (best.error > Math.max(0.4, 0.15 * reach) || next.error < 2 * best.error + 0.25) return null
  return { turn: best.q * 90, origin: best.shift }
}

/** The LCSC part number a part is ordered by: its own field (a KiCad board's "LCSC Part" and the like too), its part's, or the record it was built from. */
export function jlcpcbPartNumber(project: Project, c: ComponentInstance): string | null {
  const spec = project.parts?.find((s) => s.id === c.partId)
  const fromRecord = spec?.source?.supplier?.lcsc?.trim().toUpperCase()
  return lcscNumberOf(c) ?? (spec ? lcscNumberOf(spec) : null) ?? (fromRecord && /^C\d{2,}$/.test(fromRecord) ? fromRecord : null) ?? lcscNumberOf({ props: findPart(c.partId)?.defaultProps ?? {} })
}

/** The parts JLCPCB assembles: in the BOM and the position file, one line per designator (a part's other units are not parts). */
function assembled(project: Project): ComponentInstance[] {
  const seen = new Set<string>()
  return project.components
    .filter((c) => {
      const part = findPart(c.partId)
      if (!part || !isSchematicPart(part) || part.unitOf || !inBom(c) || !inPositionFile(c) || seen.has(c.ref)) return false
      if (!componentFootprint(c)?.pads.length) return false
      seen.add(c.ref)
      return true
    })
    .sort((a, b) => naturalCompare(a.ref, b.ref))
}

/** Whether the part sits on JLCPCB's own footprint of `lcsc`: built from that record, on its land or a land matched to it pad for pad. */
function onJlcLand(project: Project, c: ComponentInstance, lcsc: string | null): boolean {
  const spec = project.parts?.find((s) => s.id === c.partId)
  const s = spec?.source
  return !!lcsc && s?.land === "supplier" && s.supplier?.lcsc.toUpperCase() === lcsc && c.footprint === spec?.footprint
}

/** The land's name to read a package by: KiCad's footprint for a part from KiCad, else the editor's. */
function landName(project: Project, c: ComponentInstance): string {
  const s = project.parts?.find((p) => p.id === c.partId)?.source
  return c.fpid || s?.database?.footprint || s?.file?.footprint || c.footprint
}

/** A two-pad resistor, capacitor, inductor, ferrite or fuse in a chip package: half a turn is the same part, so its rotation can't be wrong. */
function symmetric(project: Project, c: ComponentInstance, pads: number): boolean {
  const name = landName(project, c)
  return pads === 2 && /^(R|C|L|FB|F)\d/i.test(c.ref) && CHIP.test(name.slice(name.lastIndexOf(":") + 1))
}

/** The LCSC numbers whose JLCPCB footprint the CPL would read (`lands`): parts that have one, don't sit on it, and a half turn would change. */
export function jlcpcbLandsWanted(source: Project): string[] {
  const project = withRuleAreaFlags(source)
  const out = new Set<string>()
  for (const c of assembled(project)) {
    const lcsc = jlcpcbPartNumber(project, c)
    if (lcsc && !onJlcLand(project, c, lcsc) && !symmetric(project, c, componentFootprint(c)!.pads.length)) out.add(lcsc)
  }
  return [...out]
}

/** Every assembled part's place and rotation as JLCPCB takes them, and the BOM's lines. `lands` are JLCPCB's footprints by LCSC number. */
export function jlcpcbOrder(source: Project, lands: ReadonlyMap<string, JlcpcbLand | null> = new Map()): JlcpcbOrder {
  const project = withRuleAreaFlags(source)
  const placements: JlcpcbPlacement[] = []
  const lines = new Map<string, JlcpcbBomLine>()
  for (const c of assembled(project)) {
    const land = componentFootprint(c)!
    const lcsc = jlcpcbPartNumber(project, c)
    const bottom = c.pcb.side === "bottom"
    let basis: JlcpcbTurnBasis
    let turn = 0
    let origin: Vec2 = { x: 0, y: 0 }
    const jlc = lcsc ? lands.get(lcsc) : null
    const fit = jlc?.pads.length ? jlcpcbLandTurn(jlc.pads.map((p) => ({ number: p.number || null, x: p.x, y: p.y })), land.pads.map((p) => ({ number: p.pin, x: p.x, y: p.y }))) : null
    if (onJlcLand(project, c, lcsc)) basis = "jlc"
    else if (fit) {
      basis = "matched"
      turn = fit.turn
      origin = fit.origin
    } else {
      const usual = packageTurn(landName(project, c))
      basis = usual === null ? "drawn" : "package"
      turn = usual ?? 0
      // JLCPCB's footprints of through-hole parts are drawn about their pads' middle, where KiCad's often start at pin 1.
      if (land.pads.some((p) => p.layer === "through")) {
        const xs = land.pads.map((p) => p.x)
        const ys = land.pads.map((p) => p.y)
        origin = { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 }
      }
    }
    const at = transformPoint(origin, c.pcb, c.pcb.rot, bottom)
    // Two pads matched by number may still be the other way round: a supplier's pin 1 of an LED or a tantalum is not always KiCad's.
    const sure = basis === "jlc" || (basis === "matched" && land.pads.filter((p) => p.pin).length > 2)
    placements.push({
      ref: c.ref,
      x: at.x,
      y: at.y,
      rotation: normalizeAngle((bottom ? -c.pcb.rot : c.pcb.rot) + turn),
      side: bottom ? "bottom" : "top",
      lcsc,
      basis,
      check: !sure && !symmetric(project, c, land.pads.length),
    })

    const part = findPart(c.partId)!
    const mpn = c.props.mpn ?? part.mpn ?? ""
    const comment = valueText(c, part) || mpn || part.name
    const footprint = footprintLabel(project, c)
    const key = JSON.stringify([comment, footprint, lcsc ?? "", mpn])
    const line = lines.get(key)
    if (line) line.refs.push(c.ref)
    else lines.set(key, { comment, refs: [c.ref], footprint, lcsc })
  }
  return { placements, bom: [...lines.values()] }
}

/** The footprint as JLCPCB's BOM matching reads it: a chip's size (`0603`), else the package (`SOT-23-5`, `SOIC-8`), else the land's name. */
function footprintLabel(project: Project, c: ComponentInstance): string {
  const spec = project.parts?.find((s) => s.id === c.partId)
  const name = landName(project, c)
  const short = name.slice(name.lastIndexOf(":") + 1)
  const chip = CHIP.exec(short)
  if (chip) return chip[1]
  const pkg = c.props.package ?? spec?.props.package
  if (pkg?.trim()) return pkg.trim()
  const f = /^(sot|soic|tssop|ssop|msop|qfn|lqfp|tqfp|qfp|dfn|sod|sop)(\d+)(?:_(\d+))?$/i.exec(short)
  if (f) return `${f[1].toUpperCase()}-${f[2]}${f[3] ? `-${f[3]}` : ""}`
  // The footprinter's through-hole parts, as a catalogue names them.
  const header = /^pinrow(\d+)(?:_p([\d.]+)mm)?/i.exec(short)
  if (header) return `Header 1x${header[1]} P${header[2] ?? "2.54"}mm`
  const radial = /^electrolytic_d([\d.]+)mm_p([\d.]+)mm/i.exec(short)
  if (radial) return `Radial D${radial[1]}mm P${radial[2]}mm`
  // A supplier's land is named after its package and record (`sot223_c6186-1a2b3c`): the package alone.
  return short.replace(/_c\d+-[0-9a-z]+$/i, "")
}

const mm = (v: number) => `${(Math.round(v * 1e4) / 1e4 || 0).toFixed(4)}mm`

/** JLCPCB's BOM: Comment, Designator, Footprint and LCSC Part #, one line per part it buys. */
export function jlcpcbBomCsv(order: JlcpcbOrder): string {
  const lines = [csvRow(["Comment", "Designator", "Footprint", "LCSC Part #"])]
  for (const l of [...order.bom].sort((a, b) => naturalCompare(a.refs[0], b.refs[0]))) lines.push(csvRow([l.comment, l.refs.sort(naturalCompare).join(", "), l.footprint, l.lcsc ?? ""]))
  return lines.join("\n") + "\n"
}

/** JLCPCB's CPL (pick-and-place): Designator, Mid X, Mid Y, Layer and Rotation, as its sample file has them. */
export function jlcpcbCplCsv(order: JlcpcbOrder): string {
  const lines = [csvRow(["Designator", "Mid X", "Mid Y", "Layer", "Rotation"])]
  for (const p of order.placements) lines.push(csvRow([p.ref, mm(p.x), mm(p.y), p.side === "bottom" ? "Bottom" : "Top", p.rotation]))
  return lines.join("\n") + "\n"
}

/** "D1, Q2 and U3". */
const listRefs = (refs: string[]) => (refs.length > 1 ? `${refs.slice(0, -1).join(", ")} and ${refs[refs.length - 1]}` : refs.join(""))

/** What the user still has to do on JLCPCB's site, by designator. */
export function jlcpcbTodo(order: JlcpcbOrder): { noNumber: string[]; check: string[] } {
  return {
    noNumber: order.placements.filter((p) => !p.lcsc).map((p) => p.ref),
    check: order.placements.filter((p) => p.check).map((p) => p.ref),
  }
}

/** How to order, step by step, with the settings the Gerbers don't carry. */
function howToOrder(project: Project, base: string, order: JlcpcbOrder): string {
  const board = quoteBoard(project)
  const finish = SURFACE_FINISHES.find((f) => f.value === board.finish)?.label ?? board.finish
  const { noNumber, check } = jlcpcbTodo(order)
  const top = order.placements.filter((p) => p.side === "top").length
  const bottom = order.placements.length - top
  const sides = top && bottom ? "both sides" : bottom ? "the bottom side" : "the top side"
  const steps = [
    `On jlcpcb.com, start an order and add ${base}-gerbers.zip as the Gerber file, as it is: don't unzip it.`,
    [
      "Set what the Gerbers don't say, as the board is set in Cherry Blossom:",
      `   Layers: ${board.layers}`,
      `   Thickness: ${board.thicknessMm} mm`,
      `   Outer copper: ${board.copperOz} oz`,
      `   Surface finish: ${finish}`,
      `   Solder mask: ${board.maskColor}`,
      `   Silkscreen: ${board.silkColor}`,
    ].join("\n"),
  ]
  if (order.placements.length) {
    steps.push(
      `For assembly, turn on PCB Assembly, with parts on ${sides}, and go on to its files.`,
      `Add ${base}-bom.csv as the BOM and ${base}-cpl.csv as the CPL (the pick-and-place file).`,
      noNumber.length
        ? `Check the part JLCPCB matched to each line of the BOM. ${listRefs(noNumber)} ${noNumber.length === 1 ? "has" : "have"} no LCSC part number: pick one for ${noNumber.length === 1 ? "it" : "each"}.`
        : "Check the part JLCPCB matched to each line of the BOM: every line has an LCSC part number.",
      check.length
        ? `Check each part's place and rotation in JLCPCB's placement preview, and above all ${listRefs(check)}: ${check.length === 1 ? "its rotation is" : "their rotations are"} not read off JLCPCB's own footprint of the part, and a polarised part the wrong way round won't work.`
        : "Check each part's place and rotation in JLCPCB's placement preview: each rotation is read off JLCPCB's own footprint of the part, or doesn't matter.",
    )
  } else steps.push(`The board has no parts to assemble: the Gerbers alone order bare boards.`)
  return [
    `How to order ${project.name} from JLCPCB`,
    "",
    "These are JLCPCB's formats. Cherry Blossom doesn't send them: you upload them on jlcpcb.com and order there, on your own account.",
    "",
    ...steps.map((s, i) => `${i + 1}. ${s}`),
    "",
    order.placements.length
      ? `Parts to assemble: ${order.placements.length}, ${top && bottom ? `${top} on the top and ${bottom} on the bottom` : `all on the ${bottom ? "bottom" : "top"}`}. With an LCSC part number: ${order.placements.length - noNumber.length}.`
      : "",
  ]
    .join("\n")
    .trimEnd()
    .concat("\n")
}

export interface JlcpcbExport {
  /** The files by name: the Gerber .zip, the BOM, the CPL and how to order. */
  files: Record<string, string | Uint8Array>
  order: JlcpcbOrder
}

/** The files JLCPCB's order page takes, from the project and JLCPCB's footprints of its parts (`lands`, by LCSC number). */
export async function jlcpcbFiles(project: Project, lands?: ReadonlyMap<string, JlcpcbLand | null>): Promise<JlcpcbExport> {
  const base = slugify(project.name)
  const gerbers = new JSZip()
  for (const [name, content] of Object.entries(buildGerberFiles(project))) gerbers.file(name, content)
  const order = jlcpcbOrder(project, lands)
  return {
    order,
    files: {
      [`${base}-gerbers.zip`]: await gerbers.generateAsync({ type: "uint8array", compression: "DEFLATE" }),
      [`${base}-bom.csv`]: jlcpcbBomCsv(order),
      [`${base}-cpl.csv`]: jlcpcbCplCsv(order),
      "how-to-order.txt": howToOrder(project, base, order),
    },
  }
}

/** How many LCSC numbers one export looks up at most: each is a request. The rest are turned by their package. */
export const MAX_LAND_LOOKUPS = 100

/**
 * JLCPCB's footprints of the parts that need one (`jlcpcbLandsWanted`), looked up a few at a time. A number nothing has, or whose
 * lookup fails, is left out: its part is turned by its package, and the user told to check it.
 */
export async function lookUpJlcpcbLands(project: Project, lookup: LcscLookup, signal?: AbortSignal): Promise<Map<string, JlcpcbLand | null>> {
  const wanted = jlcpcbLandsWanted(project).slice(0, MAX_LAND_LOOKUPS)
  const lands = new Map<string, JlcpcbLand | null>()
  let next = 0
  const worker = async () => {
    while (next < wanted.length && !signal?.aborted) {
      const lcsc = wanted[next++]
      try {
        lands.set(lcsc, (await lookup(lcsc, signal))?.land ?? null)
      } catch {
        lands.set(lcsc, null)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, wanted.length) }, worker))
  signal?.throwIfAborted()
  return lands
}

/** The files as one .zip to download, JLCPCB's footprints looked up first when there is a `lookup`. */
export async function jlcpcbZip(project: Project, options: { lookup?: LcscLookup | null; signal?: AbortSignal } = {}): Promise<{ bytes: Uint8Array; order: JlcpcbOrder; contents: string[] }> {
  const lands = options.lookup ? await lookUpJlcpcbLands(project, options.lookup, options.signal) : undefined
  const { files, order } = await jlcpcbFiles(project, lands)
  const zip = new JSZip()
  for (const [name, content] of Object.entries(files)) zip.file(name, content)
  return { bytes: await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }), order, contents: Object.keys(files) }
}
