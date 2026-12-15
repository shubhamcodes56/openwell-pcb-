import { describe, expect, it } from "vitest"
import { runTool } from "../src/ai/tools"
import { blockFrames } from "../src/model/blocks"
import { computeConnectivity } from "../src/model/connectivity"
import { schematicPins } from "../src/model/instances"
import { createProject } from "../src/model/ops"
import { holds, innerBox, paperOf } from "../src/model/paper"
import { sheetSymbolReach } from "../src/model/sheetSymbolShape"
import { sheetView } from "../src/model/sheets"
import { netlistChanges, tidySchematic } from "../src/model/tidy"
import type { Box } from "../src/lib/geometry"
import type { Project, SheetSymbol, Vec2 } from "../src/model/types"

// Tidy on a top sheet: its sheet symbols stay where they are, with what is drawn on their entries, and the blocks go clear of them. It used
// to read the symbols as nothing: the labels on their entries reached "no part" and were stowed in rows below the drawing (which cut the
// sheet below off its parent, with nothing in the netlist check to notice), and a block could be laid out on top of a symbol.

const good = (p: Project, name: string, input: Record<string, unknown>) => {
  const out = runTool(p, name, input, { standalone: true })
  expect(out.isError, out.result).toBe(false)
  return out.project
}

const refsOn = (p: Project, inst: string | undefined) => p.components.filter((c) => c.inst === inst && !c.ref.startsWith("#")).map((c) => c.ref)

/** A sheet below the top one, holding two resistors whose first pins leave it through entries named `names`. */
function addSensorSheet(p: Project, name: string, at: Vec2, names: [string, string]): Project {
  p = good(p, "add_sheet", { name, x: at.x, y: at.y, w: 2, h: 1.2 })
  const inst = `/${p.sheetSymbols!.at(-1)!.id}`
  p = good(p, "add_component", { part_id: "resistor", sheet: name, x: 0, y: 0 })
  p = good(p, "add_component", { part_id: "resistor", sheet: name, x: 3, y: 0 })
  const [a, b] = refsOn(p, inst)
  p = good(p, "add_hier_label", { sheet: name, name: names[0], pins: [`${a}.1`] })
  return good(p, "add_hier_label", { sheet: name, name: names[1], pins: [`${b}.1`] })
}

/** A top sheet with SENSOR at `at`, its entries wired to a block of two pull-ups as wire_sheet_pin wires them: a label on each entry. */
function topSheet(at: Vec2): Project {
  let p = addSensorSheet(createProject("t"), "SENSOR", at, ["SDA", "SCL"])
  p = good(p, "add_component", { part_id: "resistor", x: 2, y: -3 })
  p = good(p, "add_component", { part_id: "resistor", x: 4, y: -3 })
  const [r1, r2] = refsOn(p, undefined)
  p = good(p, "wire_sheet_pin", { sheet: "SENSOR", pin: "SDA", to: [`${r1}.1`] })
  p = good(p, "wire_sheet_pin", { sheet: "SENSOR", pin: "SCL", to: [`${r2}.1`] })
  p = good(p, "connect", { pins: [`${r1}.2`, `${r2}.2`], net_name: "3V3" })
  return good(p, "group_parts", { block: "PULLUPS", refs: [r1, r2] })
}

/** The whole project's nets as the pins on each, by reference, with their names unless `pinsOnly`: what no tidy may change, across sheets. */
function nets(p: Project, pinsOnly = false): string[] {
  const conn = computeConnectivity(p)
  const refOf = new Map(p.components.map((c) => [c.id, c.ref]))
  const by = new Map<string, Set<string>>()
  for (const [k, id] of conn.pinNet) {
    const ref = refOf.get(k.slice(0, k.lastIndexOf(":")))!
    if (ref.startsWith("#")) continue
    ;(by.get(id) ?? by.set(id, new Set()).get(id)!).add(`${ref}.${k.slice(k.lastIndexOf(":") + 1)}`)
  }
  const name = new Map(conn.nets.map((n) => [n.id, n.name]))
  return [...by]
    .filter(([, pins]) => pins.size > 1)
    .map(([id, pins]) => `${pinsOnly ? "" : `${name.get(id)}: `}${[...pins].sort().join(" ")}`)
    .sort()
}

const overlap = (a: Box, b: Box) => a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY
const top = (p: Project) => sheetView(p, "")
const labelsAt = (p: Project, at: Vec2) => top(p).labels.filter((l) => Math.abs(l.x - at.x) < 1e-6 && Math.abs(l.y - at.y) < 1e-6)
const tidyTop = (p: Project) => good(p, "tidy_schematic", { sheet: "/", whole_sheet: true })

function expectClearOfSymbols(p: Project) {
  const symbols = top(p).sheetSymbols!.filter((s) => s.sheet === "root")
  const frames = blockFrames(top(p))
  expect(frames.length).toBeGreaterThan(0)
  for (const f of frames) for (const s of symbols) for (const b of sheetSymbolReach(s)) expect(overlap(f.box, b), `${f.name} on ${s.name}`).toBe(false)
}

describe("Tidy on a sheet with sheet symbols", () => {
  it("leaves the symbols and the labels on their entries where they are, and keeps every sheet joined to its parent", () => {
    const p = topSheet({ x: 3, y: 2 })
    const before = top(p)
    const out = runTool(p, "tidy_schematic", { sheet: "/", whole_sheet: true }, { standalone: true })
    expect(out.isError, out.result).toBe(false)
    expect(out.result).not.toMatch(/reach no part/)
    const after = top(out.project)
    expect(after.sheetSymbols).toEqual(before.sheetSymbols)
    for (const pin of p.sheetSymbols![0].pins) {
      const was = labelsAt(p, pin)
      expect(was).toHaveLength(1)
      expect(labelsAt(out.project, pin)).toEqual(was)
    }
    expect(nets(out.project)).toEqual(nets(p))
    expectClearOfSymbols(out.project)
    // Tidying again changes nothing.
    const again = tidySchematic(after)
    expect(again.ok).toBe(true)
    expect(again.changed, again.message).toBe(false)
  })

  it("lays the blocks out beside a symbol that stands where they would go, on the page", () => {
    const inner = innerBox(paperOf(createProject("t")))
    // Against the page's top-left corner, where a whole-sheet tidy starts laying out blocks.
    const p = topSheet({ x: Math.ceil((inner.minX + 0.6) * 10) / 10, y: Math.floor((inner.maxY - 2) * 10) / 10 })
    const q = tidyTop(p)
    expectClearOfSymbols(q)
    const paper = paperOf(q)
    for (const f of blockFrames(top(q))) expect(holds(paper, f.box), f.name).toBe(true)
    expect(nets(q)).toEqual(nets(p))
    expect(tidySchematic(top(q)).changed).toBe(false)
  })

  it("keeps blocks off every symbol of a top sheet of several", () => {
    let p = topSheet({ x: -8, y: 3 })
    p = addSensorSheet(p, "IMU", { x: -4, y: 3 }, ["INT", "CS"])
    p = good(p, "add_component", { part_id: "led", x: 6, y: -3 })
    const led = refsOn(p, undefined).find((r) => r.startsWith("D"))!
    p = good(p, "wire_sheet_pin", { sheet: "IMU", pin: "INT", to: [`${led}.1`] })
    const q = tidyTop(p)
    expectClearOfSymbols(q)
    expect(nets(q)).toEqual(nets(p))
    expect(top(q).sheetSymbols).toEqual(top(p).sheetSymbols)
  })

  /** SENSOR with a resistor on the top sheet wired straight to its SDA entry by a wire drawn by hand, and nothing named on the top sheet. */
  function wiredByHand(): { p: Project; sym: SheetSymbol } {
    let p = addSensorSheet(createProject("t"), "SENSOR", { x: 0, y: 0 }, ["SDA", "SCL"])
    const sym = p.sheetSymbols![0]
    const entry = sym.pins.find((q) => q.name === "SDA")!
    expect(entry.rot).toBe(180)
    p = good(p, "add_component", { part_id: "resistor", x: entry.x - 2, y: entry.y })
    const r = p.components.find((c) => !c.inst)!
    const pin = schematicPins(r).find((q) => q.pin === "2")!
    expect(pin.pos.y).toBeCloseTo(entry.y)
    p = { ...p, wires: [...p.wires, { id: "w_hand", points: [pin.pos, { x: entry.x, y: entry.y }] }] }
    return { p: good(p, "group_parts", { block: "BIAS", refs: [r.ref] }), sym }
  }

  it("cuts a wire from a part to an entry where it leaves the part, and labels the entry by its own name", () => {
    const { p, sym } = wiredByHand()
    const entry = sym.pins.find((q) => q.name === "SDA")!
    // The net goes by the name the port inside gives it, and the board has a width for it by that name.
    expect(nets(p)).toEqual(["/SENSOR/SDA: R1.1 R3.2"])
    const wide = { ...p, rules: { ...p.rules, netWidths: { "/SENSOR/SDA": 0.5 } } }
    const q = tidyTop(wide)
    expect(q.wires.some((w) => w.id === "w_hand")).toBe(false)
    expect(labelsAt(q, entry).map((l) => [l.name, l.rot])).toEqual([["SDA", 180]])
    // The same pins, under the name the labels on the top sheet give it now, and the width follows it there.
    expect(nets(q, true)).toEqual(nets(p, true))
    expect(nets(q)).toEqual(["/SDA: R1.1 R3.2"])
    expect(q.rules.netWidths).toEqual({ "/SDA": 0.5 })
    expectClearOfSymbols(q)
    expect(tidySchematic(top(q)).changed).toBe(false)
  })

  it("does the same for one block tidied on its own", () => {
    const { p, sym } = wiredByHand()
    const entry = sym.pins.find((q) => q.name === "SDA")!
    const out = runTool(p, "tidy_schematic", { sheet: "/", blocks: ["BIAS"] }, { standalone: true })
    expect(out.isError, out.result).toBe(false)
    // The label it gives the entry reaches the sheet below: not drawing that reaches no part, for remove_wiring loose to delete.
    expect(out.result).not.toMatch(/reach(es)? no part/)
    const q = out.project
    expect(labelsAt(q, entry).map((l) => l.name)).toEqual(["SDA"])
    expect(nets(q, true)).toEqual(nets(p, true))
    expectClearOfSymbols(q)
  })

  it("holds every entry to its net in the netlist check", () => {
    const p = top(topSheet({ x: 3, y: 2 }))
    const sda = p.sheetSymbols![0].pins.find((q) => q.name === "SDA")!
    const cut = { ...p, labels: p.labels.filter((l) => !(l.x === sda.x && l.y === sda.y)) }
    expect(netlistChanges(p, p)).toEqual([])
    expect(netlistChanges(p, cut).join(" ")).toMatch(/the entry SDA of SENSOR was on \S+ and is unconnected/)
  })
})
