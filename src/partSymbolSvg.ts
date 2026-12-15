import { drawingFromLib, resolveLibSymbol } from "./model/kicad/schematic/symbols"
import { symbolsInText } from "./model/kicad/schematic/libraries"
import type { LibSymbol } from "./model/kicad/schematic/types"
import { drawingPinsOf, drawnPart, symbolOf } from "./model/symbolDrawing"
import type { ComponentInstance, PartDef } from "./model/types"
import { symbol } from "./ai/vision/schematicSvg"
import { esc, n } from "./ai/vision/svg"
import { SCH_LIGHT } from "./editor/theme"

/**
 * `@cherryblossom/editor/part-symbol`: a part's symbol as the editor draws it, as an SVG string, from the KiCad symbol text the catalog
 * holds (a `.kicad_sym` library file, or the bare `(symbol ...)` a board's schematic caches). It is the schematic editor's own drawing code
 * (`ai/vision/schematicSvg.ts`, the one the AI's pictures use) run on one symbol on its own paper: every shape, pin, pin name and pin
 * number as KiCad drew them. Pure: no DOM, so a server renders it. A symbol this cannot read gives null and the page falls back to a plain
 * box drawn from the pin list.
 */

export interface PartSymbolPicture {
  svg: string
  /** Pins in the unit drawn. */
  pins: number
  /** Only the top of a symbol with a great many pins is drawn (the page says to see the pinout). */
  cropped: boolean
}

/** More pins than this in the unit and only the top of the symbol is drawn, large enough to read. */
export const CROP_ABOVE_PINS = 100


/** The symbol the page is about: the one named (the part after the library's `Lib:`), else the one that draws something. */
function pick(all: Map<string, LibSymbol>, name: string | undefined): LibSymbol | undefined {
  const bare = (name ?? "").split(":").filter(Boolean).pop()
  if (bare) for (const [key, s] of all) if (key === bare || key.endsWith(`:${bare}`)) return s
  const list = [...all.values()]
  // The one nothing else extends is the part; a base only lends its drawing.
  const bases = new Set(list.map((s) => s.extendsName).filter(Boolean))
  return list.filter((s) => !bases.has(s.name)).pop() ?? list.pop()
}

export function partSymbolSvg(text: string | string[], { name, title }: { name?: string; title: string }): PartSymbolPicture | null {
  try {
    // A symbol that extends another comes with the file of the one it extends: both are read, and the symbol that nothing extends is drawn.
    const all = new Map<string, LibSymbol>()
    for (const t of Array.isArray(text) ? text : [text]) for (const [k, v] of symbolsInText(t)) all.set(k, v)
    const wanted = pick(all, name)
    if (!wanted) return null
    const resolved = resolveLibSymbol(wanted, (key) => all.get(key))
    const { drawing } = drawingFromLib(resolved)
    if (!drawing.pins.length) return null
    const drawn = drawnPart(drawing)
    const part: PartDef = {
      id: "catalog-symbol",
      name: wanted.name,
      category: "ICs",
      description: "",
      refPrefix: "U",
      pins: drawn.pins,
      symbol: drawn.symbol,
      footprints: [],
      defaultProps: {},
      units: drawn.units,
      jumpers: drawn.jumpers,
      // No reference or value text: the page's own heading says what it is, and fields would only widen the picture.
      fieldPlaces: {},
    }
    const c: ComponentInstance = {
      id: "c",
      partId: part.id,
      ref: "U",
      props: {},
      footprint: "",
      sch: { x: 0, y: 0, rot: 0 },
      pcb: { x: 0, y: 0, rot: 0, side: "top", placed: false },
    } as ComponentInstance
    const sym = symbolOf(part, c)
    const body = symbol(c, part)
    const pins = drawingPinsOf(drawing, 1, 1).length
    const b = sym.bounds
    const m = 0.14
    const cropped = pins > CROP_ABOVE_PINS
    const fullH = b.maxY - b.minY
    // A big chip: the top part, a window as tall as 60 pins of its sides would be.
    const h = cropped ? Math.max(fullH * Math.min(1, 60 / (pins / 2)), 2) : fullH
    const x = b.minX - m
    // The world is y up and the viewBox y down (as `svgDocument` has it): the window starts at the symbol's top and the content is flipped back.
    const y = -b.maxY - m
    const w = b.maxX - b.minX + 2 * m
    const hh = h + 2 * m
    const id = `ps${Math.abs(hashOf(title + name))}`
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${n(x)} ${n(y)} ${n(w)} ${n(hh)}" role="img" aria-label="${esc(title)}" preserveAspectRatio="xMidYMid meet" class="h-full w-full" style="max-height:${Math.round(hh * 120)}px">` +
      `<title>${esc(title)}</title>` +
      (cropped ? `<clipPath id="${id}"><rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(hh)}"/></clipPath>` : "") +
      `<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(hh)}" rx="0.05" fill="${SCH_LIGHT.paper}"/>` +
      `<g${cropped ? ` clip-path="url(#${id})"` : ""}><g transform="scale(1,-1)">${body}</g></g></svg>`
    return { svg, pins, cropped }
  } catch {
    return null
  }
}

function hashOf(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return h
}
