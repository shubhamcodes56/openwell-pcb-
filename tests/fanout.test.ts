import { describe, expect, it } from "vitest"
import { runTool } from "../src/ai/tools"
import { computeConnectivity } from "../src/model/connectivity"
import { bgaFanout, pruneFanout } from "../src/model/fanout"
import { createProject } from "../src/model/ops"
import { analyzePcb, edgeDistance } from "../src/model/pcb"
import type { Project } from "../src/model/types"

// BGA fan-out (`model/fanout.ts`): each inner ball gets a short diagonal trace to a via between the balls, legal against the board's
// rules, before the router runs; `pruneFanout` takes back the ones routing left unused.

const N = 6
const PITCH = 0.8

/** A 6 x 6 ball grid at 0.8 mm on a 30 mm board, with a BGA board's rules, its balls joined in pairs (1 with 36, 2 with 35...) so every ball has somewhere to go. */
function board(at = { x: 0, y: 0 }): Project {
  const pads = Array.from({ length: N * N }, (_, k) => ({ number: String(k + 1), x: (k % N) * PITCH, y: -Math.floor(k / N) * PITCH, shape: "circle", d: 0.4 }))
  const made = runTool(createProject("BGA"), "create_part", {
    name: "BGA36",
    description: "36-ball BGA, 0.8 mm pitch",
    category: "ICs",
    pins: pads.map((p) => ({ number: p.number, name: `B${p.number}`, kind: "passive" })),
    land: { pads },
  })
  const id = /part_id "([^"]+)"/.exec(made.result)![1]
  let p = runTool(made.project, "add_component", { part_id: id, ref: "U1", x: 0, y: 0 }).project
  for (let k = 1; k <= (N * N) / 2; k++) p = runTool(p, "connect", { pins: [`U1.${k}`, `U1.${N * N + 1 - k}`], net_name: `N${k}` }).project
  return {
    ...p,
    board: { ...p.board, x: 0, y: 0, width: 30, height: 30, outline: undefined },
    // A BGA board's rules: 0.8 mm pitch leaves no room between the balls for the default 0.6 mm via at 0.2 mm.
    rules: { ...p.rules, traceWidth: 0.1, clearance: 0.1, viaDiameter: 0.45, viaDrill: 0.2, minTraceWidth: 0.1, minDrill: 0.2 },
    components: p.components.map((c) => ({ ...c, pcb: { ...c.pcb, x: at.x, y: at.y, placed: true } })),
  }
}

const errors = (p: Project, kinds: string[]) => analyzePcb(p, computeConnectivity(p)).violations.filter((v) => v.severity === "error" && kinds.includes(v.kind))

describe("BGA fan-out", () => {
  it("gives each inner ball a via between the balls, within the board's rules", () => {
    const p = board()
    const out = bgaFanout(p)
    expect(out.parts).toEqual(["U1"])
    // The outer ring escapes on its own layer: the 4 x 4 inside it is fanned out.
    expect(out.vias).toBe((N - 2) * (N - 2))
    expect(out.skipped).toBe(0)
    for (const v of out.project.vias.slice(p.vias.length)) {
      const t = out.project.traces.find((x) => x.points[1].x === v.x && x.points[1].y === v.y)!
      expect(Math.abs(Math.abs(v.x - t.points[0].x) - PITCH / 2)).toBeLessThan(1e-9)
      expect(Math.abs(Math.abs(v.y - t.points[0].y) - PITCH / 2)).toBeLessThan(1e-9)
    }
    expect(errors(out.project, ["short", "clearance", "edge-clearance"])).toEqual(errors(p, ["short", "clearance", "edge-clearance"]))
  })

  it("lays nothing past the board's edge when a placement left the array over it", () => {
    // The array's left columns on the board, the rest past its right edge (x = 15).
    const p = board({ x: 13.6, y: 2 })
    const out = bgaFanout(p)
    expect(out.vias).toBeGreaterThan(0)
    expect(out.vias).toBeLessThan((N - 2) * (N - 2))
    for (const v of out.project.vias) expect(edgeDistance(p.board, v)).toBeGreaterThanOrEqual(p.rules.edgeClearance + v.diameter / 2)
    expect(errors(out.project, ["edge-clearance"]).length).toBe(errors(p, ["edge-clearance"]).length)
  })

  it("takes back a via no routing reached, and keeps one a trace ends on", () => {
    const out = bgaFanout(board())
    const [used, unused] = out.pairs
    const via = out.project.vias.find((v) => v.id === used.via)!
    const routed: Project = { ...out.project, traces: [...out.project.traces, { id: "r1", layer: "bottom", width: 0.1, net: used.net, points: [{ x: via.x, y: via.y }, { x: via.x + 5, y: via.y }] }] }
    const pruned = pruneFanout(routed, out.pairs)
    expect(pruned.vias.some((v) => v.id === used.via)).toBe(true)
    expect(pruned.traces.some((t) => t.id === used.trace)).toBe(true)
    expect(pruned.vias.some((v) => v.id === unused.via)).toBe(false)
    expect(pruned.traces.some((t) => t.id === unused.trace)).toBe(false)
  })
})
