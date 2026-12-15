import { describe, expect, it } from "vitest"
import { schematicContent } from "../src/ai/vision/framing"
import { sheetSymbolCaption, sheetSymbolInfo } from "../src/editor/schematic/sheetSymbolInfo"
import { paintSheetSymbol } from "../src/editor/schematic/sheetSymbolPaint"
import { sheetNameBox, sheetSymbolBox, SHEET_NAME_SIZE } from "../src/model/sheetSymbolShape"
import { SCH_LIGHT } from "../src/editor/theme"
import { sheetPinGeometry } from "../src/model/labelShapes"
import { findPart, registerPart, unregisterPart } from "../src/model/library"
import { addComponent, createProject } from "../src/model/ops"
import { addSheet, addSheetPin, addSheetUse } from "../src/model/sheetOps"
import { sheetView } from "../src/model/sheets"
import type { LabelShape, Project, SheetPin } from "../src/model/types"

// How a sheet symbol is drawn: Altium's solid rectangle with its name above and a caption under it, and entries drawn as KiCad and Altium
// draw them, a small arrow against the inside of the edge with the name beyond it.

/** Main with a sheet Power on it, a symbol at (0, 0) two wide and 1.2 high. */
function withSheet(): { project: Project; symbol: string; child: string } {
  const made = addSheet(createProject("t"), "", { minX: 0, minY: 0, maxX: 2, maxY: 1.2 }, "Power")
  return { project: made.project, symbol: made.symbol.id, child: made.symbol.child }
}

const pin = (shape: LabelShape, rot: SheetPin["rot"], x = 0, y = 0.6): SheetPin => ({ id: "p1", name: "VIN", shape, x, y, rot })

describe("a sheet entry's shape", () => {
  // On the left edge (rot 180) the inside of the sheet is +x.
  const xs = (p: SheetPin) => sheetPinGeometry(p).outline.map((q) => q.x)

  it("is a small arrow inside the edge, as high as the text, with the name beyond it", () => {
    const g = sheetPinGeometry(pin("passive", 180))
    expect(Math.min(...xs(pin("passive", 180)))).toBeCloseTo(0)
    expect(Math.max(...g.outline.map((q) => q.y)) - Math.min(...g.outline.map((q) => q.y))).toBeCloseTo(g.text.size)
    expect(g.text.x).toBeGreaterThan(Math.max(...xs(pin("passive", 180))))
    expect(g.text.extent).toEqual({ x: 1, y: 0 })
    expect(g.text.vertical).toBe(false)
  })

  it("points into the sheet for an input, out of it for an output, both ways for a bidirectional entry", () => {
    // The tip is the one point on the arrow's axis (y = 0.6) away from the edge or at it.
    const tips = (shape: LabelShape) => sheetPinGeometry(pin(shape, 180)).outline.filter((q) => Math.abs(q.y - 0.6) < 1e-9).map((q) => Math.round(q.x * 1e6) / 1e6)
    expect(tips("input")).toEqual([0.15])
    expect(tips("output")).toEqual([0])
    expect(tips("bidirectional").sort()).toEqual([0, 0.15])
    expect(tips("passive")).toEqual([])
  })

  it("reads towards the middle from every edge", () => {
    expect(sheetPinGeometry(pin("input", 0, 2)).text).toMatchObject({ extent: { x: -1, y: 0 }, vertical: false })
    expect(sheetPinGeometry(pin("input", 0, 2)).text.x).toBeLessThan(2)
    expect(sheetPinGeometry(pin("input", 90, 1, 1.2)).text).toMatchObject({ extent: { x: 0, y: -1 }, vertical: true })
    expect(sheetPinGeometry(pin("input", 270, 1, 0)).text).toMatchObject({ extent: { x: 0, y: 1 }, vertical: true })
  })

  it("is picked by the arrow and the name together", () => {
    const g = sheetPinGeometry(pin("input", 180))
    expect(g.box.minX).toBeCloseTo(0)
    expect(g.box.maxX).toBeGreaterThan(g.text.x + 0.1)
  })
})

describe("a sheet symbol's caption", () => {
  it("says the sheet's page and how many parts are on it, power symbols left out", () => {
    let { project, symbol } = withSheet()
    const use = `/${symbol}`
    for (const id of ["resistor", "capacitor", "ground"]) {
      const made = addComponent(project, id, { sch: { x: 0, y: 0, rot: 0 } })
      project = { ...made.project, components: made.project.components.map((c) => (c.id === made.component.id ? { ...c, inst: use } : c)) }
    }
    const info = sheetSymbolInfo(project, use)!
    expect(info).toEqual({ page: "2", parts: 2, uses: 1 })
    expect(sheetSymbolCaption(info)).toBe("Sheet 2 · 2 parts")
    expect(sheetSymbolCaption({ page: "3", parts: 1, uses: 1 })).toBe("Sheet 3 · 1 part")
    expect(sheetSymbolCaption({ page: "3", parts: 0, uses: 1 })).toBe("Sheet 3")
  })

  it("counts a part of several units once, and a virtual symbol not at all, as the BOM does", () => {
    const resistor = findPart("resistor")!
    registerPart({ ...resistor, id: "t_dual", units: { count: 2, bodyStyles: 1, symbols: {} } })
    registerPart({ ...resistor, id: "t_flag", category: "Symbols", footprints: [] })
    try {
      let { project, symbol } = withSheet()
      const use = `/${symbol}`
      for (const [id, ref] of [["t_dual", "U1"], ["t_dual", "U1"], ["t_flag", "#FLG01"], ["resistor", "R1"]]) {
        const made = addComponent(project, id, { sch: { x: 0, y: 0, rot: 0 } })
        project = { ...made.project, components: made.project.components.map((c) => (c.id === made.component.id ? { ...c, ref, inst: use } : c)) }
      }
      expect(sheetSymbolInfo(project, use)!.parts).toBe(2)
    } finally {
      unregisterPart("t_dual")
      unregisterPart("t_flag")
    }
  })

  it("says how many uses a sheet used again has", () => {
    const { project, child } = withSheet()
    const again = addSheetUse(project, "", child, { minX: 4, minY: 0, maxX: 6, maxY: 1.2 })!
    const info = sheetSymbolInfo(again.project, `/${again.symbol.id}`)!
    expect(info.uses).toBe(2)
    expect(sheetSymbolCaption(info)).toBe(`Sheet ${info.page} · used ×2`)
  })

  it("is null for a path that is no use", () => {
    expect(sheetSymbolInfo(withSheet().project, "/nope")).toBeNull()
  })
})

describe("painting a sheet symbol", () => {
  const { project, symbol } = withSheet()
  const sym = addSheetPin(project, symbol, "VIN", "input", "left").sheetSymbols![0]

  it("is a solid rectangle in a part's colours, its name in bold above it and the caption under it", () => {
    const nodes = paintSheetSymbol(sym, "Sheet 2 · 3 parts", SCH_LIGHT, 0.001)
    expect(nodes[0]).toMatchObject({ tag: "rect", attrs: { x: 0, y: 0, width: 2, height: 1.2, fill: SCH_LIGHT.body, stroke: SCH_LIGHT.outline } })
    const name = nodes.find((n) => n.tag === "ktext" && n.text === "Power")!
    expect(name.kicad).toMatchObject({ x: 0, extent: { x: 1, y: 1 }, weight: 700, size: SHEET_NAME_SIZE })
    expect(name.kicad!.y).toBeGreaterThan(1.2)
    const caption = nodes.find((n) => n.tag === "ktext" && n.text === "Sheet 2 · 3 parts")!
    expect(caption.kicad).toMatchObject({ extent: { x: 1, y: -1 } })
    expect(caption.kicad!.y).toBeLessThan(0)
    expect(nodes.filter((n) => n.tag === "polygon")).toHaveLength(1)
  })

  it("keeps the colours a KiCad sheet's file gave it", () => {
    const own = { ...sym, stroke: { color: "#123456", width: 0.03 }, fill: { kind: "color" as const, color: "#abcdef" } }
    expect(paintSheetSymbol(own, null, SCH_LIGHT, 0.001)[0].attrs).toMatchObject({ fill: "#abcdef", stroke: "#123456", strokeWidth: 0.03 })
  })

  it("is selected in the select colour and says it opens when hovered", () => {
    const nodes = paintSheetSymbol(sym, null, SCH_LIGHT, 0.001, { selected: true, hovered: true, openable: true })
    expect(nodes[0].attrs.stroke).toBe(SCH_LIGHT.select)
    expect(nodes.some((n) => n.text === "Double-click to open")).toBe(true)
  })

  it("is picked by its name above it, and framed with it", () => {
    const name = sheetNameBox(sym)
    expect(name.minY).toBeGreaterThan(sym.y + sym.h)
    expect(sheetSymbolBox(sym).maxY).toBe(name.maxY)
  })
})

describe("Sakura's picture of a sheet with sheet symbols", () => {
  it("frames the sheet symbols: a sheet of them alone is not empty", () => {
    const { project } = withSheet()
    const box = schematicContent(sheetView(project, ""))
    expect(box).not.toBeNull()
    expect(box!.maxX).toBeGreaterThanOrEqual(2)
    expect(box!.maxY).toBeGreaterThan(1.2)
  })
})
