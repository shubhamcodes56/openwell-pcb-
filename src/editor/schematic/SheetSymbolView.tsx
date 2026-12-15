import { createElement } from "react"
import type { SheetSymbol } from "../../model/types"
import { useSch } from "../theme"
import { WorldText } from "../viewport"
import { paintSheetSymbol, type SheetSymbolState } from "./sheetSymbolPaint"

// S1 on the canvas: a sheet symbol, its name and caption, and its entries (`sheetSymbolPaint.ts`). An entry is selected and dragged
// on its own (`e:<symbol id>:<pin id>`): drawn in the select colour, and lifted a little under the pointer. Never a pointer target;
// the editor hit-tests sheet symbols itself.

/** A sheet symbol with its name, its caption and its entries. */
export function SheetSymbolView({ sym, caption, px, ...state }: { sym: SheetSymbol; caption: string | null; px: number } & SheetSymbolState) {
  const sch = useSch()
  return (
    <g style={{ pointerEvents: "none" }}>
      {paintSheetSymbol(sym, caption, sch, px, state).map((node, i) =>
        node.tag === "ktext" && node.kicad ? (
          <WorldText key={i} x={node.kicad.x} y={node.kicad.y} text={node.text ?? ""} size={node.kicad.size} extent={node.kicad.extent as { x: -1 | 0 | 1; y: -1 | 0 | 1 }} vertical={node.kicad.vertical} fill={node.kicad.fill} weight={node.kicad.weight} italic={node.kicad.italic} markup={node.kicad.markup} />
        ) : (
          createElement(node.tag, { key: i, ...node.attrs })
        ),
      )}
    </g>
  )
}
