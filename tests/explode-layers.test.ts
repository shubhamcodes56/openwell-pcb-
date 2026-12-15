import { describe, expect, it } from "vitest"
import { explodeLayers, explodeOffset, explodeStackPlan } from "../src/editor/three/explodeLayers"
import { withCopperCount } from "../src/model/stack"
import { built } from "./built"

const board2 = built("blinker").board
const board4 = withCopperCount(board2, 4)

describe("explodeLayers", () => {
  it("lists every physical layer of a plain two-layer board, front to back", () => {
    const layers = explodeLayers(board2)
    expect(layers.filter((l) => l.kind !== "component").map((l) => l.id)).toEqual(["F.SilkS", "F.Paste", "F.Mask", "F.Cu", "dielectric 1", "B.Cu", "B.Mask", "B.Paste", "B.SilkS"])
    expect(layers.find((l) => l.id === "F.Cu")?.copperLayer).toBe("top")
    expect(layers.find((l) => l.id === "B.Cu")?.copperLayer).toBe("bottom")
  })

  it("adds a side's placed parts as their own row, outside the physical stack", () => {
    const layers = explodeLayers(board2)
    expect(layers[0]).toMatchObject({ id: "parts-top", kind: "component", meshName: "parts-top" })
    expect(layers.at(-1)).toMatchObject({ id: "parts-bottom", kind: "component", meshName: "parts-bottom" })
  })

  it("includes every inner copper layer and the dielectric either side of it for a four-layer board", () => {
    const layers = explodeLayers(board4)
    const copperIds = layers.filter((l) => l.kind === "copper").map((l) => l.copperLayer)
    expect(copperIds).toEqual(["top", "in1", "in2", "bottom"])
    expect(layers.filter((l) => l.kind === "dielectric")).toHaveLength(3)
  })

  it("folds a side's silk, paste and mask rows into that side's one baked face mesh", () => {
    const layers = explodeLayers(board2)
    const top = layers.filter((l) => ["F.SilkS", "F.Paste", "F.Mask"].includes(l.id))
    expect(top.every((l) => l.meshName === "mask-top")).toBe(true)
    const bottom = layers.filter((l) => ["B.SilkS", "B.Paste", "B.Mask"].includes(l.id))
    expect(bottom.every((l) => l.meshName === "mask-bottom")).toBe(true)
  })

  it("gives an inner copper layer and a dielectric their own mesh name, distinct from every other layer's", () => {
    const layers = explodeLayers(board4)
    const meshNames = layers.map((l) => l.meshName)
    expect(new Set(meshNames).size).toBe(new Set(["parts-top", "mask-top", "copper-top", "dielectric 1", "In1.Cu", "dielectric 2", "In2.Cu", "dielectric 3", "copper-bottom", "mask-bottom", "parts-bottom"]).size)
    expect(meshNames).toContain("In1.Cu")
    expect(meshNames).toContain("In2.Cu")
  })
})

describe("explodeStackPlan", () => {
  it("orders the two-layer board's five meshes front to back, ranked symmetrically about the middle", () => {
    const plan = explodeStackPlan(explodeLayers(board2), board2.thickness)
    expect(plan.map((p) => p.meshName)).toEqual(["mask-top", "copper-top", "dielectric 1", "copper-bottom", "mask-bottom"])
    expect(plan.map((p) => p.rank)).toEqual([2, 1, 0, -1, -2])
  })

  it("leaves a side's placed parts out of the plan, so they don't compress the physical layers' own spread", () => {
    const plan = explodeStackPlan(explodeLayers(board2), board2.thickness)
    expect(plan.map((p) => p.meshName)).not.toContain("parts-top")
    expect(plan.map((p) => p.meshName)).not.toContain("parts-bottom")
  })

  it("keeps the outermost rank at the same explode offset whatever the layer count, so an eight-layer board explodes no further than a two-layer one", () => {
    const plan2 = explodeStackPlan(explodeLayers(board2), board2.thickness)
    const plan4 = explodeStackPlan(explodeLayers(board4), board4.thickness)
    const outer2 = plan2.find((p) => p.meshName === "mask-top")!
    const outer4 = plan4.find((p) => p.meshName === "mask-top")!
    expect(explodeOffset(outer2.rank, Math.max(...plan2.map((p) => p.rank)))).toBeCloseTo(2, 5)
    expect(explodeOffset(outer4.rank, Math.max(...plan4.map((p) => p.rank)))).toBeCloseTo(2, 5)
  })

  it("places each copper and dielectric mesh's natural Z inside the board, outermost at the faces", () => {
    const plan = explodeStackPlan(explodeLayers(board2), board2.thickness)
    const top = plan.find((p) => p.meshName === "mask-top")!
    const bottom = plan.find((p) => p.meshName === "mask-bottom")!
    expect(top.z).toBeCloseTo(board2.thickness / 2, 5)
    expect(bottom.z).toBeCloseTo(-board2.thickness / 2, 5)
    for (const p of plan) expect(Math.abs(p.z)).toBeLessThanOrEqual(board2.thickness / 2 + 1e-6)
  })
})
