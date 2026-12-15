import { describe, expect, it } from "vitest"
import { runTool } from "../src/ai/tools"
import { fromSpecctraSession, toSpecctra } from "../src/export/specctra"
import { createProject } from "../src/model/ops"
import type { Project } from "../src/model/types"

// The Specctra DSN a board is handed to an outside autorouter in (Freerouting), and the session (SES) it answers with.

/** Two 2-pad parts 20 mm apart on a 40 x 20 mm board, their pads joined pad 1 to pad 1 (net A) and 2 to 2 (net B). */
function board(): Project {
  const made = runTool(createProject("DSN"), "create_part", {
    name: "PAIR",
    description: "two SMD pads",
    category: "Connectors",
    pins: [
      { number: "1", name: "1", kind: "passive" },
      { number: "2", name: "2", kind: "passive" },
    ],
    land: { pads: [{ number: "1", x: 0, y: 0, shape: "rect", w: 1, h: 1 }, { number: "2", x: 0, y: -3, shape: "rect", w: 1, h: 1 }] },
  })
  const id = /part_id "([^"]+)"/.exec(made.result)![1]
  let p = runTool(made.project, "add_component", { part_id: id, ref: "J1", x: 0, y: 0 }).project
  p = runTool(p, "add_component", { part_id: id, ref: "J2", x: 10, y: 0 }).project
  p = runTool(p, "connect", { pins: ["J1.1", "J2.1"], net_name: "A" }).project
  p = runTool(p, "connect", { pins: ["J1.2", "J2.2"], net_name: "B" }).project
  return {
    ...p,
    board: { ...p.board, x: 0, y: 0, width: 40, height: 20, outline: undefined },
    components: p.components.map((c) => ({ ...c, pcb: { ...c.pcb, x: c.ref === "J1" ? -10 : 10, y: 1.5, placed: true } })),
  }
}

const viaShape = (dsn: string) => Number(/\(padstack VIA_[^\n]*\n\s*\(shape \(circle F\.Cu ([\d.]+)\)\)/.exec(dsn)![1])

describe("Specctra DSN", () => {
  it("writes the nets, the board's edge with its clearance as keepout strips, and the via", () => {
    const p = board()
    const out = toSpecctra(p)
    expect([...out.nets.values()].sort()).toEqual(["A", "B"])
    expect(out.dsn).toContain("(boundary (path pcb 0 -20000 -10000 20000 -10000 20000 10000 -20000 10000 -20000 -10000))")
    // One strip a side of the rectangle, the edge clearance either side of the edge: Freerouting has no rule for it.
    const strips = out.dsn.match(/\(keepout "" \(polygon signal 0 /g) ?? []
    expect(strips.length).toBe(4)
    expect(out.dsn).toContain(`(keepout "" (polygon signal 0 -20000 ${-10000 + p.rules.edgeClearance * 1000} 20000 ${-10000 + p.rules.edgeClearance * 1000}`)
    // A board drawn here has no KiCad hole clearance: the via is its own size.
    expect(viaShape(out.dsn)).toBe(p.rules.viaDiameter * 1000)
  })

  it("writes a via of a KiCad board as wide as its hole clearance reaches, and reads it back at its own size", () => {
    const p: Project = { ...board(), kicad: { checks: { holeClearance: 0.25 } } as Project["kicad"], rules: { ...board().rules, clearance: 0.1, viaDiameter: 0.45, viaDrill: 0.3 } }
    const out = toSpecctra(p)
    // The drill's radius and the hole clearance, less the copper clearance Freerouting keeps from it anyway: 0.3 + 2 x (0.25 - 0.1).
    expect(viaShape(out.dsn)).toBe(600)
    const a = [...out.nets].find(([, name]) => name === "A")![0]
    const ses = `(session s (routes (resolution um 10) (parser) (library_out) (network_out (net ${a} (wire (path F.Cu 2500 -100000 15000 0 15000 100000 15000)) (via VIA_450_300 0 15000)))))`
    const back = fromSpecctraSession(ses, out, p)
    expect(back.traces).toEqual([expect.objectContaining({ layer: "top", width: 0.25, net: "A", points: [{ x: -10, y: 1.5 }, { x: 0, y: 1.5 }, { x: 10, y: 1.5 }] })])
    expect(back.vias).toEqual([expect.objectContaining({ x: 0, y: 1.5, diameter: 0.45, drill: 0.3, routedNet: "A" })])
  })

  it("writes copper already routed as wiring the router keeps, on its net, and copper of a net it is not given on none", () => {
    const p = board()
    const fixed = {
      traces: [
        { layer: "top" as const, width: 0.25, points: [{ x: -10, y: 1.5 }, { x: 10, y: 1.5 }], net: "A" },
        { layer: "bottom" as const, width: 0.4, points: [{ x: -5, y: -5 }, { x: 5, y: -5 }], net: "GND" },
      ],
      vias: [{ x: 0, y: 1.5, net: "A", diameter: 0.45, drill: 0.2 }],
    }
    const out = toSpecctra(p, { fixed })
    const a = [...out.nets].find(([, name]) => name === "A")![0]
    expect(out.dsn).toContain(`(wire (path F.Cu 250 -10000 1500 10000 1500) (net ${a}) (type protect))`)
    // Copper of a net the router is not given is a keepout on its layer, the track's width round it: as wiring on no net it touched its own
    // net's pads, which the router read as shorts.
    expect(out.dsn).not.toContain("(wire (path B.Cu")
    expect(out.dsn).toContain('(keepout "" (polygon B.Cu 0 -5200 -4800 5200 -4800 5200 -5200 -5200 -5200))')
    // The via at its own size, in a padstack of its own: the router's via is drawn wider on a KiCad board, for its hole clearance.
    expect(out.dsn).toContain(`(via VIAF_450_200 0 1500 (net ${a}) (type protect))`)
    expect(out.dsn).toMatch(/\(padstack VIAF_450_200\n\s*\(shape \(circle F\.Cu 450\)\)/)
    // Handed over to be taken up again if the router wants: type route.
    expect(toSpecctra(p, { fixed: { ...fixed, type: "route" } }).dsn).toContain(`(net ${a}) (type route))`)
    // Without it, the wiring is empty, as before.
    expect(toSpecctra(p).dsn).toContain("  (wiring)\n")
    expect(toSpecctra(p).dsn).not.toContain("VIAF_")
  })
})
