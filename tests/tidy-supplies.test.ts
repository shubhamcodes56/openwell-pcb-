import { describe, expect, it } from "vitest"
import { runTool } from "../src/ai/tools"
import { buildCustomPart } from "../src/model/customParts"
import { registerPart } from "../src/model/library"
import { createProject } from "../src/model/ops"
import { wiredSupplyPins } from "../src/model/tidy/clusters"
import { netInfo } from "../src/model/tidy/nets"
import type { ComponentInstance, CustomPartSpec, Project } from "../src/model/types"
import { frameProblems, overlaps, wireProblems } from "./tidy-metrics"

// Supplies as Tidy draws them, from the schematic benchmark of November 2026 (Sonnet agents drawing a power bank, an ESP32 sensor node,
// a motor driver and an LED driver through the MCP tools, an Opus examiner scoring them): a boost converter's output recognised as a
// supply by what drives it and drawn as one wired piece with one port, a lone part on a supply standing up under its own port, pull-ups
// of lines leaving the block standing up each under a port of their own, and a chip's capacitor beside the pin it serves rather than
// above chains fanned up from its other pins.

const chip = (id: string, name: string, pins: [string, string, "left" | "right" | "top" | "bottom", CustomPartSpec["pins"][number]["kind"]?][]) =>
  registerPart(
    buildCustomPart({
      id,
      name,
      description: `${name}, for tidying`,
      category: "ICs",
      refPrefix: "U",
      footprint: "soic8",
      pins: pins.map(([number, pin, side, kind]) => ({ number, name: pin, side, ...(kind ? { kind } : {}) })),
      props: { mpn: name },
    }),
  )
// An MT3608 as a supplier's drawing has it: SW, FB and EN on the left, IN on the right, no pin kinds but ground's.
chip("test_boost", "BOOST", [
  ["1", "SW", "left"],
  ["2", "GND", "bottom", "ground"],
  ["3", "FB", "left"],
  ["4", "EN", "left"],
  ["5", "IN", "right"],
  ["6", "NC", "right", "nc"],
])
// A TP4056: VCC on top, the status pins on the right.
chip("test_charger", "CHARGER", [
  ["1", "TEMP", "left"],
  ["2", "PROG", "left"],
  ["3", "GND", "bottom", "ground"],
  ["4", "VCC", "top", "power"],
  ["5", "BAT", "left"],
  ["6", "STDBY#", "right"],
  ["7", "CHRG#", "right"],
  ["8", "CE", "right"],
])
chip("test_mcu", "MCU", [
  ["1", "VDD", "top", "power"],
  ["2", "GND", "bottom", "ground"],
  ["3", "EN", "left"],
  ["4", "IO9", "right"],
  ["5", "IO8", "right"],
])

type PartCall = { part_id: string; ref: string; props?: Record<string, string> }

/** A project made by the tools, as an assistant makes one: parts, connections and blocks. */
function build(parts: PartCall[], connections: { pins: string[]; net_name?: string }[], blocks: Record<string, string[]>): Project {
  const call = (p: Project, name: string, input: Record<string, unknown>) => {
    const out = runTool(p, name, input, { standalone: true })
    expect(out.isError, `${name}: ${out.result}`).toBe(false)
    return out.project
  }
  let p = call(createProject("Supplies"), "add_component", { parts })
  p = call(p, "connect", { connections })
  for (const [block, refs] of Object.entries(blocks)) p = call(p, "group_parts", { block, refs })
  return call(p, "tidy_schematic", { whole_sheet: true })
}

const byRef = (p: Project, ref: string) => p.components.find((c) => c.ref === ref)!
const portsOf = (p: Project, net: string) => p.components.filter((c) => c.partId === "power" && c.props.net === net)
const partsOf = (p: Project, block: string): ComponentInstance[] => {
  const ids = new Set(p.blocks!.find((b) => b.name === block)!.components)
  return p.components.filter((c) => ids.has(c.id))
}
const clean = (p: Project) => {
  expect(overlaps(p)).toEqual([])
  expect(wireProblems(p).crossings).toEqual([])
  expect(frameProblems(p)).toEqual([])
}

const BOOST_PARTS: PartCall[] = [
  { part_id: "test_boost", ref: "U2" },
  { part_id: "inductor", ref: "L1", props: { inductance: "22uH" } },
  { part_id: "schottky", ref: "D3" },
  { part_id: "capacitor", ref: "C3", props: { capacitance: "22uF" } },
  { part_id: "capacitor", ref: "C4", props: { capacitance: "22uF" } },
  { part_id: "resistor", ref: "R6", props: { resistance: "75k" } },
  { part_id: "resistor", ref: "R7", props: { resistance: "10k" } },
  { part_id: "header_1x2", ref: "J3" },
]
/** The output named BOOST_OUT, a name no list of supplies holds. */
const BOOST_NETS = [
  { pins: ["U2.IN", "U2.EN", "L1.1", "C3.1"], net_name: "VBAT" },
  { pins: ["U2.GND", "C3.2", "C4.2", "R7.2", "J3.2"], net_name: "GND" },
  { pins: ["D3.K", "C4.1", "R6.1", "J3.1"], net_name: "BOOST_OUT" },
  { pins: ["L1.2", "U2.SW"] },
  { pins: ["U2.SW", "D3.A"] },
  { pins: ["R6.2", "U2.FB"] },
  { pins: ["U2.FB", "R7.1"] },
]

describe("a converter's output", () => {
  it("is a supply by what drives it: past the diode from a switcher's switch pin, whatever it is called", () => {
    const p = build(BOOST_PARTS, BOOST_NETS, { BOOST: ["U2", "L1", "D3", "C3", "C4", "R6", "R7", "J3"] })
    const info = netInfo(p)
    const rail = (name: string) => [...info.nets.values()].find((n) => n.name === name)?.rail
    expect(rail("BOOST_OUT")).toBe("power")
    // The feedback node and the switch node stay signals.
    const fb = info.pinNet.get(`${byRef(p, "U2").id}:3`)!
    const sw = info.pinNet.get(`${byRef(p, "U2").id}:1`)!
    expect(info.nets.get(fb)!.rail).toBeNull()
    expect(info.nets.get(sw)!.rail).toBeNull()
  })

  it("is wired from its diode to its capacitor, its divider and its connector, with one port", () => {
    const p = build(BOOST_PARTS, BOOST_NETS, { BOOST: ["U2", "L1", "D3", "C3", "C4", "R6", "R7", "J3"] })
    const info = netInfo(p)
    const wired = wiredSupplyPins(partsOf(p, "BOOST"), info)
    for (const pin of ["D3:2", "C4:1", "R6:1", "J3:1"]) {
      const [ref, n] = pin.split(":")
      expect(wired.has(`${byRef(p, ref).id}:${n}`), pin).toBe(true)
    }
    // Before, D3 and R6 (each wired on to the switcher) and C4 each had a port of their own.
    expect(portsOf(p, "BOOST_OUT")).toHaveLength(1)
    clean(p)
  })

  it("keeps one port where its connector is in a block of its own", () => {
    const p = build(BOOST_PARTS, BOOST_NETS, { BOOST: ["U2", "L1", "D3", "C3", "C4", "R6", "R7"], OUTPUT: ["J3"] })
    expect(portsOf(p, "BOOST_OUT")).toHaveLength(2)
    clean(p)
  })

  it("is no supply while nobody has named it: a port would show a name Tidy made up", () => {
    const nets = BOOST_NETS.map((c) => (c.net_name === "BOOST_OUT" ? { pins: c.pins } : c))
    const p = build(BOOST_PARTS, nets, { BOOST: ["U2", "L1", "D3", "C3", "C4", "R6", "R7", "J3"] })
    const info = netInfo(p)
    expect(info.nets.get(info.pinNet.get(`${byRef(p, "D3").id}:2`)!)!.rail).toBeNull()
  })
})

describe("a supply with nothing in the block to wire to", () => {
  // An ESP32 board's reset and boot block, and its status LED, the MCU in a block of its own.
  const MCU_PARTS: PartCall[] = [
    { part_id: "test_mcu", ref: "U3" },
    { part_id: "resistor", ref: "R3", props: { resistance: "10k" } },
    { part_id: "capacitor", ref: "C6", props: { capacitance: "1uF" } },
    { part_id: "pushbutton", ref: "SW1" },
    { part_id: "resistor", ref: "R4", props: { resistance: "10k" } },
    { part_id: "pushbutton", ref: "SW2" },
    { part_id: "led", ref: "D1" },
    { part_id: "resistor", ref: "R7", props: { resistance: "1k" } },
  ]
  const MCU_NETS = [
    { pins: ["U3.VDD", "R3.1", "R4.1", "D1.A"], net_name: "3V3" },
    { pins: ["U3.GND", "C6.2", "SW1.2", "SW2.2"], net_name: "GND" },
    { pins: ["U3.EN", "R3.2", "C6.1", "SW1.1"], net_name: "EN" },
    { pins: ["U3.IO9", "R4.2", "SW2.1"], net_name: "BOOT" },
    { pins: ["D1.K", "R7.1"] },
    { pins: ["R7.2", "U3.IO8"], net_name: "LED" },
  ]
  let made: Project | null = null
  const tidied = () => (made ??= build(MCU_PARTS, MCU_NETS, { MCU: ["U3"], "RESET AND BOOT": ["R3", "C6", "SW1", "R4", "SW2"], "STATUS LED": ["D1", "R7"] }))

  it("keeps a port at each pull-up of a line that leaves the block, rather than a row of resistors joined at the supply", () => {
    const p = tidied()
    expect(wiredSupplyPins(partsOf(p, "RESET AND BOOT"), netInfo(p)).size).toBe(0)
    const ports = portsOf(p, "3V3").filter((port) => partsOf(p, "RESET AND BOOT").some((c) => Math.hypot(c.sch.x - port.sch.x, c.sch.y - port.sch.y) < 1.5))
    expect(ports.length).toBe(2)
  })

  it("stands a lone part on a supply upright under its port: an LED's anode is not wired to nothing", () => {
    const p = tidied()
    expect(wiredSupplyPins(partsOf(p, "STATUS LED"), netInfo(p)).size).toBe(0)
    // The port above the LED's anode, pointing up, not turned aside at the end of an LED lying across.
    const d1 = byRef(p, "D1")
    const port = portsOf(p, "3V3").sort((a, b) => Math.hypot(a.sch.x - d1.sch.x, a.sch.y - d1.sch.y) - Math.hypot(b.sch.x - d1.sch.x, b.sch.y - d1.sch.y))[0]
    expect(port.sch.rot).toBe(0)
    expect(port.sch.y).toBeGreaterThan(d1.sch.y)
    clean(p)
  })
})

describe("a chip's capacitor", () => {
  it("sits by the supply pin it serves, not above the chains fanned up from the chip's other pins", () => {
    const charger: PartCall[] = [
        { part_id: "test_charger", ref: "U1" },
        { part_id: "capacitor", ref: "C1", props: { capacitance: "10uF" } },
        { part_id: "capacitor", ref: "C2", props: { capacitance: "10uF" } },
        { part_id: "resistor", ref: "R3", props: { resistance: "1.2k" } },
        { part_id: "led", ref: "D1" },
        { part_id: "led", ref: "D2" },
        { part_id: "resistor", ref: "R4", props: { resistance: "1k" } },
        { part_id: "resistor", ref: "R5", props: { resistance: "1k" } },
    ]
    const p = build(
      charger,
      [
        { pins: ["U1.VCC", "U1.CE", "C1.1", "D1.A", "D2.A"], net_name: "VBUS" },
        { pins: ["U1.GND", "U1.TEMP", "C1.2", "C2.2", "R3.2"], net_name: "GND" },
        { pins: ["U1.BAT", "C2.1"], net_name: "VBAT" },
        { pins: ["R3.1", "U1.PROG"] },
        { pins: ["D1.K", "R4.1"] },
        { pins: ["R4.2", "U1.CHRG#"] },
        { pins: ["D2.K", "R5.1"] },
        { pins: ["R5.2", "U1.STDBY#"] },
      ],
      { CHARGER: ["U1", "C1", "C2", "R3", "D1", "D2", "R4", "R5"] },
    )
    const [u1, c1] = [byRef(p, "U1"), byRef(p, "C1")]
    // Below the status LEDs, which stand up from the chip's right side to VBUS, and within a few steps of the chip.
    expect(c1.sch.y).toBeLessThan(Math.max(byRef(p, "D1").sch.y, byRef(p, "D2").sch.y))
    expect(Math.hypot(c1.sch.x - u1.sch.x, c1.sch.y - u1.sch.y)).toBeLessThan(3)
    clean(p)
  })
})
