import { sheetPinGeometry } from "../../model/labelShapes"
import { SHEET_CAPTION_SIZE as CAPTION_SIZE, SHEET_NAME_SIZE, SHEET_TEXT_GAP as GAP } from "../../model/sheetSymbolShape"
import type { SheetSymbol } from "../../model/types"
import type { SchPalette } from "../theme"
import type { PaintNode } from "./drawingPaint"

// A sheet symbol as Altium draws one: a solid rectangle (the pale body of a part, with its dark border) that never reads as a
// block's thin frame, its name in bold above it, and a line under it saying which page the sheet is and what is on it. Each entry
// is a small arrow against the inside of the edge with its name beyond it, as both Altium and KiCad draw them (`sheetPinGeometry`).
// The schematic editor renders this list as React elements and Sakura's pictures as SVG text, so what she sees is what is drawn.
// Where the name and caption go is the model's (`model/sheetSymbolShape.ts`), which Tidy keeps clear of.

const BORDER = 0.022
const LINE = 0.012

export interface SheetSymbolState {
  selected?: boolean
  hovered?: boolean
  /** Whether a double-click opens the sheet, which the hovered symbol says. */
  openable?: boolean
  /** The ids of its entries that are selected, and the one under the pointer. */
  selectedPins?: ReadonlySet<string>
  hoveredPin?: string | null
}

const dashOf = (dash: NonNullable<SheetSymbol["stroke"]>["dash"], w: number) => (dash === "dash" ? `${w * 6} ${w * 3}` : dash === "dot" ? `${w} ${w * 3}` : undefined)

/** A sheet symbol with its name, its caption and its entries, in world space (y up). `px` is a screen pixel in sheet units. */
export function paintSheetSymbol(sym: SheetSymbol, caption: string | null, sch: SchPalette, px: number, state: SheetSymbolState = {}): PaintNode[] {
  const { selected = false, hovered = false } = state
  const top = sym.y + sym.h
  // A KiCad sheet keeps the border and fill its file gave it; anything else is drawn as a part's body is.
  const border = selected ? sch.select : (sym.stroke?.color ?? sch.outline)
  const width = Math.max(sym.stroke?.width || BORDER, (selected || hovered ? 1.8 : 1.2) * px)
  const fill = sym.fill?.kind === "color" && sym.fill.color ? sym.fill.color : sch.body
  const nodes: PaintNode[] = [
    { tag: "rect", attrs: { x: sym.x, y: sym.y, width: sym.w, height: sym.h, fill, stroke: border, strokeWidth: width, strokeDasharray: dashOf(sym.stroke?.dash, width), strokeLinejoin: "miter" } },
  ]
  if (selected) nodes.push({ tag: "rect", attrs: { x: sym.x, y: sym.y, width: sym.w, height: sym.h, fill: sch.selectSoft, stroke: "none" } })
  const ktext = (x: number, y: number, text: string, k: Omit<NonNullable<PaintNode["kicad"]>, "x" | "y">): PaintNode => ({ tag: "ktext", attrs: {}, text, kicad: { x, y, ...k } })
  nodes.push(ktext(sym.x, top + GAP, sym.name, { size: SHEET_NAME_SIZE, extent: { x: 1, y: 1 }, vertical: false, fill: selected ? sch.select : sch.ink, weight: 700 }))
  if (caption) nodes.push(ktext(sym.x, sym.y - GAP, caption, { size: CAPTION_SIZE, extent: { x: 1, y: -1 }, vertical: false, fill: sch.ink3, weight: 500 }))
  if (state.openable && hovered) nodes.push(ktext(sym.x + sym.w / 2, sym.y + sym.h / 2, "Double-click to open", { size: CAPTION_SIZE, extent: { x: 0, y: 0 }, vertical: false, fill: sch.ink3, weight: 500 }))
  if (sym.flags?.dnp) {
    const cross = { stroke: sch.danger, strokeWidth: 0.036, opacity: 0.85 }
    nodes.push({ tag: "line", attrs: { x1: sym.x, y1: sym.y, x2: sym.x + sym.w, y2: top, ...cross } }, { tag: "line", attrs: { x1: sym.x, y1: top, x2: sym.x + sym.w, y2: sym.y, ...cross } })
  }
  for (const p of sym.pins) {
    const g = sheetPinGeometry(p)
    const picked = !!state.selectedPins?.has(p.id)
    const lifted = !picked && state.hoveredPin === p.id
    nodes.push({
      tag: "polygon",
      attrs: {
        points: g.outline.map((q) => `${q.x},${q.y}`).join(" "),
        fill: picked ? sch.selectSoft : sch.label,
        stroke: picked || selected || lifted ? sch.select : sch.wire,
        strokeOpacity: lifted ? 0.6 : 1,
        strokeWidth: Math.max(LINE, (picked ? 1.8 : lifted ? 1.6 : 1) * px),
        strokeLinejoin: "round",
      },
    })
    nodes.push(ktext(g.text.x, g.text.y, p.name, { size: g.text.size, extent: g.text.extent, vertical: g.text.vertical, fill: picked ? sch.select : (p.look?.color ?? sch.labelInk), weight: p.look?.bold || picked ? 700 : 500, italic: p.look?.italic, markup: true }))
  }
  return nodes
}
