import type { Box } from "../lib/geometry"
import { textBox, textWidth } from "./labelShapes"
import type { SheetSymbol } from "./types"

// Where a sheet symbol's text goes about its rectangle, as `editor/schematic/sheetSymbolPaint.ts` draws it: its name in bold above,
// and a caption under it saying which page the sheet is and what is on it. The model reads it too: Tidy keeps clear of all of it.

/** The name's size above the symbol: a step up from a label's, as a heading. */
export const SHEET_NAME_SIZE = 0.12
/** The caption's size under the symbol. */
export const SHEET_CAPTION_SIZE = 0.08
/** The gap between the rectangle and the name above it, or the caption under it. */
export const SHEET_TEXT_GAP = 0.04
/** The longest caption a symbol is given room for when its own isn't known: two-digit pages, three-digit part counts, single-digit uses. */
const LONGEST_CAPTION = "Sheet 99 · 999 parts · used ×9"

/** Where the name sits above the symbol, and the box it covers: picked as the symbol is, as a block is by its title. */
export function sheetNameBox(sym: SheetSymbol): Box {
  return textBox({ x: sym.x, y: sym.y + sym.h + SHEET_TEXT_GAP }, { x: 1, y: 1 }, false, textWidth(sym.name, SHEET_NAME_SIZE) * 1.05, SHEET_NAME_SIZE)
}

/** All a sheet symbol covers: its rectangle and the name above it (its entries are inside the rectangle). */
export function sheetSymbolBox(sym: SheetSymbol): Box {
  const name = sheetNameBox(sym)
  return { minX: Math.min(sym.x, name.minX), minY: sym.y, maxX: Math.max(sym.x + sym.w, name.maxX), maxY: Math.max(sym.y + sym.h, name.maxY) }
}

/** The room the caption under the symbol may take: the longest caption it is given room for, or the symbol's width when that is wider. */
export function sheetCaptionBox(sym: SheetSymbol): Box {
  return textBox({ x: sym.x, y: sym.y - SHEET_TEXT_GAP }, { x: 1, y: -1 }, false, Math.max(sym.w, textWidth(LONGEST_CAPTION, SHEET_CAPTION_SIZE)), SHEET_CAPTION_SIZE)
}

/** Everything a sheet symbol draws on its sheet, as boxes: its rectangle with its name, and the room for its caption. */
export const sheetSymbolReach = (sym: SheetSymbol): Box[] => [sheetSymbolBox(sym), sheetCaptionBox(sym)]
