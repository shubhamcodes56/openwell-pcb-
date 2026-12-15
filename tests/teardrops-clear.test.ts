import { describe, expect, it } from "vitest"
import { runTool } from "../src/ai/tools"
import { withoutStaleTeardrops } from "../src/model/boardCopper"
import { createProject } from "../src/model/ops"
import { polygonPath } from "../src/model/zones"
import type { Project, Trace, Zone } from "../src/model/types"

// KiCad keeps a teardrop as a zone of its own, made where a track meets a pad, a via or another track. It is the track's: clearing
// a KiCad board's routing used to leave every one behind, stale copper pointing at nothing (Corne 897, ESP32-PoE 608), which the
// router went round and every check filled again. ESP32-EVB routed 15% of its connections with them and 100% without.

const trace = (id: string, x0: number, x1: number, y: number, extra: Partial<Trace> = {}): Trace => ({ id, net: "A", layer: "top", width: 0.25, points: [{ x: x0, y }, { x: x1, y }], ...extra })
const drop = (id: string, x: number, y: number, extra: Partial<Zone> = {}): Zone => ({
  id,
  net: "A",
  layer: "top",
  teardrop: "padvia",
  outline: [polygonPath([{ x: x - 0.5, y: y - 0.4 }, { x: x + 0.5, y: y - 0.1 }, { x: x + 0.5, y: y + 0.1 }, { x: x - 0.5, y: y + 0.4 }])],
  ...extra,
})

describe("teardrops go with their tracks", () => {
  it("drops the teardrops only removed tracks touched", () => {
    const gone = [trace("t1", 0, 5, 0)]
    const kept = [trace("t2", 0, 5, 3)]
    const zones = [
      drop("on-gone", 0, 0),
      drop("on-kept", 0, 3),
      drop("on-both", 5, 1.5, { outline: [polygonPath([{ x: 4.5, y: -0.2 }, { x: 5.5, y: -0.2 }, { x: 5.5, y: 3.2 }, { x: 4.5, y: 3.2 }])] }),
      drop("alone", 20, 20),
      drop("locked", 2, 0, { locked: true }),
      drop("other-layer", 3, 0, { layer: "bottom" }),
      { id: "pour", net: "A", layer: "top" } as Zone,
    ]
    expect(withoutStaleTeardrops(zones, gone, kept).map((z) => z.id)).toEqual(["on-kept", "on-both", "alone", "locked", "other-layer", "pour"])
    expect(withoutStaleTeardrops(zones, [], kept)).toBe(zones)
  })

  it("clear_routing takes a cleared track's teardrop with it, and leaves a locked track's", () => {
    const p: Project = { ...createProject("Teardrops"), traces: [trace("t1", 0, 5, 0), trace("t2", 0, 5, 3, { locked: true })], zones: [drop("d1", 0, 0), drop("d2", 0, 3)] }
    const out = runTool(p, "clear_routing", {})
    expect(out.isError, out.result).toBe(false)
    expect(out.project.traces.map((t) => t.id)).toEqual(["t2"])
    expect(out.project.zones.map((z) => z.id)).toEqual(["d2"])
  })
})
