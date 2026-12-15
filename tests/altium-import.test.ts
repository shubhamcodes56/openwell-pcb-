import CFB from "cfb"
import { describe, expect, it } from "vitest"
import { altiumFiles } from "../src/export/altium"
import { writeCfb } from "../src/export/altium/cfb"
import { Bytes, propRecord, props } from "../src/export/altium/records"
import { charCodeText } from "../src/model/altium/records"
import { convertAltium } from "../src/model/altium"
import { CfbError, readCfb } from "../src/model/altium/cfb"
import { readPcbDoc } from "../src/model/altium/pcbDoc"
import { kicadReference, overbar } from "../src/model/altium/text"
import { computeConnectivity } from "../src/model/connectivity"
import { ForeignReadError, type ForeignFile } from "../src/model/foreign/types"
import { pcbPads } from "../src/model/instances"
import { importKicadBoard } from "../src/model/kicad/board/import"
import { importKicadProject, pickProjectFiles } from "../src/model/kicad/project/import"
import { importKicadSchematic } from "../src/model/kicad/schematic/import"
import { readKicadBoard } from "../src/model/kicad/board/read"
import { onBoard } from "../src/model/partFlags"
import { analyzePcb } from "../src/model/pcb"
import { resolvedComponents, withRuleAreaFlags } from "../src/model/ruleAreas"
import { copperCount } from "../src/model/stack"
import type { Project } from "../src/model/types"
import { built } from "./built"

// The Altium importer (`model/altium/`), held to the in-house exporter: every shipped example written as an Altium project (`altiumFiles`),
// converted to KiCad files and imported through the production path, comes back with the same parts in the same places, every pad where it
// was and on the same net (named nets keep their names), and the schematic with the same pins on the same nets. `altium-import-corpus.test.ts`
// runs real Altium files when a corpus is given.

const EXAMPLES = ["blinker", "regulator", "mcu", "node", "esp32-robot"]

async function converted(id: string) {
  const { files } = await altiumFiles(built(id))
  const all: ForeignFile[] = Object.entries(files).map(([path, b]) => ({ path, bytes: typeof b === "string" ? new TextEncoder().encode(b) : b }))
  const input = { board: all.find((f) => f.path.endsWith(".PcbDoc"))!, schematics: all.filter((f) => f.path.endsWith(".SchDoc")), project: all.find((f) => f.path.endsWith(".PrjPcb"))! }
  return { input, out: convertAltium(input) }
}

/** The converted files as the project import takes them: the board, its project file of rules, the schematic sheets. */
const kicadFiles = (out: ReturnType<typeof convertAltium>) => [
  { path: out.board!.path, data: out.board!.text },
  ...(out.project ? [{ path: out.project.path, data: out.project.text }] : []),
  ...out.schematics.map((s) => ({ path: s.path, data: s.text })),
]

/** Each pad of the source's placed parts: its world place, number and the name of its net (the export's: the label's, or `NetR1_2`). */
function sourcePads(source: Project) {
  const project = withRuleAreaFlags(source)
  const sch = computeConnectivity(project)
  const analysis = analyzePcb(project, sch)
  const names = new Map(sch.nets.map((n) => [n.id, n]))
  const netAt = new Map<string, string | null>()
  for (const it of analysis.items) if (it.kind === "pad") netAt.set(`${it.pad.componentId}|${it.pad.padNumber ?? ""}|${it.pad.x.toFixed(3)}|${it.pad.y.toFixed(3)}`, it.netId)
  const placed = resolvedComponents(project).filter((c) => c.pcb.placed && onBoard(c) && pcbPads(c).length)
  return {
    project,
    placed,
    pads: placed.flatMap((c) =>
      pcbPads(c, copperCount(project.board)).map((p) => {
        const id = netAt.get(`${c.id}|${p.padNumber ?? ""}|${p.x.toFixed(3)}|${p.y.toFixed(3)}`) ?? null
        const net = id ? names.get(id) : undefined
        return { ref: c.ref, number: p.padNumber ?? "", x: (p.hole ?? p).x, y: (p.hole ?? p).y, net: id, named: !!net?.named && !net.name.startsWith("Net"), name: net?.name ?? null }
      }),
    ),
  }
}

describe("Altium import: the shipped examples, exported and brought back", () => {
  for (const id of EXAMPLES) {
    it(`${id}: every part and pad where it was, on its net, through the project import`, async () => {
      const source = built(id)
      const { out } = await converted(id)
      expect(out.board).not.toBeNull()
      expect(out.generator).toMatch(/^Altium Designer/)
      expect(out.schematics.length).toBeGreaterThan(0)
      // Notes are in the user's terms: they gave Altium files and never see the KiCad ones.
      for (const n of out.notes) {
        expect(`${n.object} ${n.why}`).not.toMatch(/kicad/i)
        expect(`${n.object} ${n.why}`).not.toMatch(/—/)
      }

      const result = importKicadProject(kicadFiles(out), { name: id })
      if (result.status !== "imported") throw new Error(`${result.reason}: ${result.message}`)
      // The board names each net as the schematic does, so the import finds nothing to say about names; every footprint has a reference
      // of its own (a loose pad `PAD1`), and every symbol with a footprint has one on the board (a part's other units carry none).
      expect(result.differences.filter((d) => d.nameOnly)).toEqual([])
      expect(result.report.entries.filter((e) => e.code === "renamed-ref" || e.code === "symbol-without-footprint")).toEqual([])
      const back = result.project

      // Parts: every placed part of the source, by reference, on its side.
      const { placed, pads } = sourcePads(source)
      for (const c of placed) {
        const got = back.components.find((x) => x.ref === c.ref)
        expect(got, c.ref).toBeDefined()
        expect(got!.pcb.side, c.ref).toBe(c.pcb.side)
      }
      // Places: the import keeps the page's offset, the same for every part.
      const first = back.components.find((x) => x.ref === placed[0].ref)!
      const dx = first.pcb.x - placed[0].pcb.x
      const dy = first.pcb.y - placed[0].pcb.y
      for (const c of placed) {
        const got = back.components.find((x) => x.ref === c.ref)!
        expect(Math.abs(got.pcb.x - dx - c.pcb.x) < 1e-3 && Math.abs(got.pcb.y - dy - c.pcb.y) < 1e-3, `${c.ref} at its place`).toBe(true)
      }

      // Pads and nets, as the converted board has them: each pad found in place, and the source's nets the same sets of pads, named nets by name.
      const board = readKicadBoard(out.board!.text).board
      const theirs = board.footprints.flatMap((fp) => {
        const r = (fp.angle * Math.PI) / 180
        return fp.pads.map((p) => ({ ref: fp.ref, number: p.number, x: fp.at.x + p.at.x * Math.cos(r) + p.at.y * Math.sin(r), y: fp.at.y - p.at.x * Math.sin(r) + p.at.y * Math.cos(r), net: p.net }))
      })
      // KiCad's frame is y down and on a page; the source's is y up: one offset maps every pad.
      const anchor = pads.find((p) => theirs.some((t) => t.ref === p.ref && t.number === p.number))!
      const match0 = theirs.find((t) => t.ref === anchor.ref && t.number === anchor.number)!
      const ox = match0.x - anchor.x
      const oy = match0.y + anchor.y
      const byNet = new Map<string, string | null>()
      const seen = new Map<string, string>()
      for (const p of pads) {
        const t = theirs.find((q) => q.ref === p.ref && q.number === p.number && Math.abs(q.x - ox - p.x) < 1e-3 && Math.abs(oy - q.y - p.y) < 1e-3)
        expect(t, `${p.ref}.${p.number} in place`).toBeDefined()
        if (!p.net) continue
        // A local label's net has its sheet's path before its name, as KiCad's schematic names it (`/THR`), and the editor shows the label's name.
        if (p.named) expect(t!.net?.replace(/^.*\//, ""), `${p.ref}.${p.number} keeps its net's name`).toBe(p.name)
        const prior = byNet.get(p.net)
        if (prior === undefined) byNet.set(p.net, t!.net)
        else expect(t!.net, `${p.ref}.${p.number} on the net of its pins`).toBe(prior)
        if (t!.net) {
          const owner = seen.get(t!.net)
          if (owner === undefined) seen.set(t!.net, p.net)
          else expect(owner, `${t!.net} is one net of the source`).toBe(p.net)
        }
      }
      expect(back.traces.length).toBeGreaterThan(0)
      expect(back.vias.length).toBe(source.vias.length)

      // The rules: the board's clearance, track and via sizes, and each net class with its values and nets.
      const near = (a: number | undefined, b: number | undefined) => a !== undefined && b !== undefined && Math.abs(a - b) < 1e-4
      expect(near(back.rules.clearance, source.rules.clearance), `clearance ${back.rules.clearance}`).toBe(true)
      expect(near(back.rules.traceWidth, source.rules.traceWidth), `track ${back.rules.traceWidth}`).toBe(true)
      expect(near(back.rules.viaDiameter, source.rules.viaDiameter) && near(back.rules.viaDrill, source.rules.viaDrill), "via size").toBe(true)
      for (const c of source.rules.netClasses ?? []) {
        const got = back.rules.netClasses?.find((x) => x.name === c.name)
        expect(got, `net class ${c.name}`).toBeDefined()
        if (c.clearance !== undefined) expect(near(got!.clearance ?? back.rules.clearance, c.clearance), `${c.name} clearance`).toBe(true)
        if (c.traceWidth !== undefined) expect(near(got!.traceWidth ?? back.rules.traceWidth, c.traceWidth), `${c.name} track`).toBe(true)
        expect(new Set(got!.nets.map((n) => n.replace(/^.*\//, "")))).toEqual(new Set(c.nets.map((n) => n.replace(/^.*\//, ""))))
      }
    })

    it(`${id}: the schematic has every pin on the net it had`, async () => {
      const source = built(id)
      const { out } = await converted(id)
      const result = importKicadProject(kicadFiles(out), { name: id })
      if (result.status !== "imported") throw new Error(result.message)
      const pinsByNet = (p: Project) => {
        const conn = computeConnectivity(p)
        const physical = new Map(p.components.filter((c) => !c.ref.startsWith("#")).map((c) => [c.id, c.ref]))
        const out = new Map<string, string>()
        for (const [key, net] of conn.pinNet) {
          const [cid, pin] = key.split(":")
          const ref = physical.get(cid)
          if (ref && pin) out.set(`${ref}.${pin}`, net)
        }
        return out
      }
      const a = pinsByNet(source)
      const b = pinsByNet(result.project)
      const groups = (m: Map<string, string>) => {
        const g = new Map<string, Set<string>>()
        for (const [pin, net] of m) (g.get(net) ?? g.set(net, new Set()).get(net)!).add(pin)
        return g
      }
      const ga = groups(a)
      const gb = groups(b)
      // Every source net is one net of the import with the same pins (a power port's own pin aside), and every part's pins are there.
      for (const pins of ga.values()) {
        const real = [...pins].filter((p) => b.has(p))
        if (real.length < 2) continue
        const nets = new Set(real.map((p) => b.get(p)))
        expect(nets.size, [...pins].join(" ")).toBe(1)
        const theirs = [...(gb.get([...nets][0]!) ?? [])].filter((p) => a.has(p))
        expect(new Set(theirs)).toEqual(new Set(real))
      }
    })
  }

  it("imports a board alone, through the board importer and with its rules through the project import", async () => {
    const { out } = await converted("esp32-robot")
    expect(importKicadBoard(new TextEncoder().encode(out.board!.text), { name: "esp32" }).status).toBe("imported")
    const r = importKicadProject([{ path: out.board!.path, data: out.board!.text }, { path: out.project!.path, data: out.project!.text }], { name: "esp32" })
    if (r.status !== "imported") throw new Error(r.message)
    expect(r.project.rules.clearance).toBeCloseTo(built("esp32-robot").rules.clearance, 4)
  })

  it("carries the rules and net classes that differ from the editor's own, through the project file", async () => {
    const source = structuredClone(built("mcu"))
    source.rules = { ...source.rules, clearance: 0.15, traceWidth: 0.3, viaDiameter: 0.7, viaDrill: 0.35, holeClearance: 0.3, edgeClearance: 0.5, netClasses: [{ name: "Power", clearance: 0.3, traceWidth: 0.6, nets: ["5V", "GND"] }] }
    const { files } = await altiumFiles(source)
    const all: ForeignFile[] = Object.entries(files).map(([path, b]) => ({ path, bytes: typeof b === "string" ? new TextEncoder().encode(b) : b }))
    const out = convertAltium({ board: all.find((f) => f.path.endsWith(".PcbDoc"))!, schematics: all.filter((f) => f.path.endsWith(".SchDoc")), project: all.find((f) => f.path.endsWith(".PrjPcb"))! })
    const r = importKicadProject(kicadFiles(out), { name: "mcu" })
    if (r.status !== "imported") throw new Error(r.message)
    const rules = r.project.rules
    expect(rules.clearance).toBeCloseTo(0.15, 4)
    expect(rules.traceWidth).toBeCloseTo(0.3, 4)
    expect(rules.viaDiameter).toBeCloseTo(0.7, 4)
    expect(rules.viaDrill).toBeCloseTo(0.35, 4)
    expect(rules.holeClearance).toBeCloseTo(0.3, 4)
    expect(rules.edgeClearance).toBeCloseTo(0.5, 4)
    expect(rules.minClearance).toBeCloseTo(0.15, 4)
    const power = rules.netClasses?.find((c) => c.name === "Power")
    expect(power?.clearance).toBeCloseTo(0.3, 4)
    expect(power?.traceWidth).toBeCloseTo(0.6, 4)
    expect(new Set(power?.nets)).toEqual(new Set(["5V", "GND"]))
  })

  it("writes the same files for the same input", async () => {
    const a = (await converted("mcu")).out
    const b = (await converted("mcu")).out
    expect(a.board!.text).toBe(b.board!.text)
    expect(a.project!.text).toBe(b.project!.text)
    expect(a.schematics.map((s) => s.text)).toEqual(b.schematics.map((s) => s.text))
  })
})

describe("Altium import: the compound file reader", () => {
  it("reads back what the export's writer writes: nested storages, short streams in the mini stream and long ones in sectors", () => {
    const big = Uint8Array.from({ length: 10_000 }, (_, i) => (i * 7) & 0xff)
    const small = Uint8Array.from({ length: 100 }, (_, i) => i)
    const tree = { FileHeader: small, Board6: { Header: Uint8Array.of(1, 0, 0, 0), Data: big }, Pads6: { Header: Uint8Array.of(0, 0, 0, 0), Data: new Uint8Array(0) } }
    const streams = readCfb(writeCfb(tree))
    expect(streams.get("FileHeader")).toEqual(small)
    expect(streams.get("Board6/Data")).toEqual(big)
    expect(streams.get("Board6/Header")).toEqual(Uint8Array.of(1, 0, 0, 0))
    expect(streams.get("Pads6/Data")).toEqual(new Uint8Array(0))
  })

  it("reads every stream of an exported board as SheetJS's reader does", async () => {
    const { input } = await converted("blinker")
    const mine = readCfb(input.board!.bytes)
    const ref = CFB.read(Buffer.from(input.board!.bytes), { type: "buffer" })
    let n = 0
    ref.FullPaths.forEach((path, i) => {
      const e = ref.FileIndex[i]
      if (e.type !== 2) return
      n++
      expect(mine.get(path.replace(/^Root Entry\//, "")), path).toEqual(Uint8Array.from((e.content ?? []) as ArrayLike<number>))
    })
    expect(mine.size).toBe(n)
  })

  it("refuses a file that is not an Altium document, and an ASCII board with a way out", () => {
    const junk: ForeignFile = { path: "board.PcbDoc", bytes: new TextEncoder().encode("hello") }
    expect(() => convertAltium({ board: junk, schematics: [], project: null })).toThrow(ForeignReadError)
    const ascii: ForeignFile = { path: "board.PcbDoc", bytes: new TextEncoder().encode("|RECORD=Board|KIND=Protel_Advanced_PCB|\r\n") }
    expect(() => convertAltium({ board: ascii, schematics: [], project: null })).toThrow(/ASCII format.*save it as a binary/)
    const cut: ForeignFile = { path: "board.PcbDoc", bytes: Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0) }
    expect(() => convertAltium({ board: cut, schematics: [], project: null })).toThrow(ForeignReadError)
  })
})

describe("Altium import: records", () => {
  /** A board of one component and one pad record written by hand, in a compound file. */
  function boardWithPad(record: Uint8Array, sizeAndShape: Uint8Array) {
    const list = (pairs: [string, string][]) => {
      const w = new Bytes()
      propRecord(w, props(pairs))
      return w.done()
    }
    const pads = new Bytes()
    pads.u8(2)
    pads.block((w) => w.u8(2).bytes(new TextEncoder().encode("A1")))
    pads.block(() => {})
    pads.block((w) => w.u8(4).bytes(new TextEncoder().encode("|&|0")))
    pads.block(() => {})
    pads.block((w) => w.bytes(record))
    pads.block((w) => w.bytes(sizeAndShape))
    return writeCfb({
      FileHeader: Uint8Array.of(0),
      Board6: { Header: Uint8Array.of(1, 0, 0, 0), Data: list([["LAYER1NAME", "Top Layer"], ["LAYER1NEXT", "32"], ["LAYER32NAME", "Bottom Layer"], ["LAYER32PREV", "1"], ["ORIGINX", "0mil"], ["ORIGINY", "0mil"]]) },
      Nets6: { Header: Uint8Array.of(1, 0, 0, 0), Data: list([["NAME", "GND"]]) },
      Components6: { Header: Uint8Array.of(1, 0, 0, 0), Data: list([["LAYER", "TOP"], ["X", "1000mil"], ["Y", "1000mil"], ["ROTATION", "90"], ["SOURCEDESIGNATOR", "U1"], ["PATTERN", "QFN"]]) },
      Pads6: { Header: Uint8Array.of(1, 0, 0, 0), Data: pads.done() },
    })
  }

  it("reads a 202-byte pad (Altium 17 and later): place, sizes, hole, slot, rounded corners, mask and die length", () => {
    const mil = (n: number) => Math.round(n * 10000)
    const r = new Bytes()
    r.u8(74).u8(0x08 | 0x20).u8(0).u16(0).u16(0xffff).u16(0).u32(0xffffffff)
    r.i32(mil(1050)).i32(mil(980))
    r.i32(mil(60)).i32(mil(40)).i32(mil(60)).i32(mil(40)).i32(mil(60)).i32(mil(40))
    r.i32(mil(30))
    r.u8(1).u8(1).u8(1)
    r.f64(45)
    r.u8(1).u8(0).u8(0)
    r.zeros(23)
    r.i32(0).i32(mil(3))
    r.zeros(7)
    r.u8(1).u8(2)
    r.zeros(3)
    r.f64(0).u8(1).zeros(2).u8(32)
    r.zeros(40)
    r.i32(mil(12))
    while (r.length < 202) r.u8(0)
    const s = new Bytes()
    for (let i = 0; i < 29; i++) s.i32(mil(60))
    for (let i = 0; i < 29; i++) s.i32(mil(40))
    for (let i = 0; i < 29; i++) s.u8(1)
    s.u8(0).u8(2).i32(mil(50)).f64(0)
    for (let i = 0; i < 32; i++) s.i32(0)
    for (let i = 0; i < 32; i++) s.i32(0)
    s.u8(1)
    for (let i = 0; i < 32; i++) s.u8(9)
    for (let i = 0; i < 32; i++) s.u8(50)
    const pcb = readPcbDoc(readCfb(boardWithPad(r.done(), s.done())))
    expect(pcb.pads).toHaveLength(1)
    const pad = pcb.pads[0]
    expect(pad.recordLength).toBe(202)
    expect(pad.name).toBe("A1")
    expect(pad.net).toBe(0)
    expect(pad.component).toBe(0)
    expect(pad.x).toBeCloseTo(1050 * 0.0254, 5)
    expect(pad.y).toBeCloseTo(980 * 0.0254, 5)
    expect(pad.top.w).toBeCloseTo(1.524, 5)
    expect(pad.top.h).toBeCloseTo(1.016, 5)
    expect(pad.hole).toBeCloseTo(0.762, 5)
    expect(pad.rotation).toBe(45)
    expect(pad.tentTop).toBe(true)
    expect(pad.maskMode).toBe(2)
    expect(pad.maskManual).toBeCloseTo(0.0762, 5)
    expect(pad.dieLength).toBeCloseTo(12 * 0.0254, 5)
    expect(pad.holeShape).toBe(2)
    expect(pad.slotLength).toBeCloseTo(1.27, 5)
    expect(pad.top.round).toBe(50)

    // And the board writer makes it a rounded rectangle on its net, slotted, tented on top, in the part turned with it.
    const { text } = convertAltium({ board: { path: "x.PcbDoc", bytes: boardWithPad(r.done(), s.done()) }, schematics: [], project: null }).board!
    expect(text).toMatch(/\(pad "A1" thru_hole roundrect/)
    expect(text).toMatch(/\(drill oval 1\.27 0\.762\)/)
    expect(text).toMatch(/\(roundrect_rratio 0\.25\)/)
    expect(text).toMatch(/\(layers "\*\.Cu" "B\.Mask"\)/)
    expect(text).toMatch(/\(net 1 "GND"\)/)
    expect(importKicadBoard(new TextEncoder().encode(text)).status).toBe("imported")
  })

  it("reads a name Altium keeps as its characters' codes", () => {
    expect(charCodeText("71,78,68,95,76,48,49")).toBe("GND_L01")
    expect(charCodeText("112,111,119,101,114,95,112,111,117,114")).toBe("power_pour")
    expect(charCodeText("GND")).toBe("GND")
    expect(charCodeText("1,2")).toBe("1,2")
  })

  it("reads Altium's overbar and references KiCad accepts", () => {
    expect(overbar("R\\E\\S\\E\\T\\")).toBe("~{RESET}")
    expect(overbar("C\\S\\_N")).toBe("~{CS}_N")
    expect(overbar("\\RTS")).toBe("RTS")
    expect(kicadReference("12")).toBe("UNK12")
    expect(kicadReference("R3")).toBe("R3")
  })
})

describe("Altium import: schematic texts and sheet files", () => {
  /** A schematic of records written by hand, in a compound file. */
  const schDoc = (records: [string, string][][]) => {
    const w = new Bytes()
    propRecord(w, props([["HEADER", "Protel for Windows - Schematic Capture Binary File Version 5.0"], ["WEIGHT", String(records.length)]]))
    for (const r of records) propRecord(w, props(r))
    return writeCfb({ FileHeader: w.done() })
  }
  /** A one-pin part at index `first`: its designator turned a half turn, and a text inside its symbol turned a quarter turn. */
  const part = (ref: string, first: number): [string, string][][] => [
    [["RECORD", "1"], ["LIBREFERENCE", "RES"], ["CURRENTPARTID", "1"], ["PARTCOUNT", "2"], ["LOCATION.X", "100"], ["LOCATION.Y", "100"]],
    [["RECORD", "2"], ["OWNERINDEX", String(first)], ["OWNERPARTID", "1"], ["LOCATION.X", "100"], ["LOCATION.Y", "100"], ["PINLENGTH", "2"], ["DESIGNATOR", "1"], ["NAME", "A"]],
    [["RECORD", "34"], ["OWNERINDEX", String(first)], ["TEXT", ref], ["LOCATION.X", "110"], ["LOCATION.Y", "110"], ["ORIENTATION", "2"], ["JUSTIFICATION", "0"]],
    [["RECORD", "4"], ["OWNERINDEX", String(first)], ["OWNERPARTID", "1"], ["TEXT", "HELLO"], ["LOCATION.X", "105"], ["LOCATION.Y", "105"], ["ORIENTATION", "1"]],
  ]
  const top = schDoc([
    ...part("R1", 0),
    [["RECORD", "15"], ["LOCATION.X", "300"], ["LOCATION.Y", "300"], ["XSIZE", "50"], ["YSIZE", "50"]],
    [["RECORD", "32"], ["OWNERINDEX", "4"], ["TEXT", "Child"]],
    [["RECORD", "33"], ["OWNERINDEX", "4"], ["TEXT", "Sheets\\Child.SchDoc"]],
  ])
  const out = convertAltium({ board: null, schematics: [{ path: "p/Top.SchDoc", bytes: top }, { path: "p/Sheets/Child.SchDoc", bytes: schDoc(part("R2", 0)) }], project: null })
  const text = out.schematics.map((f) => f.text).join("\n")

  it("finds a sheet symbol's file by a name with a folder in it, which is no overbar", () => {
    expect(out.notes).toEqual([])
    expect(out.schematics.map((f) => f.path)).toEqual(["Top.kicad_sch", "Child.kicad_sch"])
  })

  it("turns a text inside a symbol in tenths of a degree, as KiCad reads it there", () => {
    expect(text).toMatch(/\(text "HELLO"\s+\(at [\d.-]+ [\d.-]+ 900\)/)
  })

  it("anchors a text Altium turns a half turn at its other corner, upright", () => {
    expect(text).toMatch(/\(property "Reference" "R1"\s+\(at [\d.-]+ [\d.-]+ 0\)[\s\S]*?\(justify right top\)/)
  })
})

describe("Altium import: a damaged compound file", () => {
  const good = () => writeCfb({ FileHeader: Uint8Array.of(1, 2, 3), Board6: { Data: new Uint8Array(5000) } })

  it("says a FAT list that runs on without end is damage", () => {
    const bad = good()
    const v = new DataView(bad.buffer, bad.byteOffset, bad.byteLength)
    v.setUint32(0x2c, 0xffffffff, true)
    v.setUint32(0x44, 0, true)
    v.setUint32(0x48, 0xffffffff, true)
    v.setUint32(512 + 508, 0, true)
    expect(() => readCfb(bad)).toThrow(CfbError)
  })

  it("says a stream larger than the file is damage, before making room for it", () => {
    const bad = good()
    const v = new DataView(bad.buffer, bad.byteOffset, bad.byteLength)
    // the root entry, first in the directory: its size, which is the mini stream's
    const dir = (v.getUint32(0x30, true) + 1) * 512
    v.setUint32(dir + 120, 0xfffffff0, true)
    expect(() => readCfb(bad)).toThrow(CfbError)
    expect(() => convertAltium({ board: { path: "b.PcbDoc", bytes: bad }, schematics: [], project: null })).toThrow(ForeignReadError)
  })
})

describe("Altium import: nets and sheets of a project", () => {
  const schDoc = (records: [string, string][][]) => {
    const w = new Bytes()
    propRecord(w, props([["HEADER", "Protel for Windows - Schematic Capture Binary File Version 5.0"], ["WEIGHT", String(records.length)]]))
    for (const r of records) propRecord(w, props(r))
    return writeCfb({ FileHeader: w.done() })
  }
  /** A one-pin part at index `first`, its pin wired to a net label `net` (or nothing), and the records after it. */
  const wired = (ref: string, net: string | null, kind = 0): [string, string][][] => [
    [["RECORD", "1"], ["LIBREFERENCE", "TP"], ["CURRENTPARTID", "1"], ["PARTCOUNT", "2"], ["LOCATION.X", "100"], ["LOCATION.Y", "100"], ["COMPONENTKIND", String(kind)]],
    [["RECORD", "2"], ["OWNERINDEX", "0"], ["OWNERPARTID", "1"], ["LOCATION.X", "100"], ["LOCATION.Y", "100"], ["PINLENGTH", "10"], ["DESIGNATOR", "1"], ["NAME", "A"]],
    [["RECORD", "34"], ["OWNERINDEX", "0"], ["TEXT", ref], ["LOCATION.X", "100"], ["LOCATION.Y", "120"]],
    [["RECORD", "27"], ["LOCATIONCOUNT", "2"], ["X1", "110"], ["Y1", "100"], ["X2", "130"], ["Y2", "100"]],
    ...(net ? [[["RECORD", "25"], ["TEXT", net], ["LOCATION.X", "130"], ["LOCATION.Y", "100"]] as [string, string][]] : []),
  ]
  const sheetSymbol = (index: number, x: number, name: string, file: string): [string, string][][] => [
    [["RECORD", "15"], ["LOCATION.X", String(x)], ["LOCATION.Y", "300"], ["XSIZE", "50"], ["YSIZE", "50"]],
    [["RECORD", "32"], ["OWNERINDEX", String(index)], ["TEXT", name]],
    [["RECORD", "33"], ["OWNERINDEX", String(index)], ["TEXT", file]],
  ]
  const prj = (name: string, design: string[] = []): ForeignFile => ({ path: `p/${name}.PrjPcb`, bytes: new TextEncoder().encode(["[Design]", ...design, ""].join("\r\n")) })
  /** The converted schematic imported as the import screen does, and each part's pin 1 net. */
  const imported = (out: ReturnType<typeof convertAltium>) => {
    const picked = pickProjectFiles(out.schematics.map((s) => ({ path: s.path, data: s.text })))
    const r = importKicadSchematic({ files: picked.sheets, root: picked.root!.path })
    if (r.status !== "imported") throw new Error(r.message)
    const conn = computeConnectivity(r.project)
    const net = (ref: string) => conn.pinNet.get(`${r.project.components.find((c) => c.ref === ref)!.id}:1`)
    return { r, net }
  }
  const hierarchy = (project: ForeignFile | null) =>
    convertAltium({
      board: null,
      schematics: [
        { path: "p/Top.SchDoc", bytes: schDoc([...sheetSymbol(0, 300, "A", "A.SchDoc"), ...sheetSymbol(3, 500, "B", "B.SchDoc")]) },
        { path: "p/A.SchDoc", bytes: schDoc(wired("R1", "SIG")) },
        { path: "p/B.SchDoc", bytes: schDoc(wired("R2", "SIG")) },
      ],
      project,
    })

  it("joins the local nets of one name on two sheets, as Altium's board has them, unless the project numbers local nets by sheet", () => {
    const joined = imported(hierarchy(prj("P")))
    expect(joined.net("R1")).toBeDefined()
    expect(joined.net("R1")).toBe(joined.net("R2"))
    const apart = imported(hierarchy(prj("P", ["AppendSheetNumberToLocalNets=1"])))
    expect(apart.net("R1")).not.toBe(apart.net("R2"))
  })

  it("gives the root the project's name when a sheet has it, so the root is read as the root", () => {
    const out = convertAltium({ board: null, schematics: [{ path: "p/Proj.SchDoc", bytes: schDoc(wired("R1", "SIG")) }, { path: "p/Notes.SchDoc", bytes: schDoc(wired("R2", "SIG")) }], project: prj("Proj") })
    expect(out.schematics[0].path).toBe("Proj.kicad_sch")
    const { r } = imported(out)
    expect(r.report.entries.filter((e) => e.code === "other-projects-instances")).toEqual([])
    expect(r.project.components.map((c) => c.ref).filter((ref) => /^R/.test(ref)).sort()).toEqual(["R1", "R2"])
  })

  it("cuts a loop through the top sheet below it, and keeps both sheets' parts", () => {
    const out = convertAltium({
      board: null,
      schematics: [
        { path: "p/Top.SchDoc", bytes: schDoc([...wired("R1", "SIG"), ...sheetSymbol(5, 300, "Sub", "Sub.SchDoc")]) },
        { path: "p/Sub.SchDoc", bytes: schDoc([...wired("R2", "SIG"), ...sheetSymbol(5, 300, "Top", "Top.SchDoc")]) },
      ],
      project: prj("P"),
    })
    const { r } = imported(out)
    expect(r.project.components.map((c) => c.ref).filter((ref) => /^R/.test(ref)).sort()).toEqual(["R1", "R2"])
    expect(out.notes.find((n) => /lead back to a sheet above them/.test(n.why))?.object).toBe("1 sheet symbol")
  })

  it("ends a wire at its last point when its count says more (a damaged file), keeping a point Altium wrote at 0", () => {
    const wire = [["RECORD", "27"], ["LOCATIONCOUNT", "2000000000"], ["X1", "110"], ["Y1", "100"], ["Y2", "100"]] as [string, string][]
    const out = convertAltium({ board: null, schematics: [{ path: "p/S.SchDoc", bytes: schDoc([wire]) }], project: null })
    const wires = out.schematics[0].text.match(/\(wire\s+\(pts[^)]*\)[^)]*\)/g) ?? []
    expect(wires).toHaveLength(1)
    expect(wires[0]?.match(/\(xy /g)).toHaveLength(2)
  })

  it("keeps a graphical part, or one Altium keeps out of the bill of materials, out of it", () => {
    const out = convertAltium({ board: null, schematics: [{ path: "p/S.SchDoc", bytes: schDoc(wired("LOGO1", null, 2)) }], project: null })
    expect(out.schematics[0].text).toMatch(/\(in_bom no\)/)
  })

  it("draws the junction where a bus ends on another bus's side, as Altium joins them", () => {
    const out = convertAltium({
      board: null,
      schematics: [{ path: "p/S.SchDoc", bytes: schDoc([[["RECORD", "26"], ["LOCATIONCOUNT", "2"], ["X1", "100"], ["Y1", "100"], ["X2", "300"], ["Y2", "100"]], [["RECORD", "26"], ["LOCATIONCOUNT", "2"], ["X1", "200"], ["Y1", "100"], ["X2", "200"], ["Y2", "200"]]]) }],
      project: null,
    })
    expect(out.schematics[0].text.match(/\(junction/g)).toHaveLength(1)
  })

  it("says a board in Altium's PCB 5.0 binary format is that, with the way out", () => {
    const old = writeCfb({ FileHeader: Uint8Array.of(1, 2, 3), Board: { Data: new Uint8Array(16) } })
    expect(() => convertAltium({ board: { path: "old.PcbDoc", bytes: old }, schematics: [], project: null })).toThrow(/old\.PcbDoc is saved in Altium's older PCB 5\.0 binary format.*PCB Binary Files/)
  })
})
