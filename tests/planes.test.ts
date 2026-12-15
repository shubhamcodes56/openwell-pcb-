import { describe, expect, it } from "vitest"
import { runTool } from "../src/ai/tools"
import { toSpecctra } from "../src/export/specctra"
import { autoroute } from "../src/model/autoroute"
import { createProject } from "../src/model/ops"
import { planeLayers } from "../src/model/planes"
import { polygonPath } from "../src/model/zones"
import type { CopperLayer, Project, Trace } from "../src/model/types"

// The inner layers that are planes (a ground or supply pour over the board, or a layer the stack calls power) get no track from the
// autorouter: it used to route along every layer, across the planes designers keep whole (Lowe's ground layer, empty in its design, got
// 38 tracks). A through via still goes through them, and the Freerouting export says they are planes, which Freerouting keeps clear.

/** U1 and U2 joined by A (a signal) and GND, far apart on a four-layer board, U2 walled in on the outer layers: A can only get to it inside. */
function board(pours: CopperLayer[]): Project {
  const made = runTool(createProject("planes"), "create_part", {
    name: "SMD2",
    description: "2-pad SMD",
    category: "Passives",
    pins: [
      { number: "1", name: "1", kind: "passive" },
      { number: "2", name: "2", kind: "passive" },
    ],
    land: {
      pads: [
        { number: "1", x: -1, y: 0, shape: "rect", w: 1, h: 1.2 },
        { number: "2", x: 1, y: 0, shape: "rect", w: 1, h: 1.2 },
      ],
    },
  })
  const id = /part_id "([^"]+)"/.exec(made.result)![1]
  let p = made.project
  p = runTool(p, "add_component", { part_id: id, ref: "U1", x: 0, y: 0 }).project
  p = runTool(p, "add_component", { part_id: id, ref: "U2", x: 5, y: 0 }).project
  p = runTool(p, "connect", { pins: ["U1.1", "U2.1"], net_name: "A" }).project
  p = runTool(p, "connect", { pins: ["U1.2", "U2.2"], net_name: "GND" }).project
  p = runTool(p, "set_board", { width: 120, height: 80, copper_layers: 4 }).project
  for (const layer of pours) p = runTool(p, "set_pour", { net: "GND", layer }).project
  p = { ...p, components: p.components.map((c) => ({ ...c, pcb: { ...c.pcb, x: c.ref === "U1" ? -50 : 30, y: 0, placed: true } })) }
  const ring = [
    { x: 22, y: -8 },
    { x: 22, y: 8 },
    { x: 38, y: 8 },
    { x: 38, y: -8 },
    { x: 22, y: -8 },
  ]
  const wall = (layer: "top" | "bottom"): Trace => ({ id: `w${layer}`, layer, width: 1, points: ring, locked: true })
  return { ...p, traces: [wall("top"), wall("bottom")] }
}

const tracksOn = (p: Project, layer: CopperLayer) => p.traces.filter((t) => !t.locked && t.layer === layer).length

describe("which layers are planes", () => {
  it("is an inner layer poured over the board, or one the stack calls power, and never an outer one", () => {
    expect([...planeLayers(board(["in1"]))]).toEqual(["in1"])
    expect(planeLayers(board([]))).toEqual(new Set())
    // A two-layer board's ground pour is routed through, as it always was.
    const two = runTool(runTool(createProject("two"), "set_board", { copper_layers: 2 }).project, "set_pour", { net: "GND", layer: "bottom" }).project
    expect(planeLayers(two)).toEqual(new Set())
    // KiCad's layer type: power is a plane, poured or not; mixed is routed on, poured or not.
    const typed = (p: Project, types: string[]): Project => ({ ...p, board: { ...p.board, stack: { ...p.board.stack!, copper: p.board.stack!.copper.map((c, i) => ({ ...c, type: types[i] as never })) } } })
    const stacked = board(["in1"])
    expect(stacked.board.stack?.copper).toHaveLength(4)
    expect([...planeLayers(typed(stacked, ["signal", "mixed", "power", "signal"]))]).toEqual(["in2"])
  })

  it("is not a layer with only a small pour on it", () => {
    const p = board([])
    const small: Project = { ...p, zones: [...p.zones, { id: "z1", net: "GND", layer: "in1", outline: [polygonPath([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }])] } as never] }
    expect(planeLayers(small)).toEqual(new Set())
  })
})

describe("the autorouter and the planes", () => {
  it("lays no track along a plane, and takes the inner layer that isn't one", () => {
    const res = autoroute(board(["in1"]), { timeLimitMs: 20_000 })
    expect(res.open.filter((o) => o.net === "A")).toEqual([])
    expect(tracksOn(res.project, "in1")).toBe(0)
    expect(tracksOn(res.project, "in2")).toBeGreaterThan(0)
  })

  it("leaves a connection open rather than run it along a plane, unless told to", () => {
    const res = autoroute(board(["in1", "in2"]), { timeLimitMs: 20_000 })
    expect(res.open.map((o) => o.net)).toContain("A")
    expect(tracksOn(res.project, "in1") + tracksOn(res.project, "in2")).toBe(0)
    const through = autoroute(board(["in1", "in2"]), { timeLimitMs: 20_000, throughPlanes: true })
    expect(through.open.filter((o) => o.net === "A")).toEqual([])
  })

  it("tells Freerouting which layers are planes, with a plane on each, which it keeps clear", () => {
    const { dsn } = toSpecctra(board(["in1"]))
    expect(dsn).toContain("(layer In1.Cu (type power)")
    expect(dsn).toContain("(layer In2.Cu (type signal)")
    expect(dsn).toMatch(/\(plane "PLANE_In1\.Cu" \(polygon In1\.Cu 0 /)
    expect(toSpecctra(board(["in1"]), { throughPlanes: true }).dsn).not.toContain("(plane ")
  })
})
