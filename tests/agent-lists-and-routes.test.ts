import type { SupplierPart } from "@cherryblossom/api-contract"
import { describe, expect, it, vi } from "vitest"
import type { SupplierPartsSource } from "../src/ai/supplierParts"
import type { ToolContext } from "../src/ai/toolKit"
import { executeTool, normalizeInput, TOOL_SPECS } from "../src/ai/tools"
import { createProject } from "../src/model/ops"
import type { Project } from "../src/model/types"
import { getConnectivity, getPcbAnalysis } from "../src/store/analysis"
import { built } from "./built"

/**
 * What an agent benchmark (November 2026: Sonnet and Haiku through the MCP server, against production's MCP analytics) asked of the tools:
 * many edits in one call, a blocked trace routed round instead of refused, and the inputs agents give taken as they mean them.
 */

const run = (project: Project, name: string, input: unknown, ctx: ToolContext = {}) => executeTool(project, () => project, name, input, ctx)

const pinNet = (p: Project, ref: string, pin: string) => {
  const c = p.components.find((x) => x.ref === ref)!
  return getConnectivity(p).pinNet.get(`${c.id}:${pin}`)
}

describe("lists of calls", () => {
  it("are listed beside each tool's own fields, which are then not required", () => {
    const connect = TOOL_SPECS.find((t) => t.name === "connect")!
    expect(connect.input_schema.properties!.connections.type).toBe("array")
    expect(connect.input_schema.required).toBeUndefined()
    expect(connect.description).toMatch(/pass connections/)
    expect(TOOL_SPECS.find((t) => t.name === "remove_component")!.input_schema.properties!.refs.items).toEqual({ type: "string" })
  })

  it("add parts and wire them in two calls, as many single calls would", async () => {
    const start = createProject("p", "")
    const added = await run(start, "add_component", {
      parts: [
        { part_id: "led", ref: "D1" },
        { part_id: "resistor", ref: "R1", props: { resistance: "1k" } },
        { part_id: "header_1x2", ref: "J1" },
      ],
    })
    expect(added.isError, added.result).toBe(false)
    expect(added.result).toMatch(/^All 3 done\./)
    expect(added.project.components.map((c) => c.ref)).toEqual(["D1", "R1", "J1"])
    expect(added.project.components[1].props.resistance).toBe("1k")
    // The transcript's line and the undo step's label say what was done, as a single call's would.
    expect(added.summary).toMatch(/D1.*R1.*J1/)
    const wired = await run(added.project, "connect", {
      connections: [{ pins: ["J1.1", "D1.A"], net_name: "VIN" }, { pins: ["D1.K", "R1.1"] }, { pins: ["R1.2", "J1.2"], net_name: "GND" }],
    })
    expect(wired.isError, wired.result).toBe(false)
    const p = wired.project
    expect(pinNet(p, "J1", "1")).toBe(pinNet(p, "D1", "1"))
    expect(pinNet(p, "D1", "2")).toBe(pinNet(p, "R1", "1"))
    expect(pinNet(p, "R1", "2")).toBe(pinNet(p, "J1", "2"))
    expect(pinNet(p, "J1", "1")).not.toBe(pinNet(p, "J1", "2"))
  })

  it("make the calls that work and name the ones that don't, an error only when none did", async () => {
    const start = (await run(createProject("p", ""), "add_component", { parts: [{ part_id: "resistor", ref: "R1" }, { part_id: "resistor", ref: "R2" }] })).project
    const some = await run(start, "connect", { connections: [{ pins: ["R1.2", "R2.1"] }, { pins: ["Q9.G", "R1.1"] }] })
    expect(some.isError).toBe(false)
    expect(some.result).toMatch(/^1 of 2 done/)
    expect(some.result).toMatch(/2\. Not done \(Q9\.G, R1\.1\): Unknown pin "Q9\.G"/)
    expect(some.summary).toMatch(/\(1 of 2 not done\)$/)
    expect(pinNet(some.project, "R1", "2")).toBe(pinNet(some.project, "R2", "1"))
    const none = await run(start, "connect", { connections: [{ pins: ["Q9.G", "R1.1"] }, { net_name: "GND" }] })
    expect(none.isError).toBe(true)
    expect(none.result).toMatch(/None of the 2 was done/)
    expect(none.result).toMatch(/connections\[\]\.pins is required/)
    expect(none.project).toBe(start)
  })

  it("delete and change several parts at once", async () => {
    const start = (await run(createProject("p", ""), "add_component", { parts: ["R1", "R2", "R3"].map((ref) => ({ part_id: "resistor", ref })) })).project
    const changed = await run(start, "update_component", { parts: [{ ref: "R1", props: { resistance: "10k" } }, { ref: "R2", new_ref: "R7" }] })
    expect(changed.isError, changed.result).toBe(false)
    expect(changed.project.components.map((c) => c.ref)).toEqual(["R1", "R7", "R3"])
    const removed = await run(changed.project, "remove_component", { refs: ["R1", "R3"] })
    expect(removed.isError, removed.result).toBe(false)
    expect(removed.project.components.map((c) => c.ref)).toEqual(["R7"])
  })

  it("say a lookup that broke on the way as itself, not as a bug the same call meets again, and keep it to report", async () => {
    // Node's fetch throws a TypeError when the network drops: trying again is what gets past it.
    const dropped = new TypeError("fetch failed")
    const versions = { name: () => Promise.reject(dropped), list: () => Promise.reject(dropped), open: () => Promise.reject(dropped), keep: () => Promise.reject(dropped) }
    const out = await run(createProject("p", ""), "save_version", { name: "before" }, { versions })
    expect(out.isError).toBe(true)
    expect(out.result).toMatch(/fetch failed/)
    expect(out.result).not.toMatch(/broke inside Cherry Blossom/)
    expect(out.thrown).toBe(dropped)
  })

  it("still check one call's own fields, and say the list is the other way", async () => {
    const out = await run(createProject("p", ""), "connect", { from_pin: "R1.1", to_pin: "R2.1" })
    expect(out.isError).toBe(true)
    expect(out.result).toMatch(/input\.pins is required .*Or pass connections, a list of calls/)
  })
})

describe("draw_trace round what is in the way", () => {
  // The sensor node as it ships, routed, with its 5V copper taken up: what an agent finds when asked to draw the supply by hand.
  function no5v(): Project {
    const p = built("node")
    const net = getConnectivity(p).nets.find((n) => n.name === "5V")!.id
    const a = getPcbAnalysis(p)
    return { ...p, traces: p.traces.filter((t) => a.traceNet.get(t.id) !== net), vias: p.vias.filter((v) => a.viaNet.get(v.id) !== net) }
  }

  it("routes a pin-to-pin trace whose straight way is blocked, rather than refusing it", async () => {
    const p = no5v()
    // U1.5 (GND) sits between the two VCC pins: the straight trace would short it, which is how Haiku's first draw failed.
    const out = await run(p, "draw_trace", { from: "U1.4", to: "U1.6", width: 0.8 })
    expect(out.isError, out.result).toBe(false)
    expect(out.result).toMatch(/straight way was blocked \(it would short 5V to another net\), so it goes round it\. Drew 5V from U1\.4 to U1\.6 at 0\.8 mm/)
    const net = getConnectivity(out.project).nets.find((n) => n.name === "5V")!.id
    const a = getPcbAnalysis(out.project)
    expect(a.violations.filter((v) => v.severity === "error" && v.kind !== "unrouted")).toEqual([])
    expect(pinNet(out.project, "U1", "4")).toBe(net)
    expect(a.ratsnest.filter((r) => r.netId === net).length).toBeLessThan(getPcbAnalysis(p).ratsnest.filter((r) => r.netId === net).length)
  })

  it("refuses a trace whose points are blocked, says a clear way exists, and draws it with route true", async () => {
    const p = no5v()
    const refused = await run(p, "draw_trace", { from: "U1.4", to: "C6.1", width: 0.8, points: [-2.6, 1.4, -3.5, 4] })
    expect(refused.isError).toBe(true)
    expect(refused.result).toMatch(/A clear way between U1\.4 and C6\.1 at 0\.8 mm exists .*route true/)
    const routed = await run(p, "draw_trace", { from: "U1.4", to: "C6.1", width: 0.8, route: true })
    expect(routed.isError, routed.result).toBe(false)
    expect(routed.result).toMatch(/^Drew 5V from U1\.4 to C6\.1 at 0\.8 mm, the way the router found/)
    expect(routed.project.traces.slice(p.traces.length).every((t) => t.width === 0.8 || t.width < 0.8)).toBe(true)
  })

  it("leaves a fine-pitch pin by a neck and keeps the width after it, as a designer does by hand", async () => {
    const out = await run(no5v(), "draw_trace", { from: "C6.1", to: "U1.4", width: 0.8 })
    expect(out.isError, out.result).toBe(false)
    // The router alone took it out of the QFP's 0.55 mm pad at 0.25 mm for 1.8 mm; the neck is the pad's width, and the rest is 0.8 mm.
    expect(out.result).not.toMatch(/It is 0\.\d+ mm for/)
    expect(Math.min(...out.project.traces.slice(no5v().traces.length).map((t) => t.width))).toBe(0.55)
  })

  it("says the other nets a routed trace cuts off, and how to join them again", async () => {
    const cuts = /It cuts (\S+) off where it was joined \(a pad off its pour\): route_pcb nets \["\1"\] joins it again/
    const out = await run(no5v(), "draw_trace", { from: "C7.1", to: "J2.3", width: 0.8 })
    expect(out.isError, out.result).toBe(false)
    if (getPcbAnalysis(out.project).ratsnest.some((r) => getConnectivity(out.project).nets.find((n) => n.id === r.netId)?.name === "GND")) expect(out.result).toMatch(cuts)
    else expect(out.result).not.toMatch(/It cuts/)
  })

  it("says when the two ends are joined already", async () => {
    const p = built("node")
    const out = await run(p, "draw_trace", { from: "U1.4", to: "U1.6", route: true })
    expect(out.isError).toBe(true)
    expect(out.result).toMatch(/already joined by copper of 5V/)
  })
})

describe("inputs given as agents give them", () => {
  it("takes a field under the name agents reach for, in the shape the field takes", () => {
    const p = createProject("p", "")
    expect(normalizeInput(p, "set_no_connect", { pin: "U1.3" })).toEqual({ pins: ["U1.3"] })
    expect(normalizeInput(p, "edit_net", { name: "VIN", rename_to: "VBUS" })).toEqual({ net: "VIN", rename_to: "VBUS" })
    expect(normalizeInput(p, "set_pour", { net: "GND", layers: ["bottom"] })).toEqual({ net: "GND", layer: "bottom" })
    expect(normalizeInput(p, "place_parts", { parts: [{ ref: "R1", x: 1, y: 2 }] })).toEqual({ placements: [{ ref: "R1", x: 1, y: 2 }] })
    expect(normalizeInput(p, "save_version", { label: "before" })).toEqual({ name: "before" })
  })

  it("takes a land's pads with their size as width and height, and their number as a name", () => {
    const out = normalizeInput(createProject("p", ""), "create_part", { name: "X", land: { pads: [{ name: "1", x: 0, y: 0, width: 1, height: 2 }, { number: "2", x: 2, y: 0, size: [1, 2] }] } }) as {
      land: { pads: Record<string, unknown>[] }
    }
    expect(out.land.pads).toEqual([
      { number: "1", x: 0, y: 0, w: 1, h: 2 },
      { number: "2", x: 2, y: 0, w: 1, h: 2 },
    ])
  })

  it("puts board text on the layer \"top\" means", async () => {
    const out = await run(built("blinker"), "pcb_text", { text: "v1", x: 0, y: 0, layer: "top" })
    expect(out.isError, out.result).toBe(false)
    expect(out.project.texts!.at(-1)!.layer).toBe("F.SilkS")
  })

  it("reads an empty list of cutouts to remove as none, on a board with no outline of its own", async () => {
    const out = await run(createProject("p", ""), "set_board", { width_mm: 60, height_mm: 40, remove_cutouts: [] })
    expect(out.result).not.toMatch(/Cannot read properties/)
  })
})

describe("create_part from a supplier record that numbers its pins", () => {
  const record = (over: Partial<SupplierPart>): SupplierPart => ({
    lcsc: "C3205340",
    mpn: "3588TR",
    manufacturer: "Keystone",
    package: "FUSE-SMD_4P-L16.0-W6.7-P9.0",
    description: "Blade Clip 1 SMD-4P,16x6.7mm Fuseholders RoHS",
    datasheet: null,
    stock: 0,
    pins: null,
    land: {
      from: "C3205340",
      silk: [],
      pads: ["1", "2", "3", "4"].map((n, i) => ({ number: n, shape: "rect" as const, x: (i % 2) * 8 - 4, y: i < 2 ? -5 : 5, width: 3, height: 3, layer: "top" as const })),
    },
    provenance: { source: "easyeda", fetchedAt: "x", confidence: "single_source", vendors: 1, references: ["C3205340"], disputes: [], attribution: "JLCEDA/EasyEDA Official Library" },
    ...over,
  })
  const from = (r: SupplierPart) => ({ parts: { search: vi.fn(), part: vi.fn(async () => r) } as unknown as SupplierPartsSource })

  it("builds a fuse holder and a SATA connector by their numbers, as the supplier writes their categories (plural)", async () => {
    const fuse = await run(createProject("p", ""), "create_part", { lcsc: "C3205340" }, from(record({})))
    expect(fuse.isError, fuse.result).toBe(false)
    expect(fuse.project.parts!.at(-1)!.pins.map((x) => x.number)).toEqual(["1", "2", "3", "4"])
    const sata = await run(createProject("p", ""), "create_part", { lcsc: "C55566648" }, from(record({ lcsc: "C55566648", mpn: "SATA-13G-06GF", description: "Through Hole Centronics Connectors" })))
    expect(sata.isError, sata.result).toBe(false)
    expect(sata.project.parts!.at(-1)!.category).toBe("Connectors")
  })

  it("still refuses a chip with no named pins", async () => {
    const out = await run(createProject("p", ""), "create_part", { lcsc: "C3205340" }, from(record({ description: "USB to UART bridge", mpn: "CH9102X" })))
    expect(out.isError).toBe(true)
  })
})

describe("create_part from the datasheet", () => {
  it("describes a part given no description by its name", async () => {
    const out = await run(createProject("p", ""), "create_part", {
      name: "TPS7A02",
      category: "Power",
      footprint: "sot23_5",
      pins: [
        { number: "1", name: "IN" },
        { number: "2", name: "GND" },
        { number: "3", name: "EN" },
        { number: "4", name: "NC" },
        { number: "5", name: "OUT" },
      ],
    })
    expect(out.isError, out.result).toBe(false)
    expect(out.project.parts!.at(-1)!.description).toBe("TPS7A02")
  })
})
