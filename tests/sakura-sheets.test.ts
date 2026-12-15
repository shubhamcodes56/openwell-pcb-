import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { MeResponse } from "@cherryblossom/api-contract"
import { runCopilot } from "../src/ai/copilot"
import { connectManagedAi } from "../src/ai/managedAi"
import { runTool } from "../src/ai/tools"
import type { ToolContext } from "../src/ai/toolKit"
import { getConnectivity } from "../src/store/analysis"
import { createProject } from "../src/model/ops"
import { isHierarchical, mergeSheetView, sheetUses, sheetView, syncCopies } from "../src/model/sheets"
import { addDrawings } from "../src/model/drawings"
import { kicadFiles } from "../src/export/kicad"
import { DEFAULT_PAPER, drawingOnPage, holds, paperOf, sheetDrawingBox } from "../src/model/paper"
import { blockFrames } from "../src/model/blocks"
import type { DrawingText, Project } from "../src/model/types"
import { useAccount } from "../src/store/accountStore"
import { connectProjectStorage, useProjectStore } from "../src/store/projectStore"

// Sakura builds sheets: add_sheet (new, or another use), edit_sheet, add_hier_label, wire_sheet_pin and show_sheet, one undo step each (a tool call
// returns a whole new project, which the copilot commits once), with a clear refusal for what can't be done.

const run = (p: Project, name: string, input: Record<string, unknown>, ctx?: ToolContext) => {
  const out = runTool(p, name, input, ctx)
  return out
}
const good = (p: Project, name: string, input: Record<string, unknown>, ctx?: ToolContext) => {
  const out = run(p, name, input, ctx)
  expect(out.isError, out.result).toBe(false)
  return out.project
}
const refused = (p: Project, name: string, input: Record<string, unknown>, ctx?: ToolContext) => {
  const out = run(p, name, input, ctx)
  expect(out.isError, out.result).toBe(true)
  expect(out.project).toBe(p)
  return out.result
}

/** A root with a part, and a sheet POWER holding a resistor and a capacitor. */
function withPower() {
  let p = createProject("t")
  p = good(p, "add_component", { part_id: "resistor", x: 0, y: 0 })
  p = good(p, "add_sheet", { name: "POWER" })
  p = good(p, "add_component", { part_id: "resistor", sheet: "POWER", x: 0, y: 0 })
  p = good(p, "add_component", { part_id: "capacitor", sheet: "POWER", x: 5, y: 0 })
  return p
}

describe("add_sheet", () => {
  it("makes a sheet symbol on the root and the empty sheet it stands for, with a name", () => {
    const p = good(createProject("t"), "add_sheet", { name: "POWER" })
    expect(isHierarchical(p)).toBe(true)
    const uses = sheetUses(p)
    expect(uses.map((u) => u.human)).toEqual(["/", "/POWER/"])
    expect(p.sheetSymbols![0]).toMatchObject({ name: "POWER", sheet: "root" })
  })

  it("puts the next sheet in free space beside the first, and names a default sheet", () => {
    let p = good(createProject("t"), "add_sheet", { name: "A" })
    p = good(p, "add_sheet", {})
    const [a, b] = p.sheetSymbols!
    expect(b.x).toBeGreaterThan(a.x + a.w)
    expect(b.name).toBe("Sheet")
  })

  it("refuses a duplicate name on the same sheet and too small a box", () => {
    const p = good(createProject("t"), "add_sheet", { name: "POWER" })
    expect(refused(p, "add_sheet", { name: "power" })).toMatch(/already has a sheet called power/)
    expect(refused(p, "add_sheet", { name: "IO", w: 0.1 })).toMatch(/too small/)
    expect(refused(p, "add_sheet", { name: "IO", parent: "Nowhere" })).toMatch(/No sheet Nowhere/)
  })

  it("puts another use of a sheet, with its own references, and refuses one that would hold itself", () => {
    let p = withPower()
    p = good(p, "add_sheet", { reuse: "POWER", name: "POWER2" })
    expect(sheetUses(p).map((u) => u.human)).toEqual(["/", "/POWER/", "/POWER2/"])
    const refs = p.components.filter((c) => c.inst).map((c) => c.ref)
    expect(new Set(refs).size).toBe(refs.length)
    expect(p.components.filter((c) => c.inst === `/${p.sheetSymbols![1].id}`)).toHaveLength(2)
    // POWER on POWER, directly and through the sheet inside it
    expect(refused(p, "add_sheet", { reuse: "POWER", parent: "POWER", name: "SELF" })).toMatch(/can't hold itself/)
    const q = good(p, "add_sheet", { name: "INNER", parent: "POWER" })
    expect(refused(q, "add_sheet", { reuse: "POWER", parent: "/POWER/INNER/", name: "LOOP" })).toMatch(/can't hold itself/)
  })

  it("refuses to use the root again or an unknown sheet", () => {
    const p = withPower()
    expect(refused(p, "add_sheet", { reuse: "root" })).toMatch(/root sheet can't be used again/)
    expect(refused(p, "add_sheet", { reuse: "Nope" })).toMatch(/No sheet Nope/)
  })
})

describe("building on a sheet", () => {
  it("add_component and group_parts take sheet, and the shown sheet is the default", () => {
    let p = withPower()
    const power = sheetUses(p)[1]
    expect(p.components.filter((c) => c.inst === power.path)).toHaveLength(2)
    expect(p.components.filter((c) => !c.inst)).toHaveLength(1)
    const ctx: ToolContext = { sheet: { shown: () => power.path, show: () => {} } }
    p = good(p, "add_component", { part_id: "led", x: 10, y: 0 }, ctx)
    expect(p.components.find((c) => c.partId === "led")!.inst).toBe(power.path)
    p = good(p, "group_parts", { block: "REG", refs: [p.components.find((c) => c.partId === "led")!.ref], sheet: "POWER" })
    expect(p.blocks![0].inst).toBe(power.path)
  })

  it("a project with sheets and no shown sheet adds to the root", () => {
    const p = good(withPower(), "add_component", { part_id: "led", x: 20, y: 0 })
    expect(p.components.find((c) => c.partId === "led")!.inst).toBeUndefined()
  })
})

describe("tidy_schematic on a sheet below the root", () => {
  it("tidies it, its wires and power ports on that sheet, and changes no connection", () => {
    // Every whole-sheet or block tidy of a sub-sheet was refused ("Tidy would have changed a connection"): in the sheet's view, the wires
    // and ports it had just drawn were not yet tagged with the sheet, and read as the root's (17 of 19 calls over MCP, November 2026).
    let p = withPower()
    p = good(p, "add_component", { part_id: "resistor", sheet: "POWER", x: 10, y: 0 })
    const [r1, c1, r2] = p.components.filter((c) => c.inst).map((c) => c.ref)
    p = good(p, "connect", { pins: [`${r1}.2`, `${r2}.1`] })
    p = good(p, "connect", { pins: [`${r2}.2`, `${c1}.1`], net_name: "TS_BIAS" })
    p = good(p, "connect", { pins: [`${c1}.2`], net_name: "GND" })
    p = good(p, "connect", { pins: [`${r1}.1`], net_name: "VIN" })
    p = good(p, "group_parts", { block: "BIAS", refs: [r1, r2, c1], sheet: "POWER" })
    // The parts' pins, each on the net it was on (Tidy draws the power ports anew, with ids of their own).
    const parts = new Set(p.components.filter((c) => [r1, r2, c1].includes(c.ref)).map((c) => c.id))
    const nets = (q: Project) => {
      const conn = getConnectivity(q)
      const name = new Map(conn.nets.map((n) => [n.id, n.name]))
      return Object.fromEntries([...conn.pinNet].filter(([k]) => parts.has(k.split(":")[0])).map(([k, id]) => [k, name.get(id)]).sort())
    }
    const standalone: ToolContext = { standalone: true }
    const whole = good(p, "tidy_schematic", { sheet: "POWER", whole_sheet: true }, standalone)
    expect(nets(whole)).toEqual(nets(p))
    const power = sheetUses(whole)[1]
    const added = whole.components.filter((c) => !p.components.some((o) => o.id === c.id))
    expect(added.length).toBeGreaterThan(0)
    expect(added.every((c) => c.inst === power.path)).toBe(true)
    expect(whole.wires.filter((w) => !p.wires.some((o) => o.id === w.id)).every((w) => w.sheet === power.sheet)).toBe(true)
    expect(nets(good(p, "tidy_schematic", { sheet: "POWER", blocks: ["BIAS"] }, standalone))).toEqual(nets(p))
  })
})

describe("add_hier_label and wire_sheet_pin", () => {
  it("takes a net out of a sheet and wires the pin on the parent, so one net crosses", () => {
    let p = withPower()
    const power = sheetUses(p)[1]
    const inner = p.components.filter((c) => c.inst === power.path)
    const r = inner.find((c) => c.partId === "resistor")!
    p = good(p, "add_hier_label", { sheet: "POWER", name: "VOUT", pins: [`${r.ref}.2`], shape: "output" })
    const labels = p.labels.filter((l) => l.name === "VOUT")
    expect(labels.filter((l) => l.kind === "hierarchical")).toHaveLength(1)
    expect(labels[0].sheet).toBe(power.sheet)
    expect(p.sheetSymbols![0].pins).toMatchObject([{ name: "VOUT", shape: "output", rot: 0 }])
    const root = p.components.find((c) => !c.inst)!
    p = good(p, "wire_sheet_pin", { sheet: "POWER", pin: "VOUT", to: [`${root.ref}.1`] })
    const net = getConnectivity(p).nets.find((n) => n.pins.some((x) => x.componentId === root.id && x.pin === "1"))!
    expect(net.pins.some((x) => x.componentId === r.id && x.pin === "2")).toBe(true)
  })

  it("a second pin of the same name joins the first label instead of making another hierarchical one", () => {
    let p = withPower()
    const [r, c] = p.components.filter((x) => x.inst)
    p = good(p, "add_hier_label", { sheet: "POWER", name: "VOUT", pins: [`${r.ref}.2`] })
    p = good(p, "add_hier_label", { sheet: "POWER", name: "VOUT", pins: [`${c.ref}.1`] })
    expect(p.labels.filter((l) => l.name === "VOUT" && l.kind === "hierarchical")).toHaveLength(1)
    expect(p.sheetSymbols![0].pins).toHaveLength(1)
  })

  it("refuses the root, an unknown pin, a project with no sheets, and unknown sheet pins", () => {
    const p = withPower()
    expect(refused(p, "add_hier_label", { sheet: "root", name: "X", pins: ["R1.1"] })).toMatch(/root sheet has no sheet above/)
    expect(refused(createProject("t"), "add_hier_label", { sheet: "root", name: "X", pins: ["R1.1"] })).toMatch(/no sheets yet/)
    expect(refused(p, "wire_sheet_pin", { sheet: "POWER", pin: "NOPE", to: ["R1.1"] })).toMatch(/has no pin NOPE/)
    expect(refused(p, "wire_sheet_pin", { sheet: "root", pin: "NOPE", to: ["R1.1"] })).toMatch(/root sheet/)
  })
})

describe("edit_sheet", () => {
  it("renames, resizes and moves in one call, and the pins follow the move", () => {
    let p = withPower()
    const r = p.components.find((c) => c.inst)!
    p = good(p, "add_hier_label", { sheet: "POWER", name: "VOUT", pins: [`${r.ref}.2`], shape: "output" })
    const before = p.sheetSymbols![0]
    const pin = before.pins[0]
    p = good(p, "edit_sheet", { sheet: "POWER", name: "SUPPLY", w: 14, h: 10, x: before.x + 4, y: before.y + 2 })
    const sym = p.sheetSymbols![0]
    expect(sym).toMatchObject({ name: "SUPPLY", w: 14, h: 10 })
    expect(sheetUses(p)[1]).toMatchObject({ human: "/SUPPLY/" })
    expect(sym.pins[0].x).toBeCloseTo(sym.x + 14, 3)
    expect(sym.pins[0].y).toBeGreaterThan(pin.y)
  })

  it("adds and removes pins by name", () => {
    let p = withPower()
    p = good(p, "edit_sheet", { sheet: "POWER", add_pins: [{ name: "EN", shape: "input" }, { name: "PG", shape: "output" }] })
    expect(p.sheetSymbols![0].pins.map((x) => [x.name, x.rot])).toEqual([["EN", 180], ["PG", 0]])
    p = good(p, "edit_sheet", { sheet: "POWER", remove_pins: ["EN"] })
    expect(p.sheetSymbols![0].pins.map((x) => x.name)).toEqual(["PG"])
    expect(refused(p, "edit_sheet", { sheet: "POWER", add_pins: [{ name: "PG" }] })).toMatch(/already has a pin PG/)
    expect(refused(p, "edit_sheet", { sheet: "POWER", remove_pins: ["ZZ"] })).toMatch(/no pin ZZ/)
  })

  it("is all or nothing: a refused part leaves the project as it was", () => {
    let p = withPower()
    p = good(p, "add_sheet", { name: "IO" })
    expect(refused(p, "edit_sheet", { sheet: "IO", w: 20, name: "POWER" })).toMatch(/already has a sheet called POWER/)
    expect(refused(p, "edit_sheet", { sheet: "IO", w: 20, remove_pins: ["x"] })).toMatch(/no pin x/)
    expect(refused(p, "edit_sheet", { sheet: "IO" })).toMatch(/Nothing to change/)
  })

  it("refuses the root and an unknown sheet", () => {
    const p = withPower()
    expect(refused(p, "edit_sheet", { sheet: "root", name: "X" })).toMatch(/root sheet/)
    expect(refused(p, "edit_sheet", { sheet: "Nowhere", name: "X" })).toMatch(/No sheet Nowhere/)
  })

  it("deletes a sheet with what is on it, in one step, and says what went", () => {
    const p = withPower()
    const out = run(p, "edit_sheet", { sheet: "POWER", delete: true })
    expect(out.isError).toBe(false)
    expect(out.result).toMatch(/Deleted the sheet POWER with 2 parts/)
    expect(out.project.components.filter((c) => c.inst)).toHaveLength(0)
    expect(out.project.components).toHaveLength(1)
    expect(isHierarchical(out.project)).toBe(false)
    // the earlier project is untouched, which is what undo restores
    expect(p.components).toHaveLength(3)
    expect(refused(p, "edit_sheet", { sheet: "POWER", delete: true, name: "X" })).toMatch(/can't be combined/)
  })

  it("deleting one use of a sheet used twice keeps the sheet for the other", () => {
    let p = withPower()
    p = good(p, "add_sheet", { reuse: "POWER", name: "POWER2" })
    p = good(p, "edit_sheet", { sheet: "POWER2", delete: true })
    expect(sheetUses(p).map((u) => u.human)).toEqual(["/", "/POWER/"])
    expect(p.components.filter((c) => c.inst)).toHaveLength(2)
  })
})

describe("show_sheet", () => {
  it("shows a sheet and goes up, through the editor's own view, and changes no design", () => {
    let p = withPower()
    p = good(p, "add_sheet", { name: "INNER", parent: "POWER" })
    let shown = ""
    const ctx: ToolContext = { sheet: { shown: () => shown, show: (path) => (shown = path) } }
    const inner = sheetUses(p).find((u) => u.name === "INNER")!
    const out = run(p, "show_sheet", { sheet: "/POWER/INNER/" }, ctx)
    expect(out.isError).toBe(false)
    expect(out.project).toBe(p)
    expect(shown).toBe(inner.path)
    run(p, "show_sheet", { sheet: "up" }, ctx)
    expect(shown).toBe(inner.parent)
    run(p, "show_sheet", { sheet: "up" }, ctx)
    expect(shown).toBe("")
    expect(refused(p, "show_sheet", { sheet: "up" }, ctx)).toMatch(/root sheet/)
    expect(refused(p, "show_sheet", { sheet: "Nowhere" }, ctx)).toMatch(/No sheet Nowhere/)
    expect(refused(p, "show_sheet", { sheet: "POWER" })).toMatch(/No schematic is open/)
  })
})

describe("get_design lists the hierarchy", () => {
  it("gives each sheet its path, box and pins", () => {
    let p = withPower()
    p = good(p, "edit_sheet", { sheet: "POWER", add_pins: [{ name: "EN", shape: "input" }] })
    const d = JSON.parse(run(p, "get_design", {}).result)
    expect(d.sheets[0]).toEqual({ path: "/", page: A4_PAGE })
    expect(d.sheets[1]).toMatchObject({ path: "/POWER/", box: { w: 10, h: 8 }, pins: ["EN (input)"] })
  })
})

// The join with buses (S3): the draw tool has no bus shape, so the bus is drawn the way the editor's Bus tool does (the same drawings), on the sheet's own view.
describe("Sakura's sheets with a bus", () => {
  function built() {
    let p = withPower()
    p = good(p, "connect", { sheet: "POWER", net_name: "D3", pins: ["R2.1"] })
    const path = sheetUses(p)[1].path
    const view = sheetView(p, path)
    const label = view.labels.find((l) => l.name === "D3")!
    let v2 = addDrawings(view, [{ type: "bus", points: [{ x: label.x - 1.4, y: label.y + 0.2 }, { x: label.x + 0.1, y: label.y + 0.2 }] }, { type: "busentry", x: label.x, y: label.y, dx: -0.2, dy: 0.2 }]).project
    v2 = { ...v2, labels: [...v2.labels, { id: "lbus", name: "D[0..3]", x: label.x - 0.9, y: label.y + 0.2, rot: 0, sheet: label.sheet }] }
    p = syncCopies(mergeSheetView(p, view, v2), path)
    p = good(p, "add_sheet", { reuse: "POWER", name: "POWER2" })
    p = good(p, "add_hier_label", { sheet: "POWER", name: "ENA", pins: ["C1.1"] })
    p = good(p, "wire_sheet_pin", { sheet: "POWER", pin: "ENA", to: ["R1.1"] })
    return p
  }

  it("exports the bus, with the bus member as each use's own net and the hierarchical net shared", async () => {
    const p = built()
    const names = getConnectivity(p).nets.map((n) => n.name).sort()
    expect(names).toEqual(["/ENA", "/POWER/D3", "/POWER2/D3", "/POWER2/ENA"])
    const sch = Object.entries((await kicadFiles(p)).files).find(([k]) => k.startsWith("POWER") && k.endsWith(".kicad_sch"))![1] as string
    expect(sch).toMatch(/\(bus\b/)
    expect(sch).toMatch(/\(bus_entry\b/)
    expect(sch).toContain('(label "D[0..3]"')
    expect(sch).toContain('(hierarchical_label "ENA"')
  })

  it("draw on the sheet keeps the bus, and Tidy still refuses a sheet with buses", () => {
    let p = built()
    p = good(p, "draw", { sheet: "POWER", shapes: [{ type: "text", x: 0, y: 4, text: "note" }] })
    const view = sheetView(p, sheetUses(p)[1].path)
    expect(view.drawings?.some((d) => d.type === "bus")).toBe(true)
    expect(view.drawings?.some((d) => d.type === "text")).toBe(true)
    expect(refused(p, "tidy_schematic", { sheet: "POWER", whole_sheet: true })).toMatch(/sheet with buses/)
  })
})

/**
 * The default page as get_design reports it: A4 landscape (297 by 210 mm) centred on the origin, its corner on the grid at (-11.7, 8.3), the inner frame
 * 12 mm in from the edge and the 108 by 32 mm title block in its bottom-right corner, in sheet units of 12.7 mm. What a drawing stays inside is rounded
 * inwards and the title block outwards.
 */
const A4_PAGE = {
  size: "A4",
  orientation: "landscape",
  inside: { min_x: -10.75, min_y: -7.29, max_x: 10.74, max_y: 7.35 },
  title_block: { min_x: 2.23, min_y: -7.3, max_x: 10.75, max_y: -4.77 },
}

describe("Every sheet is a page", () => {
  it("get_design reports the page of a one-sheet project at the top, and of each sheet of a project with several", () => {
    expect(JSON.parse(run(createProject("t"), "get_design", {}).result).page).toEqual(A4_PAGE)
    let p = withPower()
    p = good(p, "edit_sheet", { sheet: "POWER", page_size: "custom", page_width_mm: 500, page_height_mm: 300 })
    const d = JSON.parse(run(p, "get_design", {}).result)
    expect(d.page).toBeUndefined()
    expect(d.sheets.map((s: { page: { size: string } }) => s.page.size)).toEqual(["A4", "custom"])
    expect(d.sheets[1].page).toMatchObject({ width_mm: 500, height_mm: 300, orientation: "landscape" })
  })

  it("edit_sheet sets the size and orientation of the root of a one-sheet project, its corner staying put, by name or as the sheet shown", () => {
    const p = createProject("t")
    const out = run(p, "edit_sheet", { sheet: "Main", page_size: "A3", orientation: "portrait" })
    expect(out.isError, out.result).toBe(false)
    expect(paperOf(out.project)).toEqual({ size: "A3", portrait: true, x: DEFAULT_PAPER.x, y: DEFAULT_PAPER.y })
    expect(out.result).toMatch(/page A3 portrait/)
    expect(out.result).toContain('"size":"A3","orientation":"portrait"')
    expect(paperOf(good(p, "edit_sheet", { page_size: "USLetter" }))).toMatchObject({ size: "USLetter" })
  })

  it("edit_sheet sets a custom size, turned to the orientation asked", () => {
    const p = good(createProject("t"), "edit_sheet", { page_size: "custom", page_width_mm: 500, page_height_mm: 300 })
    expect(paperOf(p)).toMatchObject({ size: "User", width: 500, height: 300 })
    expect(paperOf(good(p, "edit_sheet", { page_size: "custom", page_width_mm: 500, page_height_mm: 300, orientation: "portrait" }))).toMatchObject({ width: 300, height: 500 })
    // a page already custom takes one side alone
    expect(paperOf(good(p, "edit_sheet", { page_width_mm: 600 }))).toMatchObject({ size: "User", width: 600, height: 300 })
  })

  it("edit_sheet fit_page makes the page the smallest of its family that holds the drawing", () => {
    let p = createProject("t")
    p = good(p, "add_component", { part_id: "resistor", x: 100, y: 100 })
    p = good(p, "add_component", { part_id: "resistor", x: 130, y: 100 })
    expect(holds(paperOf(p), sheetDrawingBox(p)!)).toBe(false)
    const fitted = good(p, "edit_sheet", { fit_page: true })
    expect(holds(paperOf(fitted), sheetDrawingBox(fitted)!)).toBe(true)
    expect(paperOf(fitted).size).toBe("A3")
    expect(run(createProject("t"), "edit_sheet", { fit_page: true }).result).toMatch(/sheet is empty/)
  })

  it("edit_sheet refuses an unknown size, a custom page without both sides, a side out of range, and the symbol's arguments on the root", () => {
    const p = createProject("t")
    expect(refused(p, "edit_sheet", { page_size: "B5" })).toMatch(/page_size must be one of A5, A4, .*custom/)
    expect(refused(p, "edit_sheet", { page_size: "User" })).toMatch(/page_size must be one of/)
    expect(refused(p, "edit_sheet", { page_size: "custom", page_width_mm: 500 })).toMatch(/needs both page_width_mm and page_height_mm/)
    expect(refused(p, "edit_sheet", { page_width_mm: 500, page_height_mm: 300 })).toMatch(/for a custom page/)
    expect(refused(p, "edit_sheet", { page_size: "custom", page_width_mm: 50, page_height_mm: 300 })).toMatch(/between 100 and 3048 mm/)
    expect(refused(p, "edit_sheet", { sheet: "Main", page_size: "A3", name: "X" })).toMatch(/Main is the root sheet/)
  })
})

// An assistant shrank a page and then grouped the whole sheet into a block, moved it with edit_block and ungrouped it, to centre it.
describe("edit_sheet move_all", () => {
  /** Each net by its pins, and its name where something names it: what no move of everything may change. */
  const netlist = (p: Project) =>
    getConnectivity(p)
      .nets.map((n) => `${n.named ? n.name : ""}:${n.pins.map((x) => `${x.componentId}.${x.pin}`).sort().join(",")}`)
      .sort()
  const shifted = (a: { x: number; y: number }, b: { x: number; y: number }, by: { x: number; y: number }) => {
    expect(b.x).toBeCloseTo(a.x + by.x, 6)
    expect(b.y).toBeCloseTo(a.y + by.y, 6)
  }

  it("moves every part, port, wire, label, drawing and block frame together, keeps every connection, and says the drawing is on the page", () => {
    let p = createProject("t")
    p = good(p, "add_component", { part_id: "resistor", x: 100, y: 100 })
    p = good(p, "add_component", { part_id: "capacitor", x: 103, y: 100 })
    p = good(p, "add_component", { part_id: "led", x: 106, y: 100 })
    p = good(p, "connect", { pins: ["R1.2", "C1.1"] })
    p = good(p, "connect", { pins: ["C1.2", "D1.2"], net_name: "GND" })
    p = good(p, "connect", { pins: ["R1.1"], net_name: "VIN" })
    p = good(p, "group_parts", { block: "INPUT", refs: ["R1", "C1", "D1"] })
    p = good(p, "draw", { shapes: [{ type: "text", x: 103, y: 97, text: "note" }] })
    expect(drawingOnPage(p)).toBe(false)
    const box = sheetDrawingBox(p)!
    const by = { x: Math.round(-(box.minX + box.maxX) / 2 * 10) / 10, y: Math.round(-(box.minY + box.maxY) / 2 * 10) / 10 }

    const out = run(p, "edit_sheet", { move_all: { x: by.x + 0.04, y: by.y - 0.03 } })
    expect(out.isError, out.result).toBe(false)
    const q = out.project
    expect(out.result).toContain(`moved everything drawn on it by (${by.x}, ${by.y})`)
    expect(out.result).toContain("The drawing is inside the page border and clear of the title block.")
    expect(out.result).toContain('Page: {"size":"A4"')
    expect(drawingOnPage(q)).toBe(true)
    expect(q.components.length).toBe(p.components.length)
    p.components.forEach((c, i) => shifted(c.sch, q.components[i].sch, by))
    p.wires.forEach((w, i) => w.points.forEach((pt, j) => shifted(pt, q.wires[i].points[j], by)))
    p.labels.forEach((l, i) => shifted(l, q.labels[i], by))
    shifted(p.drawings![0] as DrawingText, q.drawings![0] as DrawingText, by)
    const [before] = blockFrames(p)
    const [after] = blockFrames(q)
    shifted({ x: before.box.minX, y: before.box.minY }, { x: after.box.minX, y: after.box.minY }, by)
    shifted({ x: before.box.maxX, y: before.box.maxY }, { x: after.box.maxX, y: after.box.maxY }, by)
    expect(netlist(q)).toEqual(netlist(p))
  })

  it("says when the drawing is still off the page, and moves nothing for an empty sheet or a move under half a grid step", () => {
    let p = createProject("t")
    p = good(p, "add_component", { part_id: "resistor", x: 0, y: 0 })
    const off = run(p, "edit_sheet", { move_all: { x: 200, y: 0 } })
    expect(off.isError, off.result).toBe(false)
    expect(off.result).toMatch(/The drawing \(x 199\.\d+ to 200\.\d+, y -?\d.* is not all inside the page border/)
    expect(off.project.components[0].sch.x).toBe(200)
    const none = run(p, "edit_sheet", { move_all: { x: 0.04, y: 0 } })
    expect(none.result).toContain("not moved")
    expect(none.project.components[0].sch.x).toBe(0)
    expect(run(createProject("t"), "edit_sheet", { move_all: { x: 1, y: 1 } }).result).toContain("the sheet is empty")
    expect(refused(p, "edit_sheet", { move_all: { x: 1 } })).toMatch(/move_all.y is required/)
  })

  it("moves one sheet's drawing alone, with the sheets drawn on it and the wire at a sheet pin, and fits the page after the move", () => {
    let p = withPower()
    const power = sheetUses(p)[1]
    const inner = p.components.filter((c) => c.inst === power.path)
    p = good(p, "add_hier_label", { sheet: "POWER", name: "VOUT", pins: [`${inner[0].ref}.2`], shape: "output" })
    const root = p.components.find((c) => !c.inst)!
    p = good(p, "wire_sheet_pin", { sheet: "POWER", pin: "VOUT", to: [`${root.ref}.1`] })
    const by = { x: 2, y: -1 }
    const q = good(p, "edit_sheet", { sheet: "root", move_all: by })
    shifted(root.sch, q.components.find((c) => c.id === root.id)!.sch, by)
    shifted(p.sheetSymbols![0], q.sheetSymbols![0], by)
    shifted(p.sheetSymbols![0].pins[0], q.sheetSymbols![0].pins[0], by)
    // POWER's own drawing stays where it is.
    for (const c of inner) expect(q.components.find((x) => x.id === c.id)!.sch).toEqual(c.sch)
    expect(q.labels.filter((l) => l.sheet === power.sheet)).toEqual(p.labels.filter((l) => l.sheet === power.sheet))
    expect(netlist(q)).toEqual(netlist(p))

    const fitted = good(p, "edit_sheet", { sheet: "POWER", move_all: { x: 300, y: 0 }, fit_page: true })
    expect(fitted.components.find((c) => c.id === inner[0].id)!.sch.x).toBe(inner[0].sch.x + 300)
    expect(drawingOnPage(sheetView(fitted, power.path))).toBe(true)
  })
})

describe("A page edit with a rename", () => {
  const account: MeResponse = {
    user: { id: "user_1", email: "a@b.c", name: "A" },
    plan: { tier: "pro", name: "Pro", managedAi: true, allowedModels: ["vendor/large"] },
    limits: { maxTokensPerRequest: 64000, monthlyTokens: 4_000_000 },
    usage: { monthlyTokens: 0, monthResetsAt: null },
    credits: { available: true, balance: 0, balanceCents: 0, autoRefill: false, refilling: false },
  }
  const sse = (...chunks: object[]) =>
    new Response([...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`), "data: [DONE]\n\n"].join(""), { status: 200, headers: { "content-type": "text/event-stream" } })
  let replies: (() => Response)[] = []

  beforeEach(() => {
    connectManagedAi({ getAccessToken: async () => "token-1", getDistinctId: () => "distinct-1" })
    useAccount.setState({ status: "idle", account: null, error: null })
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).endsWith("/api/v1/me")) return Response.json(account)
      return replies.shift()!()
    })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    connectManagedAi(null)
    useProjectStore.getState().close()
    connectProjectStorage(null)
  })

  it("is one undo step", async () => {
    connectProjectStorage(null)
    const api = () => useProjectStore.getState()
    api().open(withPower())
    const args = { sheet: "POWER", name: "SUPPLY", page_size: "A3", orientation: "portrait" }
    replies = [
      () => sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "edit_sheet", arguments: JSON.stringify(args) } }] } }] }, { choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      () => sse({ choices: [{ delta: { content: "Done." } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }),
    ]
    await runCopilot("rename the power sheet and make it A3 portrait", { onEvent: () => {} })
    const sheetOf = () => api().project!.sheetSymbols![0]
    expect(sheetOf().name).toBe("SUPPLY")
    expect(paperOf(api().project!, sheetOf().child)).toMatchObject({ size: "A3", portrait: true })
    expect(api().past.map((s) => s.label)).toEqual(["Changed sheet POWER"])
    api().undo()
    expect(sheetOf().name).toBe("POWER")
    expect(paperOf(api().project!, sheetOf().child)).toEqual(DEFAULT_PAPER)
  })
})
