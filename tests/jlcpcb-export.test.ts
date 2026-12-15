import JSZip from "jszip"
import { describe, expect, it } from "vitest"
import { executeTool } from "../src/ai/tools"
import { jlcpcbBomCsv, jlcpcbCplCsv, jlcpcbFiles, jlcpcbLandsWanted, jlcpcbLandTurn, jlcpcbOrder, jlcpcbZip, lookUpJlcpcbLands, packageTurn, type JlcpcbLand } from "../src/export/jlcpcb"
import { pcbPads } from "../src/model/instances"
import { registerProjectParts } from "../src/model/customParts"
import { getFootprint } from "../src/model/footprints"
import { addComponent, createProject } from "../src/model/ops"
import type { Project } from "../src/model/types"
import { RECORDED, recordedSource } from "./fixtures/supplier/source"

// JLCPCB's files: its BOM and CPL formats, and each part turned as JLCPCB's own footprint of it is drawn. The lands below are
// JLCPCB's (EasyEDA's, through the parts API): the recorded ones, and three read on November 24, 2026 for packages the recording has none of.

const land = (pads: [string, number, number][]): JlcpcbLand => ({ pads: pads.map(([number, x, y]) => ({ number, x, y, shape: "rect", width: 1, height: 1, layer: "top" })) as JlcpcbLand["pads"] })
/** XC6206P332MR (C5446), SOT-23-3: pins 1 and 2 on the right, as JLCPCB draws every SOT-23 it was asked for. */
const XC6206 = land([["1", 1.2351, -0.95], ["2", 1.2351, 0.95], ["3", -1.2351, 0]])
/** KT-0603R (C2286), a red 0603 LED drawn with pin 1 on the right, and 19-217 (C72043), one drawn with it on the left. */
const KT0603R = land([["1", 0.7501, 0], ["2", -0.75, 0]])
const LED19217 = land([["1", -0.749, 0], ["2", 0.749, 0]])
const recorded = (lcsc: string): JlcpcbLand => RECORDED.parts[lcsc]!.land!

const ours = (footprint: string) => getFootprint(footprint).pads.map((p) => ({ number: p.pin, x: p.x, y: p.y }))
const jlc = (l: JlcpcbLand) => l.pads.map((p) => ({ number: p.number, x: p.x, y: p.y }))

describe("JLCPCB's footprint of a part, matched to its land", () => {
  it("finds the turn from JLCPCB's drawing to the part's, pin by pin, and where JLCPCB's origin is then", () => {
    const sot = jlcpcbLandTurn(jlc(XC6206), ours("sot23"))!
    expect(sot.turn).toBe(180)
    // KiCad's SOT-23 pads are further out than JLCPCB's: the origin JLCPCB places sits a little off the land's.
    expect(Math.hypot(sot.origin.x, sot.origin.y)).toBeLessThan(0.1)
    expect(jlcpcbLandTurn(jlc(recorded("C6186")), ours("sot223"))?.turn).toBe(180)
    expect(jlcpcbLandTurn(jlc(recorded("C22365427")), ours("sot23_5"))?.turn).toBe(180)
    expect(jlcpcbLandTurn(jlc(recorded("C351410")), ours("sot23_6"))?.turn).toBe(270)
    expect(jlcpcbLandTurn(jlc(recorded("C18164403")), ours("soic8"))?.turn).toBe(270)
    expect(jlcpcbLandTurn(jlc(recorded("C8734")), ours("lqfp48"))?.turn).toBe(270)
    expect(jlcpcbLandTurn(jlc(recorded("C24112")), ours("qfn24"))?.turn).toBe(270)
  })

  it("tells apart two parts of one package that JLCPCB draws half a turn apart", () => {
    expect(jlcpcbLandTurn(jlc(KT0603R), ours("0603"))?.turn).toBe(180)
    expect(jlcpcbLandTurn(jlc(LED19217), ours("0603"))?.turn).toBe(0)
  })

  it("finds none for another package or pads numbered otherwise", () => {
    expect(jlcpcbLandTurn(jlc(recorded("C18164403")), ours("sot23"))).toBeNull()
    // The same SOT-23 with pins 1 and 2 swapped: no turn puts it on KiCad's.
    expect(jlcpcbLandTurn(jlc(land([["2", 1.2351, -0.95], ["1", 1.2351, 0.95], ["3", -1.2351, 0]])), ours("sot23"))).toBeNull()
  })

  it("has a usual turn for the packages JLCPCB draws alike, and none for those it doesn't", () => {
    expect(packageTurn("Package_TO_SOT_SMD:SOT-23")).toBe(180)
    expect(packageTurn("sot23")).toBe(180)
    expect(packageTurn("SOT-23-6")).toBe(270)
    expect(packageTurn("sot223")).toBe(180)
    expect(packageTurn("Package_SO:SOIC-8_3.9x4.9mm_P1.27mm")).toBe(270)
    expect(packageTurn("soic8")).toBe(270)
    expect(packageTurn("Package_QFP:LQFP-48_7x7mm_P0.5mm")).toBe(270)
    expect(packageTurn("Package_DFN_QFN:QFN-24-1EP_4x4mm_P0.5mm")).toBeNull()
    expect(packageTurn("D_SOD-123")).toBeNull()
    expect(packageTurn("LED_0603_1608Metric")).toBeNull()
  })
})

function board(): Project {
  let p = createProject("Jlc Board")
  p = addComponent(p, "resistor", { ref: "R1", footprint: "0603", props: { resistance: "10k" }, pcb: { x: 10, y: 5, placed: true, rot: 90 } }).project
  p = addComponent(p, "resistor", { ref: "R2", footprint: "0603", props: { resistance: "10k" }, pcb: { x: 14, y: 5, placed: true } }).project
  p = addComponent(p, "led", { ref: "D1", footprint: "0603", props: { lcsc: "C2286" }, pcb: { x: 0, y: 0, placed: true } }).project
  p = addComponent(p, "led", { ref: "D2", footprint: "0603", pcb: { x: 0, y: 3, placed: true } }).project
  p = addComponent(p, "npn", { ref: "Q1", props: { LCSC: "C5446" }, pcb: { x: 20, y: 10, placed: true, rot: 90 } }).project
  p = addComponent(p, "npn", { ref: "Q2", props: { LCSC: "C5446" }, pcb: { x: 25, y: 10, placed: true, rot: 90, side: "bottom" } }).project
  p = addComponent(p, "npn", { ref: "Q3", pcb: { x: 30, y: 10, placed: true } }).project
  p = addComponent(p, "ground", {}).project
  return p
}

describe("the BOM and the CPL", () => {
  it("turns each part as JLCPCB's footprint of its LCSC part is drawn, and by its package when it has none", () => {
    const order = jlcpcbOrder(board(), new Map([["C2286", KT0603R], ["C5446", XC6206]]))
    const at = (ref: string) => order.placements.find((p) => p.ref === ref)!
    expect(order.placements.map((p) => p.ref)).toEqual(["D1", "D2", "Q1", "Q2", "Q3", "R1", "R2"])
    // Read off JLCPCB's own footprint: the LED a half turn, the SOT-23 a half turn on from its own 90.
    expect(at("D1")).toMatchObject({ rotation: 180, basis: "matched", side: "top", lcsc: "C2286" })
    expect(at("Q1")).toMatchObject({ rotation: 270, basis: "matched", check: false })
    // On the bottom, as seen from the part's side: the other way round.
    expect(at("Q2")).toMatchObject({ rotation: 90, basis: "matched", side: "bottom", check: false })
    // No number: SOT-23's usual turn, to be checked; an LED with nothing to go on, to be checked; a resistor, whichever way.
    expect(at("Q3")).toMatchObject({ rotation: 180, basis: "package", check: true, lcsc: null })
    expect(at("D2")).toMatchObject({ rotation: 0, basis: "drawn", check: true })
    expect(at("R1")).toMatchObject({ rotation: 90, basis: "drawn", check: false })
    // A two-pad part matched by number is still checked: a supplier's pin 1 of an LED is not always the same pin as the part's.
    expect(at("D1").check).toBe(true)
    // JLCPCB places its footprint's origin: for the SOT-23, a hair off the land's, turned with the part.
    expect(Math.hypot(at("Q1").x - 20, at("Q1").y - 10)).toBeLessThan(0.1)
  })

  it("writes JLCPCB's columns: one BOM line per part it buys, and every part's place in mm", () => {
    const order = jlcpcbOrder(board())
    expect(jlcpcbBomCsv(order).split("\n")).toEqual([
      "Comment,Designator,Footprint,LCSC Part #",
      "red,D1,0603,C2286",
      "red,D2,0603,",
      "MMBT3904,\"Q1, Q2\",SOT-23,C5446",
      "MMBT3904,Q3,SOT-23,",
      "10k,\"R1, R2\",0603,",
      "",
    ])
    const cpl = jlcpcbCplCsv(order).split("\n")
    expect(cpl[0]).toBe("Designator,Mid X,Mid Y,Layer,Rotation")
    expect(cpl).toContain("R1,10.0000mm,5.0000mm,Top,90")
    expect(cpl.find((l) => l.startsWith("Q2,"))).toMatch(/^Q2,25\.0000mm,10\.0000mm,Bottom,90$/)
  })

  it("places a through-hole part with nothing to go on at its pads' middle, as JLCPCB draws its own", () => {
    let p = createProject("Th")
    p = addComponent(p, "header_1x4", { ref: "J1", pcb: { x: 0, y: 0, placed: true } }).project
    const pads = pcbPads(p.components[0])
    const xs = pads.map((q) => q.x)
    const ys = pads.map((q) => q.y)
    const [j1] = jlcpcbOrder(p).placements
    expect(j1.x).toBeCloseTo((Math.min(...xs) + Math.max(...xs)) / 2, 4)
    expect(j1.y).toBeCloseTo((Math.min(...ys) + Math.max(...ys)) / 2, 4)
    // Named as a catalogue names it, for JLCPCB's BOM matching.
    expect(jlcpcbBomCsv(jlcpcbOrder(p))).toContain(",J1,Header 1x4 P2.54mm,")
  })

  it("leaves out what isn't assembled: a part marked do not populate, out of the BOM or off the board", () => {
    const p = board()
    p.components = p.components.map((c) => (c.ref === "R2" ? { ...c, flags: { dnp: true } } : c.ref === "D2" ? { ...c, flags: { excludeFromBom: true } } : c))
    expect(jlcpcbOrder(p).placements.map((x) => x.ref)).toEqual(["D1", "Q1", "Q2", "Q3", "R1"])
  })
})

describe("a part built from JLCPCB's own record", () => {
  it("sits on JLCPCB's footprint, so its rotation is its own and nothing is looked up for it", async () => {
    const source = recordedSource()
    const start = createProject("Reg", "")
    const made = await executeTool(start, () => start, "create_part", { lcsc: "C6186", category: "Power" }, { parts: source })
    expect(made.isError, made.result).toBe(false)
    const spec = made.project.parts!.at(-1)!
    registerProjectParts(made.project)
    const p = addComponent(made.project, spec.id, { ref: "U1", pcb: { x: 3, y: 4, placed: true, rot: 90 } }).project
    expect(jlcpcbLandsWanted(p)).toEqual([])
    const [u1] = jlcpcbOrder(p).placements
    expect(u1).toMatchObject({ ref: "U1", x: 3, y: 4, rotation: 90, basis: "jlc", lcsc: "C6186", check: false })
    expect(jlcpcbBomCsv(jlcpcbOrder(p))).toMatch(/,U1,.*,C6186\n$/)
  })
})

describe("the download", () => {
  it("looks up only the numbers whose part doesn't sit on JLCPCB's footprint, and leaves out one that fails", async () => {
    const asked: string[] = []
    // R1's number isn't looked up: a resistor reads the same either way round.
    const p = board()
    p.components = p.components.map((c) => (c.ref === "R1" ? { ...c, props: { ...c.props, lcsc: "C25804" } } : c))
    const lands = await lookUpJlcpcbLands(p, async (lcsc) => {
      asked.push(lcsc)
      if (lcsc === "C2286") throw new Error("The supplier lookup failed.")
      return { lcsc, mpn: "XC6206", manufacturer: null, package: null, description: null, datasheet: null, land: XC6206 as never, model3d: null, attribution: "" }
    })
    expect(asked.sort()).toEqual(["C2286", "C5446"])
    expect(lands.get("C2286")).toBeNull()
    expect(lands.get("C5446")?.pads).toHaveLength(3)
  })

  it("is the Gerbers as a zip of their own, the BOM, the CPL and how to order, with the board's settings and what to check", async () => {
    const p = board()
    const { files, order } = await jlcpcbFiles(p, new Map([["C5446", XC6206]]))
    expect(Object.keys(files)).toEqual(["jlc-board-gerbers.zip", "jlc-board-bom.csv", "jlc-board-cpl.csv", "how-to-order.txt"])
    const gerbers = await JSZip.loadAsync(files["jlc-board-gerbers.zip"])
    const names = Object.keys(gerbers.files)
    expect(names).toContain("jlc-board-F_Cu.gtl")
    expect(names).toContain("jlc-board-Edge_Cuts.gm1")
    expect(names).toContain("jlc-board-PTH.drl")
    // Only what JLCPCB's Gerber upload reads: no CSV, no notes.
    expect(names.every((n) => /\.(g[a-z0-9]+|drl)$/i.test(n))).toBe(true)
    const how = files["how-to-order.txt"] as string
    expect(how).toMatch(/add jlc-board-gerbers\.zip as the Gerber file/)
    expect(how).toMatch(/Thickness: 1\.6 mm/)
    expect(how).toMatch(/Surface finish: Lead-free HASL/)
    expect(how).toMatch(/parts on both sides/)
    expect(how).toMatch(/Parts to assemble: 7, 6 on the top and 1 on the bottom\. With an LCSC part number: 3\./)
    expect(how).toMatch(/D2, Q3, R1 and R2 have no LCSC part number/)
    expect(how).toMatch(/above all D1, D2 and Q3/)
    expect(order.placements).toHaveLength(7)
  })

  it("is one zip of them, read back", async () => {
    const { bytes, contents } = await jlcpcbZip(board())
    const zip = await JSZip.loadAsync(bytes)
    expect(Object.keys(zip.files).sort()).toEqual([...contents].sort())
    expect(await zip.file("jlc-board-cpl.csv")!.async("string")).toMatch(/^Designator,Mid X,Mid Y,Layer,Rotation\n/)
  })

  it("orders bare boards when nothing is assembled", async () => {
    const { files } = await jlcpcbFiles(createProject("Bare"))
    expect(files["how-to-order.txt"]).toMatch(/no parts to assemble/)
    expect(files["bare-bom.csv"]).toBe("Comment,Designator,Footprint,LCSC Part #\n")
  })
})
