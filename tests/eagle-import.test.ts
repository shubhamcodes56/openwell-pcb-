import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { computeConnectivity, pinKey } from "../src/model/connectivity"
import { convertEagle } from "../src/model/eagle"
import { ForeignReadError, type ConvertedDesign, type ForeignInput } from "../src/model/foreign/types"
import { pcbPads } from "../src/model/instances"
import { importKicadBoard } from "../src/model/kicad/board/import"
import { readKicadBoard } from "../src/model/kicad/board/read"
import { importKicadProject, pickProjectFiles } from "../src/model/kicad/project/import"
import { importKicadSchematic } from "../src/model/kicad/schematic/import"

// The EAGLE converter, through the production path: its KiCad files must import with the KiCad importer's default extensions, as the
// import screen runs it. `tests/eagle/blinky.brd` and `.sch` are written by hand for this: through-hole and surface-mount parts, a part
// turned a quarter turn, a half turn and three quarters, one mirrored onto the bottom, tracks, an arc track, vias, a ground polygon, keepouts,
// a rounded outline and a hole; and a schematic of two sheets whose nets join by name, with supply symbols, a mirrored and turned unit,
// and a supply gate EAGLE never placed.

const fixture = (name: string) => ({ path: name, bytes: new Uint8Array(readFileSync(join(__dirname, "eagle", name))) })
const both = (): ForeignInput => ({ board: fixture("blinky.brd"), schematics: [fixture("blinky.sch")], project: null })

const asFiles = (c: ConvertedDesign) => [c.board!, ...c.schematics, ...(c.project ? [c.project] : [])].map((f) => ({ path: f.path, data: f.text }))

describe("an EAGLE board and its schematic", () => {
  const converted = convertEagle(both())

  it("says what wrote it and names the files after the design", () => {
    expect(converted.generator).toBe("EAGLE 9.6.2")
    expect(converted.board?.path).toBe("blinky.kicad_pcb")
    // two sheets: a root that holds a sheet symbol for each, and a file for each
    expect(converted.schematics.map((f) => f.path)).toEqual(["blinky.kicad_sch", "blinky_1.kicad_sch", "blinky_2.kicad_sch"])
  })

  it("writes the same files every time", () => {
    const again = convertEagle(both())
    expect(again.board?.text).toBe(converted.board?.text)
    expect(again.schematics.map((f) => f.text)).toEqual(converted.schematics.map((f) => f.text))
  })

  it("imports the board alone, every pad where EAGLE has it", () => {
    const r = importKicadBoard(new TextEncoder().encode(converted.board!.text), { name: "blinky" })
    expect(r.status, r.status === "refused" ? r.message : "").toBe("imported")
    if (r.status !== "imported") return
    const pad = (ref: string, n: string) => {
      const c = r.project.components.find((x) => x.ref === ref)!
      const p = pcbPads(c).find((q) => q.padNumber === n)!
      return [Number(p.x.toFixed(4)), Number(p.y.toFixed(4))]
    }
    // EAGLE's own places (y up, as the editor has them)
    expect(pad("J1", "1")).toEqual([10, 17.46]) // R90
    expect(pad("J1", "3")).toEqual([10, 22.54])
    expect(pad("R1", "1")).toEqual([19.2, 25])
    expect(pad("R2", "1")).toEqual([20.8, 15]) // R180
    expect(pad("LED1", "A")).toEqual([30, 26.27]) // R270
    expect(pad("LED1", "C")).toEqual([30, 23.73])
    // MR90: turned, then mirrored onto the bottom
    expect(pad("U1", "1")).toEqual([28.9, 14.05])
    expect(pad("U1", "2")).toEqual([28.9, 15.95])
    expect(pad("U1", "3")).toEqual([31.1, 15.95])
    expect(pad("U1", "4")).toEqual([31.1, 14.05])
    const side = (ref: string) => r.project.components.find((x) => x.ref === ref)!.pcb.side
    expect(side("U1")).toBe("bottom")
    expect(side("R1")).toBe("top")
    // the design rules' ring round a drill with no size of its own, and EAGLE's long pad twice as long
    const led = pcbPads(r.project.components.find((x) => x.ref === "LED1")!)
    expect(led.find((p) => p.padNumber === "A")!.width).toBeCloseTo(0.8 + 2 * 0.254, 6)
    expect(led.find((p) => p.padNumber === "C")!.width).toBeCloseTo(2 * (0.8 + 2 * 0.254), 6)
    // the hole drawn on the board is a part of one unplated pad
    expect(r.project.components.some((c) => pcbPads(c).some((p) => p.plated === false && Math.abs(p.x - 5) < 1e-6 && Math.abs(p.y - 5) < 1e-6))).toBe(true)
    // the tracks, the arc, both vias and the polygon as a zone on its net
    expect(r.project.vias.length).toBe(2)
    expect(r.project.zones.some((z) => z.keepout)).toBe(true)
    expect(r.project.board.outline).toBeDefined()
  })

  it("puts every pad on its signal's net", () => {
    const board = readKicadBoard(converted.board!.text).board
    const net = (ref: string, pad: string) => board.footprints.find((f) => f.ref === ref)!.pads.find((p) => p.number === pad)!.netRaw
    expect(net("J1", "1")).toBe("VCC")
    expect(net("U1", "4")).toBe("VCC")
    expect(net("U1", "3")).toBe("GND")
    expect(net("LED1", "A")).toBe("N$1")
    expect(net("U1", "1")).toBe("SIG")
    expect(net("U1", "2")).toBe("OUT")
    expect(board.arcTracks.length).toBe(1)
    // the ground polygon, whose corners run clockwise, is a zone grown by half its pen width
    const ground = board.zones.filter((z) => z.netRaw === "GND")
    expect(ground.length).toBe(1)
    const xs = ground[0].polygon.map((p) => p.x)
    expect(Math.min(...xs)).toBeCloseTo(1 - 0.15, 3)
    expect(Math.max(...xs)).toBeCloseTo(39 + 0.15, 3)
    // the keepout drawn in U1's package is U1's own zone, about the package's origin however U1 is placed
    const u1 = board.footprints.find((f) => f.ref === "U1")!
    expect(u1.zones.length).toBe(1)
    const c = u1.zones[0].polygon.reduce((a, p) => ({ x: a.x + p.x / u1.zones[0].polygon.length, y: a.y + p.y / u1.zones[0].polygon.length }), { x: 0, y: 0 })
    expect(Math.hypot(c.x, c.y)).toBeLessThan(0.05)
  })

  it("imports the board with its schematic, every footprint linked to its symbol and the nets the same on both", () => {
    const r = importKicadProject(asFiles(converted), { name: "blinky" })
    expect(r.status, r.status === "refused" ? r.message : "").toBe("imported")
    if (r.status !== "imported") return
    expect(r.differences).toEqual([])
    const linked = r.link!.links.filter((l) => l.record)
    expect(new Set(linked.map((l) => l.ref))).toEqual(new Set(["J1", "R1", "R2", "LED1", "U1"]))
    // linked by the path each footprint names, not only by reference
    expect(linked.every((l) => l.how === "path")).toBe(true)
    // U1's other gate is a unit of the part on the board, not a part missing from it
    expect(r.report.entries.filter((e) => e.code === "symbol-without-footprint")).toEqual([])
    // the schematic's nets, by part and pin
    const { nets, pinNet } = computeConnectivity(r.project)
    const name = (ref: string, pin: string) => {
      for (const c of r.project.components.filter((x) => x.ref === ref)) {
        const id = pinNet.get(pinKey(c.id, pin))
        if (id) return nets.find((n) => n.id === id)?.name ?? null
      }
      return null
    }
    // across both sheets by its global labels
    expect(name("J1", "3")).toBe("SIG")
    expect(name("R2", "1")).toBe("SIG")
    expect(name("U1", "1")).toBe("SIG")
    // supply symbols on both sheets
    expect(name("J1", "1")).toBe("VCC")
    expect(name("R2", "2")).toBe("VCC")
    expect(name("LED1", "C")).toBe("GND")
    // the supply gate EAGLE never placed joins its nets by name
    expect(name("U1", "3")).toBe("GND")
    expect(name("U1", "4")).toBe("VCC")
    // a lone net the user named keeps its name
    expect(name("U1", "2")).toBe("OUT")
  })

  it("carries the design rules and net classes in the project file", () => {
    expect(converted.project?.path).toBe("blinky.kicad_pro")
    const r = importKicadProject(asFiles(converted), { name: "blinky" })
    expect(r.status, r.status === "refused" ? r.message : "").toBe("imported")
    if (r.status !== "imported") return
    const rules = r.project.rules
    // the smallest of EAGLE's copper distances (8 mil wires, 6 mil between SMD pads)
    expect(rules.clearance).toBeCloseTo(0.1524, 6)
    expect(rules.minClearance).toBeCloseTo(0.1524, 6)
    expect(rules.minTraceWidth).toBeCloseTo(0.1524, 6)
    expect(rules.traceWidth).toBeCloseTo(0.1524, 6)
    expect(rules.minDrill).toBeCloseTo(0.3, 6)
    expect(rules.viaDrill).toBeCloseTo(0.3, 6)
    // the via's ring is the design rules' least ring (8 mil), as EAGLE sizes a via
    expect(rules.viaDiameter).toBeCloseTo(0.3 + 2 * 0.2032, 6)
    expect(rules.minViaDiameter).toBeCloseTo(0.3 + 2 * 0.2032, 6)
    expect(rules.minAnnularRing).toBeCloseTo(0.2032, 6)
    expect(rules.holeClearance).toBeCloseTo(0.2032, 6)
    expect(rules.edgeClearance).toBeCloseTo(0.3, 6)
    const power = rules.netClasses?.find((c) => c.name === "power")
    expect(power).toMatchObject({ nets: ["VCC"] })
    expect(power?.clearance).toBeCloseTo(0.3, 6)
    expect(power?.traceWidth).toBeCloseTo(0.4064, 6)
    expect(power?.viaDrill).toBeCloseTo(0.4, 6)
    // nothing in the file is a setting the project cannot hold
    expect(r.report.entries.filter((e) => e.code === "rules-not-brought" || e.severity === "refused")).toEqual([])
    // the same through the board alone with its project file
    const alone = importKicadProject([converted.board!, converted.project!].map((f) => ({ path: f.path, data: f.text })), { name: "blinky" })
    expect(alone.status).toBe("imported")
    if (alone.status === "imported") expect(alone.project.rules.netClasses?.find((c) => c.name === "power")?.nets).toEqual(["VCC"])
  })

  it("imports the schematic alone", () => {
    const sch = convertEagle({ board: null, schematics: [fixture("blinky.sch")], project: null })
    expect(sch.board).toBeNull()
    const picked = pickProjectFiles(sch.schematics.map((f) => ({ path: f.path, data: f.text })))
    expect(picked.root?.path).toBe("blinky.kicad_sch")
    const r = importKicadSchematic({ files: picked.sheets, root: picked.root!.path }, { name: "blinky" })
    expect(r.status, r.status === "refused" ? r.message : "").toBe("imported")
  })

  it("says what did not come across, in the user's terms", () => {
    const objects = converted.notes.map((n) => n.object)
    expect(objects).toContain("1 drawing frame")
    expect(objects).toContain("1 unit EAGLE did not place")
    expect(objects).toContain("the design rules' distances")
    // the user gave EAGLE files and never sees the KiCad ones
    const all = [converted, convertEagle({ board: null, schematics: [fixture("blinky.sch")], project: null }), convertEagle({ board: fixture("blinky.brd"), schematics: [], project: null })].flatMap((c) => c.notes)
    expect(all.length).toBeGreaterThan(3)
    for (const n of all) {
      expect(n.object + n.why, n.object).not.toMatch(/kicad/i)
      expect(n.object + n.why, n.object).not.toMatch(/\u2014/)
    }
  })
})

describe("an EAGLE design's current assembly variant", () => {
  it("leaves out a part the variant does not fit, and takes its value, from the schematic as from the board", () => {
    const text = (f: string) => new TextDecoder().decode(fixture(f).bytes)
    const brd = text("blinky.brd")
      .replace("<variantdefs>\n</variantdefs>", '<variantdefs>\n<variantdef name="lite" current="yes"/>\n</variantdefs>')
      .replace('<element name="R2" library="demo" package="R0603" value="4.7k"', '<element name="R2" library="demo" package="R0603" value="10k" populate="no"')
    const sch = text("blinky.sch")
      .replace("<variantdefs>\n</variantdefs>", '<variantdefs>\n<variantdef name="lite" current="yes"/>\n</variantdefs>')
      .replace('<part name="R2" library="demo" deviceset="RESISTOR" device="0603" value="4.7k"/>', '<part name="R2" library="demo" deviceset="RESISTOR" device="0603" value="4.7k">\n<variant name="lite" populate="no" value="10k"/>\n</part>')
    const encode = (t: string) => new TextEncoder().encode(t)
    const c = convertEagle({ board: { path: "blinky.brd", bytes: encode(brd) }, schematics: [{ path: "blinky.sch", bytes: encode(sch) }], project: null })
    const r = importKicadProject(asFiles(c), { name: "blinky" })
    expect(r.status, r.status === "refused" ? r.message : "").toBe("imported")
    if (r.status !== "imported") return
    const r2 = r.project.components.find((x) => x.ref === "R2")!
    expect(r2.flags?.dnp).toBe(true)
    expect(r2.props.value).toBe("10k")
    expect(r.project.components.find((x) => x.ref === "R1")!.flags?.dnp).toBeFalsy()
  })
})

describe("an EAGLE board's classes and keepouts", () => {
  const blinky = new TextDecoder().decode(fixture("blinky.brd").bytes)

  it("leaves out a stub of the outline shorter than its line, which would leave the outline open", () => {
    // a corner of the outline with a 0.127 mm stub drawn with a 0.2 mm line, as SparkFun's RTK Express has one
    const text = blinky.replace('<wire x1="0" y1="30" x2="0" y2="0" width="0" layer="20"/>', '<wire x1="0" y1="30" x2="0" y2="0" width="0.2032" layer="20"/>\n<wire x1="0" y1="30" x2="0" y2="30.127" width="0.2032" layer="20"/>')
    const c = convertEagle({ board: { path: "spur.brd", bytes: new TextEncoder().encode(text) }, schematics: [], project: null })
    const r = importKicadBoard(c.board!.text, { name: "spur" })
    expect(r.status, r.status === "refused" ? r.message : "").toBe("imported")
    if (r.status !== "imported") return
    expect(r.report.entries.filter((e) => /^outline-(open|gap)$/.test(e.code))).toEqual([])
    expect(c.notes.find((n) => /stub of the board outline/.test(n.object))?.object).toBe("1 stub of the board outline")
  })

  it("fills EAGLE's own placeholders on the board: the drawing's name, and no date it cannot know", () => {
    const text = blinky.replace('<text x="38" y="2" size="1.27" layer="22" rot="MR0">REV A</text>', '<text x="38" y="2" size="1.27" layer="22" rot="MR0">REV A</text>\n<text x="5" y="5" size="1" layer="21">&gt;DRAWING_NAME</text>\n<text x="5" y="8" size="1" layer="21">&gt;LAST_DATE_TIME</text>')
    const c = convertEagle({ board: { path: "boards/blinky.brd", bytes: new TextEncoder().encode(text) }, schematics: [], project: null })
    expect(c.board!.text).toMatch(/\(gr_text "blinky"/)
    expect(c.board!.text).not.toMatch(/DRAWING_NAME|LAST_DATE_TIME/)
    expect(c.notes.find((n) => /date EAGLE fills in/.test(n.object))?.object).toBe("1 text showing a date EAGLE fills in (>LAST_DATE_TIME)")
  })

  it("keeps a class's clearance to the default class that class's own, not every net's", () => {
    const text = blinky.replace('<clearance class="1" value="0.3"/>', '<clearance class="0" value="2"/>\n<clearance class="1" value="0.3"/>')
    const c = convertEagle({ board: { path: "hv.brd", bytes: new TextEncoder().encode(text) }, schematics: [], project: null })
    const r = importKicadProject(asFiles(c), { name: "hv" })
    expect(r.status, r.status === "refused" ? r.message : "").toBe("imported")
    if (r.status !== "imported") return
    expect(r.project.rules.clearance).toBeCloseTo(0.1524, 6)
    expect(r.project.rules.netClasses?.find((x) => x.name === "power")?.clearance).toBeCloseTo(2, 6)
  })

  it("opens the mask over the vias EAGLE leaves open, and covers the rest", () => {
    const vias = (text: string) => {
      const r = importKicadBoard(new TextEncoder().encode(convertEagle({ board: { path: "v.brd", bytes: new TextEncoder().encode(text) }, schematics: [], project: null }).board!.text))
      if (r.status !== "imported") throw new Error(r.message)
      return r.project.vias.map((v) => v.tent ?? null)
    }
    // the fixture's limit is above its 0.4 mm drills: every via covered
    expect(vias(blinky)).toEqual([null, null])
    // EAGLE's own default, 0: every via open
    expect(vias(blinky.replace('<param name="mlMinStopFrame"', '<param name="mlViaStopLimit" value="0mil"/>\n<param name="mlMinStopFrame"'))).toEqual([
      { front: false, back: false },
      { front: false, back: false },
    ])
    // a via marked to always have an opening has one under any limit
    expect(vias(blinky.replace('<via x="35" y="10" extent="1-16" drill="0.4" diameter="0.8"/>', '<via x="35" y="10" extent="1-16" drill="0.4" diameter="0.8" alwaysstop="yes"/>'))).toEqual([null, { front: false, back: false }])
  })

  it("restricts only the ring of a restrict circle with a width, and the whole disc of one without", () => {
    const text = blinky.replace('<rectangle x1="34" y1="24" x2="38" y2="28" layer="41"/>', '<circle x="36" y="26" radius="5" width="0.5" layer="41"/>\n<circle x="10" y="5" radius="1" width="0" layer="41"/>')
    const c = convertEagle({ board: { path: "ring.brd", bytes: new TextEncoder().encode(text) }, schematics: [], project: null })
    const zones = readKicadBoard(c.board!.text).board.zones.filter((z) => z.keepout)
    const inside = (ring: { x: number; y: number }[], p: { x: number; y: number }) => {
      let hit = false
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const a = ring[i]
        const b = ring[j]
        if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) hit = !hit
      }
      return hit
    }
    // KiCad's frame is y down: EAGLE's (36, 26) is (36, -26), and (10, 5) is (10, -5)
    const kept = (p: { x: number; y: number }) => zones.some((z) => inside(z.polygon, p))
    expect(kept({ x: 36, y: -26 })).toBe(false)
    expect(kept({ x: 41, y: -26 })).toBe(true)
    expect(kept({ x: 10, y: -5 })).toBe(true)
  })
})

describe("an EAGLE schematic with two libraries of one name", () => {
  it("draws each part with its own library's symbol", () => {
    // A second "demo" library (the library manager's, with a URN) whose resistor has a third pin, used by R2 only; R1 keeps the local one.
    const twin = `<library name="demo" urn="urn:adsk.eagle:library:7">
<symbols><symbol name="R">
<pin name="1" x="-5.08" y="0" length="short" direction="pas"/>
<pin name="2" x="5.08" y="0" length="short" direction="pas" rot="R180"/>
<pin name="3" x="0" y="-5.08" length="short" direction="pas" rot="R90"/>
</symbol></symbols>
<devicesets><deviceset name="RESISTOR" prefix="R"><gates><gate name="G$1" symbol="R" x="0" y="0"/></gates>
<devices><device name="0603" package="R0603"><connects><connect gate="G$1" pin="1" pad="1"/><connect gate="G$1" pin="2" pad="2"/><connect gate="G$1" pin="3" pad="3"/></connects>
<technologies><technology name=""/></technologies></device></devices></deviceset></devicesets>
</library>
`
    const sch = new TextDecoder()
      .decode(fixture("blinky.sch").bytes)
      .replace("<libraries>", `<libraries>\n${twin}`)
      .replace('<part name="R2" library="demo"', '<part name="R2" library="demo" library_urn="urn:adsk.eagle:library:7"')
    const c = convertEagle({ board: null, schematics: [{ path: "blinky.sch", bytes: new TextEncoder().encode(sch) }], project: null })
    const text = c.schematics.map((f) => f.text).join("\n")
    const libIdOf = (ref: string) => {
      const at = text.indexOf(`(property "Reference" "${ref}"`)
      return [...text.slice(0, at).matchAll(/\(lib_id "([^"]+)"\)/g)].at(-1)?.[1]
    }
    const pinsOf = (id: string) => {
      // a library symbol runs to the next one, or to the end of the library's list
      const start = text.indexOf(`(symbol "${id}"`)
      const ends = [text.indexOf('\n\t\t(symbol "', start + 1), text.indexOf("\n\t)", start)].filter((i) => i > 0)
      return (text.slice(start, Math.min(...ends)).match(/\(pin /g) ?? []).length
    }
    const r1 = libIdOf("R1")!
    const r2 = libIdOf("R2")!
    expect(r1).not.toBe(r2)
    expect(pinsOf(r1)).toBe(2)
    expect(pinsOf(r2)).toBe(3)
  })

  it("names two devices whose names run together alike apart, so each part keeps its own pins", () => {
    // RESISTOR + 0603 and RESISTOR0 + 603 both run together as RESISTOR0603; R2 takes the second, which has a third pin.
    const sym = `<symbol name="R3">
<pin name="1" x="-5.08" y="0" length="short" direction="pas"/>
<pin name="2" x="5.08" y="0" length="short" direction="pas" rot="R180"/>
<pin name="3" x="0" y="-5.08" length="short" direction="pas" rot="R90"/>
</symbol>
`
    const set = `<deviceset name="RESISTOR0" prefix="R"><gates><gate name="G$1" symbol="R3" x="0" y="0"/></gates>
<devices><device name="603" package="R0603"><connects><connect gate="G$1" pin="1" pad="1"/><connect gate="G$1" pin="2" pad="2"/><connect gate="G$1" pin="3" pad="3"/></connects>
<technologies><technology name=""/></technologies></device></devices></deviceset>
`
    const sch = new TextDecoder()
      .decode(fixture("blinky.sch").bytes)
      .replace("<symbols>", `<symbols>\n${sym}`)
      .replace("<devicesets>", `<devicesets>\n${set}`)
      .replace('<part name="R2" library="demo" deviceset="RESISTOR" device="0603"', '<part name="R2" library="demo" deviceset="RESISTOR0" device="603"')
    const c = convertEagle({ board: null, schematics: [{ path: "blinky.sch", bytes: new TextEncoder().encode(sch) }], project: null })
    const text = c.schematics.map((f) => f.text).join("\n")
    const libIdOf = (ref: string) => {
      const at = text.indexOf(`(property "Reference" "${ref}"`)
      return [...text.slice(0, at).matchAll(/\(lib_id "([^"]+)"\)/g)].at(-1)?.[1]
    }
    const pinsOf = (id: string) => {
      const start = text.indexOf(`(symbol "${id}"`)
      const ends = [text.indexOf('\n\t\t(symbol "', start + 1), text.indexOf("\n\t)", start)].filter((i) => i > 0)
      return (text.slice(start, Math.min(...ends)).match(/\(pin /g) ?? []).length
    }
    const r1 = libIdOf("R1")!
    const r2 = libIdOf("R2")!
    expect(r1).not.toBe(r2)
    expect(pinsOf(r1)).toBe(2)
    expect(pinsOf(r2)).toBe(3)
  })
})

describe("an EAGLE board of four layers", () => {
  // The fixture with two inner layers, a track on each, a blind via from the top to the first and a buried one between the two.
  const text = new TextDecoder()
    .decode(fixture("blinky.brd").bytes)
    .replace('value="(1*16)"', 'value="(1*2*15*16)"')
    .replace(
      '<signal name="OUT">',
      `<signal name="INNER">
<contactref element="R2" pad="1"/>
<wire x1="5" y1="12" x2="8" y2="12" width="0.2" layer="2"/>
<wire x1="8" y1="12" x2="8" y2="9" width="0.2" layer="15"/>
<via x="5" y="12" extent="1-2" drill="0.2" diameter="0.45"/>
<via x="8" y="12" extent="2-15" drill="0.2" diameter="0.45"/>
</signal>
<signal name="OUT">`,
    )
  const c = convertEagle({ board: { path: "four.brd", bytes: new TextEncoder().encode(text) }, schematics: [], project: null })

  it("has four copper layers and keeps its blind and buried vias", () => {
    const board = readKicadBoard(c.board!.text).board
    expect(board.copper.names).toEqual(["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"])
    const r = importKicadBoard(c.board!.text)
    expect(r.status, r.status === "refused" ? r.message : "").toBe("imported")
    expect(board.vias.filter((v) => v.kind !== "through").map((v) => v.layers)).toEqual([
      ["F.Cu", "In1.Cu"],
      ["In1.Cu", "In2.Cu"],
    ])
  })
})

describe("files the EAGLE converter cannot read", () => {
  const file = (bytes: Uint8Array | string, path = "board.brd") => ({ path, bytes: typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes })
  const read = (bytes: Uint8Array | string, path?: string) => () => convertEagle({ board: file(bytes, path), schematics: [], project: null })

  it("refuses a binary EAGLE 5 board with a sentence", () => {
    expect(read(new Uint8Array([0x10, 0x00, 0x72, 0x00, 0xaa, 0x07]))).toThrow(ForeignReadError)
    expect(read(new Uint8Array([0x10, 0x00, 0x72, 0x00]))).toThrow(/EAGLE 5 or earlier/)
  })

  it("refuses KiCad's own legacy board", () => {
    expect(read("PCBNEW-BOARD Version 1 date 2012\n")).toThrow(/KiCad 4 or earlier/)
  })

  it("refuses what is not XML, XML that is not EAGLE's, and an EAGLE library", () => {
    expect(read("hello")).toThrow(/not an EAGLE file/)
    expect(read("<svg></svg>")).toThrow(/not an EAGLE one/)
    expect(read('<eagle version="9.6.2"><drawing><layers/><library/></drawing></eagle>')).toThrow(/EAGLE library/)
    expect(read('<eagle version="9.6.2"><drawing><board>')).toThrow(/could not be read/)
  })

  it("brings the board alone when the schematic cannot be read", () => {
    const c = convertEagle({ board: fixture("blinky.brd"), schematics: [file("not xml", "blinky.sch")], project: null })
    expect(c.board).not.toBeNull()
    expect(c.schematics).toEqual([])
    expect(c.notes.some((n) => n.object === "the schematic")).toBe(true)
    expect(importKicadBoard(new TextEncoder().encode(c.board!.text)).status).toBe("imported")
  })
})

describe("an EAGLE schematic's wires, joined by the net they are drawn in", () => {
  // EAGLE joins a net's wires and labels by the segment they are written in, never by where they lie: a label beside a slanted wire is its
  // segment's, a stub of one net that ends on another net's wire joins nothing, and a wire ending on the side of another of its segment
  // joins it with no junction dot.
  const blinky = new TextDecoder().decode(fixture("blinky.sch").bytes)
  const libraries = blinky.slice(blinky.indexOf("<libraries>"), blinky.indexOf("</libraries>") + "</libraries>".length)
  const layers = blinky.slice(blinky.indexOf("<layers>"), blinky.indexOf("</layers>") + "</layers>".length)
  const wire = (x1: number, y1: number, x2: number, y2: number) => `<wire x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" width="0.1524" layer="91"/>`
  const pin = (part: string, p: string) => `<pinref part="${part}" gate="G$1" pin="${p}"/>`
  const parts = ["R1", "R2", "R3", "R4"]
  const at: Record<string, [number, number]> = { R1: [0, 0], R2: [0, -20.32], R3: [40.64, 0], R4: [40.64, -20.32] }
  const sch = `<?xml version="1.0" encoding="utf-8"?>
<eagle version="9.6.2"><drawing>${layers}<schematic>${libraries}
<parts>${parts.map((p) => `<part name="${p}" library="demo" deviceset="RESISTOR" device="0603" value="1k"/>`).join("")}</parts>
<sheets><sheet><plain/><instances>${parts.map((p) => `<instance part="${p}" gate="G$1" x="${at[p][0]}" y="${at[p][1]}"/>`).join("")}</instances><busses/><nets>
<net name="A" class="0">
<segment>${wire(5.08, 0, 27.94, -15.24)}<label x="20.32" y="-12.7" size="1.778" layer="95"/>${pin("R1", "2")}</segment>
<segment>${wire(5.08, -20.32, 15.24, -20.32)}<label x="15.24" y="-20.32" size="1.778" layer="95"/>${pin("R2", "2")}</segment>
</net>
<net name="B" class="0"><segment>${wire(35.56, 0, 25.4, 0)}${wire(25.4, 0, 25.4, -10.16)}${pin("R3", "1")}</segment></net>
<net name="C" class="0"><segment>${wire(35.56, -20.32, 25.4, -20.32)}${wire(25.4, -20.32, 25.4, -10.16)}${pin("R4", "1")}</segment></net>
<net name="D" class="0"><segment>${wire(45.72, 0, 60.96, 0)}${wire(50.8, 0, 50.8, -20.32)}${wire(50.8, -20.32, 45.72, -20.32)}${pin("R3", "2")}${pin("R4", "2")}</segment></net>
</nets></sheet></sheets></schematic></drawing></eagle>`
  const c = convertEagle({ board: null, schematics: [{ path: "wires.sch", bytes: new TextEncoder().encode(sch) }], project: null })
  const picked = pickProjectFiles(c.schematics.map((f) => ({ path: f.path, data: f.text })))
  const r = importKicadSchematic({ files: picked.sheets, root: picked.root!.path }, { name: "wires" })
  if (r.status !== "imported") throw new Error(r.message)
  const conn = computeConnectivity(r.project)
  const net = (ref: string, p: string) => conn.pinNet.get(pinKey(r.project.components.find((x) => x.ref === ref)!.id, p))

  it("joins a label drawn beside a slanted wire to that wire's net", () => {
    expect(net("R1", "2")).toBeDefined()
    expect(net("R1", "2")).toBe(net("R2", "2"))
  })

  it("keeps apart two nets whose wires touch, and says so", () => {
    expect(net("R3", "1")).not.toBe(net("R4", "1"))
    expect(c.notes.find((n) => /ending on another net's wire/.test(n.object))?.object).toBe("2 wires ending on another net's wire")
  })

  it("says where two nets' wires end at one point, which joins them", () => {
    const meet = sch.slice(0, sch.indexOf("<nets>") + "<nets>".length) +
      `<net name="A" class="0"><segment>${wire(5.08, 0, 20.32, -10.16)}${wire(20.32, -10.16, 35.56, 0)}${pin("R1", "2")}${pin("R3", "1")}</segment></net>` +
      `<net name="B" class="0"><segment>${wire(5.08, -20.32, 20.32, -10.16)}${wire(20.32, -10.16, 35.56, -20.32)}${pin("R2", "2")}${pin("R4", "1")}</segment></net>` +
      "</nets></sheet></sheets></schematic></drawing></eagle>"
    const out = convertEagle({ board: null, schematics: [{ path: "meet.sch", bytes: new TextEncoder().encode(meet) }], project: null })
    expect(out.notes.find((n) => /different nets end together/.test(n.object))?.object).toBe("1 point where wires of different nets end together (A, B)")
    expect(c.notes.find((n) => /different nets end together/.test(n.object))).toBeUndefined()
  })

  it("draws the junction where a wire ends on the side of another of its net, so the sheet joins as EAGLE's does", () => {
    expect(net("R3", "2")).toBeDefined()
    expect(net("R3", "2")).toBe(net("R4", "2"))
    expect(r.report.entries.filter((e) => e.code === "kicad-join-rules")).toEqual([])
  })
})
