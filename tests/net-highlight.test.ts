import { describe, expect, it } from "vitest"
import { netHighlightGeometry } from "../src/editor/three/netHighlight"
import type { BoardDef, CopperLayer, Trace, Via } from "../src/model/types"

const trace = (layer: Trace["layer"], points: Trace["points"]): Trace => ({ id: `t-${layer}-${points.length}`, layer, width: 0.25, points })
const via = (x: number, y: number): Via => ({ id: `v-${x}-${y}`, x, y, diameter: 0.6, drill: 0.3 })
const board2 = { thickness: 1.6 } as BoardDef
const board4 = { thickness: 1.6, stack: { copper: [{}, {}, {}, {}] } } as BoardDef

const spanOf = (g: ReturnType<typeof netHighlightGeometry>["vias"]) => {
  const z = g!.attributes.position
  let minZ = Infinity
  let maxZ = -Infinity
  for (let i = 0; i < z.count; i++) {
    minZ = Math.min(minZ, z.getZ(i))
    maxZ = Math.max(maxZ, z.getZ(i))
  }
  return maxZ - minZ
}

describe("netHighlightGeometry", () => {
  const topBottomZ = new Map<CopperLayer, number>([
    ["top", 1],
    ["bottom", -1],
  ])

  it("builds a tube for a top-layer trace and nothing else for an empty net", () => {
    const empty = netHighlightGeometry(board2, { traces: [], vias: [] }, topBottomZ)
    expect(empty.traces).toBeNull()
    expect(empty.vias).toBeNull()

    const g = netHighlightGeometry(board2, { traces: [trace("top", [{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 5 }])], vias: [] }, topBottomZ)
    expect(g.traces).not.toBeNull()
    expect(g.traces!.attributes.position.count).toBeGreaterThan(0)
    expect(g.vias).toBeNull()
  })

  it("builds a via cylinder spanning top to bottom Z", () => {
    const g = netHighlightGeometry(board2, { traces: [], vias: [via(2, 2)] }, topBottomZ)
    expect(g.vias).not.toBeNull()
    expect(spanOf(g.vias)).toBeCloseTo(2, 1)
  })

  it("includes a trace on an inner layer once its layer has a Z (the exploded view's own layer, not just the outer two)", () => {
    const layerZ = new Map<CopperLayer, number>([["in1", 0.3]])
    const g = netHighlightGeometry(board4, { traces: [trace("in1", [{ x: 0, y: 0 }, { x: 1, y: 0 }])], vias: [] }, layerZ)
    expect(g.traces).not.toBeNull()
  })

  it("leaves out a trace on a layer with no Z: hidden, or a layer whose mesh has not been built yet", () => {
    const g = netHighlightGeometry(board4, { traces: [trace("in1", [{ x: 0, y: 0 }, { x: 1, y: 0 }])], vias: [] }, topBottomZ)
    expect(g.traces).toBeNull()
  })

  it("spans a through via across every shown layer it reaches on a four-layer board, not just the outer two", () => {
    const layerZ = new Map<CopperLayer, number>([
      ["top", 1.5],
      ["in1", 0.5],
      ["in2", -0.5],
      ["bottom", -1.5],
    ])
    const g = netHighlightGeometry(board4, { traces: [], vias: [via(0, 0)] }, layerZ)
    expect(g.vias).not.toBeNull()
    expect(spanOf(g.vias)).toBeCloseTo(3, 1)
  })

  it("draws nothing for a via that only reaches one layer currently shown", () => {
    const g = netHighlightGeometry(board4, { traces: [], vias: [via(0, 0)] }, new Map<CopperLayer, number>([["top", 1]]))
    expect(g.vias).toBeNull()
  })

  it("draws nothing for a via when its shown layers' Z coincide (both hidden at the same spot)", () => {
    const g = netHighlightGeometry(
      board2,
      { traces: [], vias: [via(0, 0)] },
      new Map<CopperLayer, number>([
        ["top", 0],
        ["bottom", 0],
      ]),
    )
    expect(g.vias).toBeNull()
  })
})
