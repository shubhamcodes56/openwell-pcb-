import { describe, expect, it } from "vitest"
import { runTool } from "../src/ai/tools"
import { autoroute } from "../src/model/autoroute"
import { createProject } from "../src/model/ops"
import type { Project, Trace } from "../src/model/types"

// A search whose target is walled in stops early (`Router.route`: after SEAL_CHECK_AT cells it floods back from the target, and a flood that
// ends without meeting the source fails the search there). On 15 open KiCad boards (November 25 2026) a few such searches each went through
// everything their source reached, to the cap, and took most of the 30 s: Cynthion went from 68 to 84% routed, Keks 66 to 78, Noir 84 to 92.
// It may only stop a search that could not have succeeded: a target behind a long wall with a way round still routes.

/** Two two-pad parts far apart on a big two-layer board, U2 inside a square wall of copper on both layers, open on its far side or not. */
function walled(open: boolean): Project {
  const made = runTool(createProject("walled"), "create_part", {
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
  p = runTool(p, "connect", { pins: ["U1.2", "U2.2"], net_name: "B" }).project
  p = runTool(p, "set_board", { width: 120, height: 80 }).project
  p = { ...p, components: p.components.map((c) => ({ ...c, pcb: { ...c.pcb, x: c.ref === "U1" ? -50 : 30, y: 0, placed: true } })) }
  // The wall: a square round U2, 1 mm wide, on both layers; open, it has a 3 mm gap in its side away from U1.
  const corners = [
    { x: 22, y: -8 },
    { x: 22, y: 8 },
    { x: 38, y: 8 },
    { x: 38, y: open ? 1.5 : -8 },
  ]
  const ring = open ? [...corners] : [...corners, { x: 22, y: -8 }]
  const tail = open ? [{ x: 38, y: -1.5 }, { x: 38, y: -8 }, { x: 22, y: -8 }] : []
  const wall = (layer: "top" | "bottom", k: number): Trace[] => [
    { id: `w${layer}${k}`, layer, width: 1, points: ring, locked: true },
    ...(tail.length ? [{ id: `w${layer}${k}t`, layer, width: 1, points: tail, locked: true }] : []),
  ]
  return { ...p, traces: [...wall("top", 0), ...wall("bottom", 0)] }
}

describe("a search for a target walled in", () => {
  it("leaves the walled-in connections open", () => {
    const res = autoroute(walled(false), { timeLimitMs: 20_000 })
    expect(res.open.map((o) => o.net).sort()).toEqual(["A", "B"])
  })

  it("still routes a target behind a long wall with a way round it", () => {
    const res = autoroute(walled(true), { timeLimitMs: 20_000 })
    expect(res.remaining).toBe(0)
  })
})
