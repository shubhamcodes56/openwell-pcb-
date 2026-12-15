import type { Box } from "../../lib/geometry"
import { sheetSymbolReach } from "../sheetSymbolShape"
import { symbolsOnSheet, useAt } from "../sheets"
import type { Project, SheetPin, SheetSymbol } from "../types"
import type { Anchor } from "./cut"
import type { Dir } from "./shapes"

// The sheet symbols on the sheet Tidy arranges: Tidy never moves them, nor redraws what is drawn on their entries alone. They stay where
// they are and what it lays out keeps clear of them, as of a block it keeps as drawn; an entry is a pin no tidy moves (`Anchor`).

/** The sheet symbols drawn on the sheet a project shows (a view of one use, or the root of a project of one sheet). */
export function symbolsHere(project: Project): SheetSymbol[] {
  if (!project.sheetSymbols?.length) return []
  return symbolsOnSheet(project, useAt(project, project.scope ?? "").sheet)
}

/** The way out of its symbol an entry points, by the edge it is on. */
const OUT: Record<SheetPin["rot"], Dir> = { 0: "right", 90: "up", 180: "left", 270: "down" }

export interface Entry extends Anchor {
  symbol: SheetSymbol
  pin: SheetPin
}

/** The entries of the sheet symbols on the sheet a project shows, in the order the symbols and their pins are listed. */
export function entriesHere(project: Project): Entry[] {
  return symbolsHere(project).flatMap((symbol) => symbol.pins.map((pin) => ({ symbol, pin, at: { x: pin.x, y: pin.y }, dir: OUT[pin.rot] ?? "right" })))
}

/** What the sheet symbols on the sheet a project shows draw, as boxes: each one's rectangle, name and caption. */
export const symbolBoxesHere = (project: Project): Box[] => symbolsHere(project).flatMap(sheetSymbolReach)
