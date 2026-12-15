import { describe, expect, it } from "vitest"
import { pcbToolLabel } from "../src/ai/pcbTools"
import { runTool } from "../src/ai/tools"
import { describePcb, measurePcb, pcbProblems } from "../src/ai/vision/measure"
import { computeConnectivity } from "../src/model/connectivity"
import { pairClearance } from "../src/model/netClasses"
import { createProject } from "../src/model/ops"
import { analyzePcb } from "../src/model/pcb"
import { getDesignators } from "../src/model/silk"
import { worldTexts } from "../src/model/texts"
import { built } from "./built"
import type { Project } from "../src/model/types"

// What an assistant over MCP could not do on a 10 A board: keep its mains nets further from the rest than the board's clearance,
// draw a wide trace itself, or label a connector's pins A, B, C on the silkscreen. set_net_class, draw_trace and pcb_text.

const analyze = (p: Project) => analyzePcb(p, computeConnectivity(p))

/** Two terminal blocks of two 2.6 mm through-hole pads, 7.5 mm apart, at x = -12 and 12: J1.1 and J2.1 on L1 (y = 3.75), J1.2 and J2.2 on L2 (y = -3.75). */
function board(): Project {
  const made = runTool(createProject("10 A"), "create_part", {
    name: "TB2-7.5",
    description: "2-position PCB terminal block, 7.5 mm pitch",
    category: "Connectors",
    pins: [
      { number: "1", name: "1", kind: "passive" },
      { number: "2", name: "2", kind: "passive" },
    ],
    land: {
      pads: [
        { number: "1", x: 0, y: 0, shape: "circle", d: 2.6, drill: 1.3 },
        { number: "2", x: 0, y: -7.5, shape: "circle", d: 2.6, drill: 1.3 },
      ],
    },
  })
  const id = /part_id "([^"]+)"/.exec(made.result)![1]
  let p = made.project
  p = runTool(p, "add_component", { part_id: id, ref: "J1", x: 0, y: 0 }).project
  p = runTool(p, "add_component", { part_id: id, ref: "J2", x: 20, y: 0 }).project
  p = runTool(p, "connect", { pins: ["J1.1", "J2.1"], net_name: "L1" }).project
  p = runTool(p, "connect", { pins: ["J1.2", "J2.2"], net_name: "L2" }).project
  return { ...p, components: p.components.map((c) => ({ ...c, pcb: { ...c.pcb, x: c.ref === "J1" ? -12 : 12, y: 3.75, placed: true } })) }
}

describe("set_net_class", () => {
  it("keeps a class's nets its own clearance from every other net", () => {
    const out = runTool(board(), "set_net_class", { name: "Mains", nets: ["L1"], clearance: 2.5 })
    expect(out.isError, out.result).toBe(false)
    expect(out.result).toContain("Net class Mains made: clearance 2.5 mm, trace width 0.25 mm (Default's)")
    expect(out.result).toContain("Nets in it: L1.")
    const rules = out.project.rules
    expect(pairClearance(rules, "L1", "L2")).toBe(2.5)
    expect(pairClearance(rules, "L2", "GND")).toBe(rules.clearance)

    // Changed, then given back to Default, then removed.
    const wider = runTool(out.project, "set_net_class", { name: "mains", trace_width: 3 }).project
    expect(wider.rules.netClasses).toEqual([{ name: "Mains", clearance: 2.5, traceWidth: 3, nets: ["L1"] }])
    expect(runTool(wider, "set_net_class", { name: "Mains", reset: ["trace_width"], remove_nets: ["L1"] }).project.rules.netClasses).toEqual([{ name: "Mains", clearance: 2.5, nets: [] }])
    expect(runTool(wider, "set_net_class", { name: "Mains", remove: true }).project.rules.netClasses).toBeUndefined()
  })

  it("refuses an unknown net, a size out of range and the Default class, changing nothing", () => {
    const p = board()
    expect(runTool(p, "set_net_class", { name: "Mains", nets: ["L3"] }).result).toMatch(/no net named L3\. Did you mean|Nets: /)
    expect(runTool(p, "set_net_class", { name: "Mains", clearance: 20 }).result).toContain("clearance must be between 0 and 10 mm")
    expect(runTool(p, "set_net_class", { name: "Default", clearance: 1 }).result).toContain("set_design_rules")
    expect(runTool(p, "set_net_class", { name: "Mains", via_diameter: 0.5, via_drill: 0.6 }).result).toContain("must be smaller than its via diameter")
  })

  it("takes a net that no longer exists off the class by the name it lists, and still refuses one it does not list", () => {
    const mains = runTool(board(), "set_net_class", { name: "Mains", nets: ["L1"], clearance: 2.5 }).project
    // L1's name lingers in the class after the net is gone, as when its pins were deleted or it was renamed by hand.
    const gone = { ...mains, rules: { ...mains.rules, netClasses: mains.rules.netClasses!.map((c) => ({ ...c, nets: [...c.nets, "GONE"] })) } }
    const out = runTool(gone, "set_net_class", { name: "Mains", remove_nets: ["GONE"] })
    expect(out.isError, out.result).toBe(false)
    expect(out.project.rules.netClasses).toEqual([{ name: "Mains", clearance: 2.5, nets: ["L1"] }])
    expect(runTool(gone, "set_net_class", { name: "Mains", remove_nets: ["ELSEWHERE"] }).result).toContain("no net named ELSEWHERE")
  })
})

describe("draw_trace", () => {
  it("draws a trace at the width asked, unlocked unless asked, and a locked one routing keeps", () => {
    const out = runTool(board(), "draw_trace", { net: "L1", points: [-12, 3.75, 12, 3.75], width: 3 })
    expect(out.isError, out.result).toBe(false)
    expect(out.result).toMatch(/^Drew a 3 mm trace of L1 on top, 24\.00 mm long \(id \w+\)\. L1 has no open connections left\./)
    const t = out.project.traces.at(-1)!
    expect(t).toMatchObject({ layer: "top", width: 3 })
    expect(t.locked).toBeUndefined()
    expect(analyze(out.project).violations.filter((v) => v.severity === "error" && v.kind !== "unrouted")).toEqual([])
    expect(runTool(out.project, "clear_routing", {}).project.traces).not.toContainEqual(t)

    const kept = runTool(board(), "draw_trace", { net: "L1", points: [-12, 3.75, 0, 3.75], lock: true, via_at_end: true })
    expect(kept.result).toMatch(/\(id \w+\), locked, with a via at/)
    const lockedTrace = kept.project.traces.at(-1)!
    expect(lockedTrace.locked).toBe(true)
    expect(kept.project.vias.at(-1)!.locked).toBe(true)
    expect(runTool(kept.project, "clear_routing", {}).project.traces).toContainEqual(lockedTrace)
  })

  it("is refused where it would short, touch nothing, or crowd a net of a wider class", () => {
    const p = board()
    expect(runTool(p, "draw_trace", { net: "L1", points: [-12, 3.75, 12, -3.75] }).result).toContain("Not drawn: it would short L1")
    expect(runTool(p, "draw_trace", { net: "L1", points: [-5, 10, 5, 10] }).result).toContain("Not drawn: it touches no copper of L1 (nothing at all)")
    // 1.2 mm past an L2 pad's edge: clear of the board's 0.2 mm, not of Mains's 2.5 mm.
    const past = { net: "L1", points: [12, 3.75, 9.2, 3.75, 9.2, -3.75] }
    expect(runTool(p, "draw_trace", past).isError).toBe(false)
    const mains = runTool(p, "set_net_class", { name: "Mains", nets: ["L1"], clearance: 2.5 }).project
    const refused = runTool(mains, "draw_trace", past)
    expect(refused.isError).toBe(true)
    expect(refused.result).toMatch(/^Error: Not drawn: .*clearance/i)
    expect(refused.project).toBe(mains)
  })

  it("runs from pin to pin, on their net, with no coordinates to know", () => {
    const out = runTool(board(), "draw_trace", { from: "J1.1", to: "J2.1", width: 2 })
    expect(out.isError, out.result).toBe(false)
    expect(out.result).toMatch(/^Drew a 2 mm trace of L1 on top from J1\.1 \(-12, 3\.75\) to J2\.1 \(12, 3\.75\), 24\.00 mm long \(id \w+\)/)
    expect(out.result).toContain("L1 has no open connections left")
    expect(out.result).not.toContain("necks")
    expect(out.project.traces.at(-1)).toMatchObject({ layer: "top", width: 2, points: [{ x: -12, y: 3.75 }, { x: 12, y: 3.75 }] })
  })

  it("necks down into a pad narrower than the width, as the router does, until the full width is clear of it", () => {
    // R1, an 0603 (0.8 mm pads, 1.65 mm apart), with R1.1 on L1 and R1.2 on L2. A 4 mm trace drawn whole into R1.1 crossed R1.2's pad.
    let p = runTool(board(), "add_component", { part_id: "resistor", ref: "R1", x: 10, y: 0 }).project
    p = runTool(p, "connect", { pins: ["R1.1", "J1.1"], net_name: "L1" }).project
    p = runTool(p, "connect", { pins: ["R1.2", "J1.2"], net_name: "L2" }).project
    p = { ...p, components: p.components.map((c) => (c.ref === "R1" ? { ...c, pcb: { ...c.pcb, x: 0, y: 3.75, rot: 0, placed: true } } : c)) }
    p = runTool(p, "set_net_width", { widths: { L1: 4 } }).project
    const out = runTool(p, "draw_trace", { from: "J1.1", to: "R1.1" })
    expect(out.isError, out.result).toBe(false)
    expect(out.result).toMatch(/^Drew a 4 mm trace of L1 on top from J1\.1 \(-12, 3\.75\) to R1\.1 \(-0\.825, 3\.75\), 11\.18 mm long \(ids \w+, \w+, \w+\)\./)
    expect(out.result).toContain("Where a pin's pad is narrower than 4 mm it necks down to the pad's width until the full width is clear of the pad: 2.6 mm for 3.32 mm at J1.1, 0.8 mm for 2.42 mm at R1.1.")
    const drawn = out.project.traces.slice(p.traces.length)
    expect(drawn.map((t) => t.width)).toEqual([2.6, 4, 0.8])
    expect(drawn.every((t) => !t.locked && t.layer === "top")).toBe(true)
    // The wide copper reaches R1.1's pad and no further: R1.2's pad is well clear of it.
    expect(drawn[1].points.at(-1)!.x).toBeCloseTo(-0.825 - 0.4 - 2, 1)
    expect(analyze(out.project).violations.filter((v) => v.severity === "error" && v.kind !== "unrouted")).toEqual([])
  })

  it("bends at 45 degrees into to, or goes through the corners given", () => {
    // J2 5 mm higher: straight for 19 mm, then 5 mm at 45 degrees.
    const p = board()
    const higher = { ...p, components: p.components.map((c) => (c.ref === "J2" ? { ...c, pcb: { ...c.pcb, y: 8.75 } } : c)) }
    const bent = runTool(higher, "draw_trace", { from: "J1.1", to: "J2.1" })
    expect(bent.isError, bent.result).toBe(false)
    expect(bent.project.traces.at(-1)!.points).toEqual([{ x: -12, y: 3.75 }, { x: 7, y: 3.75 }, { x: 12, y: 8.75 }])
    const through = runTool(board(), "draw_trace", { from: "J1.1", points: [0, 8], to: "J2.1" })
    expect(through.isError, through.result).toBe(false)
    expect(through.project.traces.at(-1)!.points).toEqual([{ x: -12, y: 3.75 }, { x: 0, y: 8 }, { x: 12, y: 3.75 }])
  })

  it("is refused between pins of two nets, on a net the pins are not on, or from a pin that is not there", () => {
    const p = board()
    expect(runTool(p, "draw_trace", { from: "J1.1", to: "J2.2" }).result).toContain("J1.1 is on L1 and J2.2 on L2: a trace joins pins of one net")
    expect(runTool(p, "draw_trace", { from: "J1.1", to: "J2.1", net: "L2" }).result).toContain("J1.1 is on L1, not L2")
    expect(runTool(p, "draw_trace", { from: "J9.1", to: "J2.1" }).result).toContain("There is no pin J9.1")
    const short = runTool(p, "draw_trace", { from: "J1.1", to: "J2.1", points: [-12, -3.75] })
    expect(short.isError).toBe(true)
    // Where it ran, so the next try can go round.
    expect(short.result).toContain("from J1.1 (-12, 3.75) to J2.1 (12, 3.75), through (-12, 3.75), (-12, -3.75), (12, 3.75)): it would short L1")
  })

  it("names what the via at its end runs into on any layer, and where back along the trace a via is clear", () => {
    // An L2 trace on the bottom, then L1 on top ending on a via right over it: the trace is clear on top, the via is not. Refusals
    // over MCP named nothing in the way, since only the trace's own layer was looked at (November 2026).
    const under = runTool(board(), "draw_trace", { from: "J1.2", to: "J2.2", layer: "bottom" }).project
    const out = runTool(under, "draw_trace", { from: "J1.1", points: [0, 3.75, 0, -3.75], via_at_end: true })
    expect(out.isError).toBe(true)
    expect(out.result).toMatch(/it would short L1 to another net\. The via at its end, at \(0, -3\.75\), goes through every layer and crosses a L2 trace near \(0, -3\.75\)/)
    const clear = /A via at \((-?[\d.]+), (-?[\d.]+)\), back along the last stretch, is clear/.exec(out.result)
    expect(clear, out.result).not.toBeNull()
    const there = runTool(under, "draw_trace", { from: "J1.1", points: [0, 3.75, Number(clear![1]), Number(clear![2])], via_at_end: true })
    expect(there.isError, there.result).toBe(false)
  })

  it("can end on a via to carry on on the other layer", () => {
    const first = runTool(board(), "draw_trace", { net: "L1", points: [-12, 3.75, 0, 3.75], width: 1, via_at_end: true })
    expect(first.result).toContain("with a via at (0, 3.75)")
    const second = runTool(first.project, "draw_trace", { net: "L1", points: [0, 3.75, 12, 3.75], layer: "bottom", width: 1 })
    expect(second.isError, second.result).toBe(false)
    expect(second.result).toContain("L1 has no open connections left")
  })
})

describe("route_pcb nets", () => {
  it("routes only the nets asked, and says what is left for the next call", () => {
    const out = runTool(board(), "route_pcb", { nets: ["L1"] })
    expect(out.isError, out.result).toBe(false)
    expect(out.result).toMatch(/^Routed 1 connection\(s\) of L1 /)
    expect(out.result).toContain("1 connection(s) of other nets are still open: route_pcb routes them.")
    const rest = runTool(out.project, "route_pcb", {})
    expect(rest.result).toMatch(/^Routed 1 connection\(s\) with/)
    expect(runTool(rest.project, "route_pcb", { nets: ["L1"] }).result).toBe("Every connection of L1 is already routed.")
    expect(runTool(board(), "route_pcb", { nets: ["L9"] }).result).toContain("No net named L9. Nets: ")
  })
})

describe("pcb_text", () => {
  it("puts a label on the silkscreen, then changes, moves and removes it by its id", () => {
    const out = runTool(board(), "pcb_text", { text: "A", x: -12, y: 7 })
    expect(out.isError, out.result).toBe(false)
    const id = /\(id (\S+)\)/.exec(out.result)![1]
    expect(out.project.texts.at(-1)).toMatchObject({ id, text: "A", layer: "F.SilkS", x: -12, y: 7, size: 1, side: "top" })
    const design = JSON.parse(runTool(out.project, "get_design", {}).result)
    expect(design.texts.board).toEqual([expect.objectContaining({ id, text: "A", layer: "F.SilkS" })])

    const moved = runTool(out.project, "pcb_text", { id, text: "L1", x: -12, y: 8, size: 1.5 })
    expect(moved.project.texts.at(-1)).toMatchObject({ id, text: "L1", y: 8, size: 1.5 })
    expect(runTool(moved.project, "pcb_text", { id, remove: true }).project.texts).toEqual([])
    expect(runTool(moved.project, "pcb_text", { id: "nope", remove: true }).result).toContain("There is no board text nope")
  })

  it("mirrors bottom text, and refuses copper text where it would touch another net", () => {
    const bottom = runTool(board(), "pcb_text", { text: "REV A", x: 0, y: -10, layer: "B.SilkS" }).project
    expect(bottom.texts.at(-1)).toMatchObject({ layer: "B.SilkS", mirror: true, side: "bottom" })
    const over = runTool(board(), "pcb_text", { text: "HOT", x: 12, y: -3.75, layer: "F.Cu", size: 2 })
    expect(over.isError).toBe(true)
    expect(over.result).toContain("Not placed")
    expect(runTool(board(), "pcb_text", { text: "X", x: 0, y: 0, layer: "Edge.Cuts" }).isError).toBe(true)
  })

  it("is reported where it lies over a pad or an untented via, which the mask opening clips", () => {
    // Text put on a pad and on a via passed every check, and look said "Problems: none".
    const silk = (p: Project) => analyze(p).violations.filter((v) => v.kind === "silk-over-copper")
    let p = runTool(board(), "pcb_text", { text: "A", x: -12, y: 3.75 }).project
    p = runTool(p, "draw_trace", { net: "L1", points: [-12, 3.75, 0, 3.75], width: 1, via_at_end: true }).project
    p = runTool(p, "pcb_text", { text: "B", x: 0, y: 3.75 }).project
    // Vias are tented by default: only the pad's text is clipped.
    expect(silk(p)).toEqual([expect.objectContaining({ severity: "warning", message: `Silkscreen text "A" is over J1.1's pad: the fab clips silkscreen where the mask opens`, at: { x: -12, y: 3.75 } })])
    const bare = { ...p, rules: { ...p.rules, tentVias: false } }
    expect(silk(bare).map((v) => v.message)).toEqual([
      `Silkscreen text "A" is over J1.1's pad: the fab clips silkscreen where the mask opens`,
      `Silkscreen text "B" is over an untented via at (0, 3.75): the fab clips silkscreen where the mask opens`,
    ])
    // run_checks lists it, and look counts it among the problems.
    const checks = runTool(p, "run_checks", {}).result
    expect(checks).toContain("1 silk-over-copper")
    expect(checks).toContain(`- warning: Silkscreen text "A" is over J1.1's pad`)
    const m = measurePcb(p)
    expect(pcbProblems(m)).toBe(pcbProblems(measurePcb(board())) + 1)
    expect(describePcb(m).join("\n")).toContain(`; 1 silkscreen item(s) over pads or bare vias, which the fab clips: Silkscreen text "A" is over J1.1's pad`)
    // Clear of the pad by more than the mask's margin, or on the other side's silkscreen of an SMD pad, it is fine.
    expect(silk(runTool(board(), "pcb_text", { text: "A", x: -12, y: 6.5 }).project)).toEqual([])
  })

  it("is reported for a designator placed by hand over another part's pad, never for a part's own pads", () => {
    const silk = (p: Project) => analyze(p).violations.filter((v) => v.kind === "silk-over-copper").map((v) => v.message)
    expect(silk(board())).toEqual([])
    expect(silk(runTool(board(), "pcb_text", { refs: ["J1"], x: -12, y: 3.75 }).project)).toEqual([])
    expect(silk(runTool(board(), "pcb_text", { refs: ["J1"], x: 12, y: 3.75 }).project)).toEqual([`J1's designator is over J2.1's pad: the fab clips silkscreen where the mask opens`])
  })

  it("can be switched off on a project from KiCad by its silk_over_copper rule", () => {
    const p = runTool(board(), "pcb_text", { text: "A", x: -12, y: 3.75 }).project
    const kicad = (severity: "warning" | "ignore") => ({ ...p, kicad: { checks: { drc: { silk_over_copper: severity } } } }) as Project
    expect(analyze(kicad("warning")).violations.filter((v) => v.kind === "silk-over-copper")).toHaveLength(1)
    expect(analyze(kicad("ignore")).violations.filter((v) => v.kind === "silk-over-copper")).toEqual([])
  })
})

describe("pcb_text on parts' designators", () => {
  const designator = (p: Project, ref: string) => worldTexts(p).find((t) => t.component?.ref === ref && t.kind === "reference")

  it("says where a designator the editor placed is, then moves, resizes and turns it, keeping it the part's", () => {
    const p = board()
    const auto = getDesignators(p).get(p.components.find((c) => c.ref === "J1")!.id)!
    const read = runTool(p, "pcb_text", { refs: ["J1"] })
    expect(read.isError, read.result).toBe(false)
    expect(read.project).toBe(p)
    expect(read.result).toContain(`J1: designator placed for you on F.SilkS at (${auto.x}, ${auto.y})`)

    const moved = runTool(p, "pcb_text", { ref: "J1", x: -12, y: 8, size: 1.5, rotation: 90 })
    expect(moved.isError, moved.result).toBe(false)
    expect(moved.result).toContain("J1: designator on F.SilkS at (-12, 8), 1.5 mm, angle 90")
    expect(designator(moved.project, "J1")).toMatchObject({ x: -12, y: 8, size: 1.5, drawRot: 90, layer: "F.SilkS", hidden: false })
    // It is the part's text now, so it goes where the part goes.
    const j1 = moved.project.components.find((c) => c.ref === "J1")!
    expect(j1.texts).toEqual([expect.objectContaining({ kind: "reference", size: 1.5 })])
    expect(getDesignators(moved.project).has(j1.id)).toBe(false)
  })

  it("hides and shows designators, several at once, and gives them back to the editor's placement", () => {
    const hidden = runTool(board(), "pcb_text", { refs: ["J1", "J2"], remove: true })
    expect(hidden.isError, hidden.result).toBe(false)
    expect(hidden.summary).toBe("Hid 2 designators")
    expect(designator(hidden.project, "J1")?.hidden).toBe(true)
    expect(designator(hidden.project, "J2")?.hidden).toBe(true)
    expect(JSON.parse(runTool(hidden.project, "get_design", {}).result).texts).toMatchObject({ designators_hidden: 2 })

    const shown = runTool(hidden.project, "pcb_text", { refs: ["J2"], hidden: false })
    expect(designator(shown.project, "J2")?.hidden).toBe(false)

    const reset = runTool(shown.project, "pcb_text", { refs: ["J1", "J2"], reset: true })
    expect(reset.isError, reset.result).toBe(false)
    expect(reset.project.components.every((c) => c.texts === undefined)).toBe(true)
    expect(reset.result).toContain("J1: designator placed for you")
    expect(runTool(reset.project, "pcb_text", { refs: ["J1"], reset: true }).result).toContain("J1's designator is already placed for you")
  })

  it("leaves a designator the editor places to the editor when it is only shown", () => {
    const p = board()
    const shown = runTool(p, "pcb_text", { refs: ["J1", "J2"], hidden: false })
    expect(shown.isError, shown.result).toBe(false)
    expect(shown.project).toBe(p)
    expect(shown.summary).toBe("Showed 2 designators")
    expect(shown.result).toContain("J1: designator placed for you")
  })

  it("names what it does in the transcript", () => {
    expect(pcbToolLabel("pcb_text", { refs: ["R1"] })).toBe("Reading R1's designator")
    expect(pcbToolLabel("pcb_text", { refs: ["R1"], reset: true })).toBe("Placing R1's designator for you again")
    expect(pcbToolLabel("pcb_text", { refs: ["R1"], field: "value", hidden: true })).toBe("Hiding R1's value text")
    expect(pcbToolLabel("pcb_text", { refs: ["R1", "R2"], size: 0.8 })).toBe("Changing R1, R2's designator")
  })

  it("refuses what a designator can't take, changing nothing", () => {
    const p = board()
    expect(runTool(p, "pcb_text", { refs: ["J1"], text: "IN" }).result).toContain("rename the part with update_component new_ref")
    expect(runTool(p, "pcb_text", { refs: ["J9"], hidden: true }).result).toContain("There is no part J9")
    expect(runTool(p, "pcb_text", { refs: ["J1", "J2"], x: 0, y: 0 }).result).toContain("one part at a time")
    expect(runTool(p, "pcb_text", { refs: ["J1"], layer: "F.Cu" }).result).toContain("silkscreen or fab layers")
    expect(runTool(p, "pcb_text", { refs: ["J1"], field: "value", hidden: true }).result).toContain("J1 has no value text on the board")
    expect(runTool(p, "pcb_text", { refs: ["J1"], id: "kt1" }).result).toContain("not both")
  })
})

describe("pcb_text on an example's own text", () => {
  it("lists the board's title in get_design and changes and removes it by its id", () => {
    const p = built("blinker")
    const design = JSON.parse(runTool(p, "get_design", {}).result)
    const title = design.texts.board.find((t: { text: string }) => t.text === "555 BLINKER")
    expect(title).toMatchObject({ layer: "F.SilkS" })
    const changed = runTool(p, "pcb_text", { id: title.id, text: "MY BLINKER" })
    expect(changed.isError, changed.result).toBe(false)
    expect(changed.project.texts.find((t) => t.id === title.id)?.text).toBe("MY BLINKER")
    const removed = runTool(p, "pcb_text", { id: title.id, remove: true })
    expect(removed.project.texts.some((t) => t.id === title.id)).toBe(false)
  })
})
