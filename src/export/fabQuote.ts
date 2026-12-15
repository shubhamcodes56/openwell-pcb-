import type { FabQuoteBoard } from "@cherryblossom/api-contract"
import { boardColors, boardFinish, SURFACE_FINISHES } from "../model/board"
import { copperCount } from "../model/stack"
import type { Project } from "../model/types"
import { boardBox } from "../model/zones"
import { drillHoles, npthHoles } from "./excellon"
import { colorWord } from "./notes"

// What a fab prices a bare board by, read off the project, and OSH Park's price for it. The Export dialog shows these beside the
// fabrication files (`panels/FabQuotes.tsx`); the fabs whose APIs price boards for another tool are asked by the host (`store/fabQuotes.ts`).

const round3 = (v: number) => Math.round(v * 1000) / 1000

/** The board as a fab prices it: its size, layers, materials and smallest features. Nothing is chosen; everything is the project's. */
export function quoteBoard(project: Project): FabQuoteBoard {
  const b = project.board
  const box = boardBox(b)
  const colors = boardColors(b)
  const r = project.rules
  const holes = [...drillHoles(project), ...npthHoles(project)].map((h) => h.diameter).filter((d) => d > 0)
  const widths = project.traces.map((t) => t.width).filter((w) => w > 0)
  const gaps = [r.clearance, ...(r.netClasses ?? []).map((c) => c.clearance), ...(r.clearanceRules ?? []).map((c) => c.clearance)].filter((v): v is number => typeof v === "number" && v > 0)
  return {
    layers: copperCount(b),
    widthMm: round3(box.maxX - box.minX),
    heightMm: round3(box.maxY - box.minY),
    thicknessMm: b.thickness,
    copperOz: b.copperWeight ?? 1,
    finish: boardFinish(b),
    maskColor: colorWord(colors.mask),
    silkColor: colorWord(colors.silk),
    minTraceMm: round3(widths.length ? Math.min(...widths) : r.traceWidth),
    minSpaceMm: round3(Math.min(...gaps)),
    minHoleMm: holes.length ? round3(Math.min(...holes)) : null,
  }
}

/**
 * What a fab's price is for, in a line: the figures that move it most. They are the board's own settings, not the fab's
 * defaults, and the finish above all: ten 10 cm ENIG boards cost PCBWay's quote several times what HASL ones do.
 */
export function pricedAs(board: FabQuoteBoard): string {
  const finish = SURFACE_FINISHES.find((f) => f.value === board.finish)?.label ?? board.finish
  return `${board.layers} layers, ${board.thicknessMm} mm, ${board.copperOz} oz copper, ${finish}, ${board.maskColor} mask`
}

// ---------- OSH Park, from its published prices ----------

/**
 * OSH Park's services and prices as docs.oshpark.com/services lists them (read November 2026): a price per square inch of the
 * board's bounding box for each set of three copies, free shipping anywhere. Its quote is that arithmetic, so it is worked out
 * here rather than asked of anyone; the upload page shows OSH Park's own figure before anything is paid.
 */
export const OSH_PARK_PRICES_URL = "https://docs.oshpark.com/services/"

export interface OshParkOption {
  service: string
  /** Copies made: a multiple of 3 (a multiple of 10 for the two-layer Medium Run). */
  quantity: number
  price: number
  /** When it ships, as OSH Park says it. */
  ships: string
}

export type OshParkQuote =
  | {
      ok: true
      /** The cheapest option for at least the quantity asked first, then the rest. */
      options: OshParkOption[]
      /** The board's area as OSH Park bills it, in square inches. */
      squareInches: number
      /** What OSH Park makes differently from the board, a sentence each. */
      differs: string[]
    }
  | { ok: false; message: string }

const MM_PER_IN = 25.4
const MIL = 0.0254
const mils = (mm: number) => `${Math.round(mm / MIL)} mil`

interface Service {
  service: string
  perSquareInch: number
  ships: string
  /** Copies come in multiples of this. */
  multiple: number
  /** The least area an order may be, in square inches. */
  minArea?: number
}

const PROTO = (perSquareInch: number, ships: string, service = "Prototype"): Service => ({ service, perSquareInch, ships, multiple: 3 })

/** Each layer count's services, and the figures a board must keep to on it. */
const OSH_PARK: Record<number, { services: (b: FabQuoteBoard) => Service[]; trace: number; drill: number }> = {
  2: {
    services: (b) =>
      b.copperOz === 2 || b.thicknessMm < 1.2
        ? [PROTO(5, "in 12 to 21 days", "2oz 0.8mm")]
        : [PROTO(5, "in 9 to 12 days"), PROTO(10, "in 4 to 5 business days", "Super Swift"), { service: "Medium Run", perSquareInch: 1, ships: "in 12 to 21 days", multiple: 10, minArea: 100 }],
    trace: 6 * MIL,
    drill: 10 * MIL,
  },
  4: {
    services: () => [PROTO(10, "in 9 to 14 days"), PROTO(20, "in 5 to 6 business days", "Super Swift"), { service: "Medium Run", perSquareInch: 2, ships: "in 12 to 21 days", multiple: 3, minArea: 100 }],
    trace: 5 * MIL,
    drill: 10 * MIL,
  },
  6: { services: () => [PROTO(15, "in 12 to 21 days")], trace: 5 * MIL, drill: 8 * MIL },
}

const money = (v: number) => Math.round(v * 100) / 100

/** OSH Park's prices for `quantity` of a board, cheapest first, or why it doesn't make it. */
export function oshParkQuote(board: FabQuoteBoard, quantity: number): OshParkQuote {
  const layers = board.layers === 1 ? 2 : board.layers
  const spec = OSH_PARK[layers]
  if (!spec) return { ok: false, message: `OSH Park makes boards of 2, 4 and 6 layers, and this one has ${board.layers}.` }
  // OSH Park bills the smallest rectangle round the design, each side rounded to a thousandth of an inch.
  const w = Math.round((board.widthMm / MM_PER_IN) * 1000) / 1000
  const h = Math.round((board.heightMm / MM_PER_IN) * 1000) / 1000
  if (Math.min(w, h) < 0.25) return { ok: false, message: "OSH Park's smallest board is 0.25 inches on a side." }
  if (Math.max(w, h) > 22 || Math.min(w, h) > 16) return { ok: false, message: "OSH Park's largest board is 16 by 22 inches." }
  const area = Math.round(w * h * 1000) / 1000

  const options: OshParkOption[] = []
  for (const s of spec.services(board)) {
    const copies = Math.ceil(Math.max(1, quantity) / s.multiple) * s.multiple
    if (s.minArea && copies * area < s.minArea) continue
    // Each set of three is priced; Medium Run is priced per board, its area times the copies.
    const price = s.multiple === 3 && !s.minArea ? (copies / 3) * area * s.perSquareInch : copies * area * s.perSquareInch
    options.push({ service: s.service, quantity: copies, price: money(price), ships: s.ships })
  }
  options.sort((a, b) => a.price - b.price || a.quantity - b.quantity)

  const differs: string[] = []
  const standard = layers === 2 && (board.copperOz === 2 || board.thicknessMm < 1.2) ? { thickness: 0.8, oz: 2 } : { thickness: 1.6, oz: 1 }
  if (Math.abs(board.thicknessMm - standard.thickness) > 1e-6 || board.copperOz !== standard.oz) {
    differs.push(`Made ${standard.thickness} mm thick with ${standard.oz} oz copper, not ${board.thicknessMm} mm and ${board.copperOz} oz`)
  }
  if (board.finish !== "enig") differs.push("ENIG finish, the only one OSH Park offers")
  if (board.maskColor !== "purple") differs.push("Purple solder mask, the only colour OSH Park makes")
  if (Math.min(board.minTraceMm, board.minSpaceMm) < spec.trace - 1e-6) {
    differs.push(`The board has ${mils(Math.min(board.minTraceMm, board.minSpaceMm))} traces or gaps, finer than OSH Park's ${mils(spec.trace)} on ${layers} layers`)
  }
  if (board.minHoleMm !== null && board.minHoleMm < spec.drill - 1e-6) differs.push(`The board has ${mils(board.minHoleMm)} holes, smaller than OSH Park's ${mils(spec.drill)}`)
  return { ok: true, options, squareInches: area, differs }
}
