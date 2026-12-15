import type { PartIndexPart, SupplierPart } from "@cherryblossom/api-contract"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import JSZip from "jszip"
import { beforeAll, describe, expect, it } from "vitest"
import { downloadPolicy, KICAD_CREDIT, onePartProject, partLibrary, partLibraryFormats, partLibraryZip, PartLibraryError, safeName } from "../src/export/partLibrary"
import type { PartLibrary, PartLibrarySource, PieceOrigin } from "../src/export/partLibrary/types"
import { convertAltium } from "../src/model/altium"
import { readEagleLibrary } from "../src/model/eagle/read"
import { parseXml } from "../src/model/eagle/xml"
import type { ForeignFile } from "../src/model/foreign/types"
import { pcbPads, schematicPins } from "../src/model/instances"
import { convertFootprint, parseSymbols } from "../src/model/kicad"
import type { Imported } from "../src/model/kicad/library"
import { importKicadProject } from "../src/model/kicad/project/import"
import { RECORDED } from "./fixtures/supplier/source"
import { loadImported, storedPart } from "./index-part-support"

// A part of the parts index as a one-part library of KiCad, Altium and EAGLE (`export/partLibrary`), as the website's part pages offer
// it. Each output is read back by the editor's own importers (KiCad's symbol and footprint readers, the Altium and EAGLE importers) and
// held to the part it was made from: every pin, every pad where it was, every pin on its pads. With `KICAD_CLI` set, KiCad itself
// reads them too (`kicad-cli sym/fp export svg`, `fp upgrade` of the EAGLE library, `pcb import` of the Altium board).

const FIXTURES = join(__dirname, "fixtures", "kicad")
const KICAD_LICENSE = "CC-BY-SA-4.0 WITH KiCad-libraries-exception"
const EASYEDA_CREDIT = "Pins, land patterns and 3D models from the JLCEDA/EasyEDA Official Library (https://easyeda.com, https://lceda.cn)"

let imported: Imported
beforeAll(async () => {
  imported = await loadImported()
})

/** A KiCad fixture part as the route gives it: the stored part, and KiCad's own files for it (the symbol, the one it extends, the footprint). */
function kicadSource(key: string): PartLibrarySource {
  const part = storedPart(imported, key)
  const [lib, name] = key.split(":")
  const symbolText = readFileSync(join(FIXTURES, "symbols", `${lib}.kicad_symdir`, `${name}.kicad_sym`), "utf8")
  const parent = /\(extends "([^"]+)"\)/.exec(symbolText)?.[1]
  const [fpLib, fpName] = part.provenance.footprint!.split(":")
  return {
    part,
    kicad: {
      symbol: { ref: key, text: symbolText, license: KICAD_LICENSE },
      ...(parent ? { base: { ref: `${lib}:${parent}`, text: readFileSync(join(FIXTURES, "symbols", `${lib}.kicad_symdir`, `${parent}.kicad_sym`), "utf8"), license: KICAD_LICENSE } } : {}),
      footprint: { ref: part.provenance.footprint!, text: readFileSync(join(FIXTURES, "footprints", `${fpLib}.pretty`, `${fpName}.kicad_mod`), "utf8"), license: KICAD_LICENSE },
    },
    model: { name: "SOT-223.step", url: "https://gitlab.com/kicad/libraries/kicad-packages3D/-/raw/10.0.7/Package_TO_SOT_SMD.3dshapes/SOT-223.step", license: KICAD_LICENSE },
    pageUrl: "https://www.trycherryblossom.com/parts/x",
  }
}

/** A supplier's record from the recorded answers, as the parts index stores it once read. */
function supplierSource(lcsc: string): PartLibrarySource {
  const p = RECORDED.parts[lcsc] as SupplierPart
  const part: PartIndexPart = {
    id: "7",
    source: "easyeda",
    sourceKey: p.lcsc,
    mpn: p.mpn,
    manufacturer: p.manufacturer,
    package: p.package,
    description: p.description,
    datasheet: p.datasheet,
    lcsc: p.lcsc,
    keywords: [],
    refPrefix: null,
    category: null,
    ...(p.symbol ? { symbol: p.symbol } : {}),
    pins: p.pins!,
    land: p.land!,
    verification: "consensus",
    model3d: null,
    provenance: { converter: "easyeda@2", licence: "LicenseRef-EasyEDA-Library", attribution: EASYEDA_CREDIT, fetchedAt: p.provenance.fetchedAt },
  }
  return { part }
}

const text = (lib: PartLibrary, suffix: string) => {
  const hit = Object.entries(lib.files).find(([n]) => n.endsWith(suffix))
  if (!hit) throw new Error(`no ${suffix} in ${Object.keys(lib.files).join(", ")}`)
  return typeof hit[1] === "string" ? hit[1] : new TextDecoder().decode(hit[1])
}

/** The land's pads as a sorted list to compare: number, centre and size, to the micrometre (`grid` coarser, for a format that rounds). */
const padList = (pads: PadLike[], grid = 0.001) => {
  const at = (v: number) => (Math.round(v / grid) * grid).toFixed(3)
  return pads.map((p) => `${p.number.replace(/_\d+$/, "")}@${at(p.x)},${at(p.y)} ${at(Math.min(p.width, p.height))}x${at(Math.max(p.width, p.height))}`).sort()
}

type PadLike = { number: string; x: number; y: number; width: number; height: number }

/** Every pad of `want` in `got` once, by number, within `tol` mm of its centre and size; and nothing else in `got`. */
function expectPadsNear(got: PadLike[], want: PadLike[], tol: number, label: string) {
  const left = [...got]
  const near = (a: number, b: number) => Math.abs(a - b) <= tol
  for (const w of want) {
    const i = left.findIndex(
      (g) =>
        g.number.replace(/_\d+$/, "") === w.number &&
        near(g.x, w.x) &&
        near(g.y, w.y) &&
        near(Math.min(g.width, g.height), Math.min(w.width, w.height)) &&
        near(Math.max(g.width, g.height), Math.max(w.width, w.height)),
    )
    expect(i, `${label}: pad ${w.number} at ${w.x}, ${w.y}`).toBeGreaterThanOrEqual(0)
    left.splice(i, 1)
  }
  expect(left, label).toEqual([])
}

/** The pins every pad number belongs to, by number: what a library must pair, whatever draws it. */
const pinNumbers = (part: PartIndexPart) => [...new Set(part.pins.map((p) => p.number))].sort()

describe("which parts may be downloaded", () => {
  it("allows KiCad's library and a supplier's record, with their credit", () => {
    expect(downloadPolicy(kicadSource("Regulator_Linear:AMS1117-3.3"))).toEqual({ allowed: true })
    expect(downloadPolicy(supplierSource("C6186"))).toEqual({ allowed: true })
  })

  it("refuses a part whose only source is non-commercial or no-derivatives, and says why", () => {
    const source = supplierSource("C6186")
    // The corpus writes `CC-BY-NC` and `All-Rights-Reserved` for a repository that says so.
    for (const licence of ["CC-BY-NC-SA-4.0", "CC-BY-NC-4.0", "CC-BY-NC", "CC-BY-ND-4.0", "CC-BY-NC-ND-4.0", "All-Rights-Reserved"]) {
      const refused = downloadPolicy({ part: { ...source.part, provenance: { ...source.part.provenance, licence } } })
      expect(refused).toMatchObject({ allowed: false, reason: expect.stringContaining(licence) })
      expect(partLibraryFormats({ part: { ...source.part, provenance: { ...source.part.provenance, licence } } })).toEqual({ formats: [], refused: expect.any(String) })
    }
    // Words that merely contain the letters are not those licences.
    expect(downloadPolicy({ part: { ...source.part, provenance: { ...source.part.provenance, licence: "CERN-OHL-S-2.0" } } })).toEqual({ allowed: true })
  })

  it("refuses to make one too, with the reason", async () => {
    const source = supplierSource("C6186")
    const nc = { part: { ...source.part, provenance: { ...source.part.provenance, licence: "CC-BY-NC-4.0" } } }
    await expect(partLibrary(nc, "kicad")).rejects.toBeInstanceOf(PartLibraryError)
  })

  it("lists every format for a part that builds", () => {
    expect(partLibraryFormats(kicadSource("Regulator_Linear:AMS1117-3.3"))).toEqual({ formats: ["kicad", "altium", "eagle"], refused: null })
    expect(partLibraryFormats(supplierSource("C8734"))).toEqual({ formats: ["kicad", "altium", "eagle"], refused: null })
  })
})

describe("which sources the website lets be downloaded", () => {
  const WEBSITE = { easyeda: false, kicad: true }
  it("refuses EasyEDA's records while they are switched off, and says so; KiCad's stay", () => {
    expect(downloadPolicy(supplierSource("C6186"), WEBSITE)).toEqual({ allowed: false, reason: expect.stringMatching(/EasyEDA/) })
    expect(partLibraryFormats(supplierSource("C6186"), WEBSITE)).toEqual({ formats: [], refused: expect.stringMatching(/EasyEDA/) })
    expect(downloadPolicy(kicadSource("Regulator_Linear:AMS1117-3.3"), WEBSITE)).toEqual({ allowed: true })
    expect(downloadPolicy(kicadSource("Regulator_Linear:AMS1117-3.3"), { easyeda: true, kicad: false })).toMatchObject({ allowed: false })
  })

  it("refuses a part whose source states no licence at all", () => {
    const source = supplierSource("C6186")
    const bare = { part: { ...source.part, provenance: { ...source.part.provenance, licence: "" } } }
    expect(downloadPolicy(bare)).toEqual({ allowed: false, reason: expect.stringMatching(/no licence/) })
  })
})

describe("a part made from the board corpus's pair (`origin`)", () => {
  const kicadPiece = (ref: string): PieceOrigin => ({ ref: `kicad:${ref}`, from: `KiCad's library: ${ref} (release 10.0.7)`, license: "CC-BY-SA-4.0", credit: KICAD_CREDIT, kicad: true })
  const boardPiece = (license: string | null): PieceOrigin => ({
    ref: "sym:00aa",
    from: "the schematic of https://github.com/someone/board at 0123456 (myparts:AP1117-15)",
    license,
    credit: "The symbol (myparts:AP1117-15) from https://github.com/someone/board, by its authors, under MIT.",
    kicad: false,
  })
  /** LCSC's AMS1117-3.3 record, made instead from KiCad's symbol (or a board's) and KiCad's footprint, which pair pin for pad. */
  function pairSource(symbol: "kicad" | "board", license: string | null = "MIT"): PartLibrarySource {
    const k = kicadSource("Regulator_Linear:AMS1117-3.3")
    const supplier = supplierSource("C6186").part
    const footprintRef = k.part.provenance.footprint!
    const base = k.kicad!.base!
    return {
      part: { ...supplier, pins: k.part.pins, land: k.part.land },
      kicad: {
        symbol: symbol === "kicad" ? { ...k.kicad!.symbol!, text: `${base.text.slice(0, base.text.lastIndexOf(")"))}${k.kicad!.symbol!.text.slice(k.kicad!.symbol!.text.indexOf("(symbol "), k.kicad!.symbol!.text.lastIndexOf(")"))})
` } : { ref: "myparts:AP1117-15", text: base.text, license },
        footprint: { ref: footprintRef, text: k.kicad!.footprint!.text, license: "CC-BY-SA-4.0" },
      },
      origin: {
        symbol: symbol === "kicad" ? kicadPiece("Regulator_Linear:AMS1117-3.3") : boardPiece(license),
        footprint: kicadPiece(footprintRef),
        footprintName: footprintRef.slice(footprintRef.indexOf(":") + 1),
      },
      model: k.model,
      pageUrl: "https://www.trycherryblossom.com/parts/ams1117-3-3",
    }
  }

  it("is offered with EasyEDA's records switched off: nothing of them is in it", () => {
    expect(downloadPolicy(pairSource("kicad"), { easyeda: false, kicad: true })).toEqual({ allowed: true })
    expect(partLibraryFormats(pairSource("board"), { easyeda: false, kicad: true }).formats).toEqual(["kicad", "altium", "eagle"])
    expect(downloadPolicy(pairSource("kicad"), { easyeda: false, kicad: false })).toMatchObject({ allowed: false })
  })

  it("is refused when a piece states no licence, or one that doesn't allow commercial use or changes", () => {
    expect(downloadPolicy(pairSource("board", null))).toEqual({ allowed: false, reason: expect.stringMatching(/symbol's source states no licence/) })
    expect(downloadPolicy(pairSource("board", "CC-BY-NC-SA-4.0"))).toEqual({ allowed: false, reason: expect.stringMatching(/commercial/) })
    expect(downloadPolicy(pairSource("board", "CC-BY-ND-4.0"))).toEqual({ allowed: false, reason: expect.stringMatching(/changed copies/) })
  })

  it("is KiCad's own files when both are KiCad's, credited to KiCad and never to EasyEDA", async () => {
    const lib = await partLibrary(pairSource("kicad"), "kicad")
    expect(Object.keys(lib.files).sort()).toEqual(["AMS1117-3.3.kicad_sym", "AMS1117-3.3.pretty/SOT-223-3_TabPin2.kicad_mod", "README.md"])
    expect(text(lib, ".kicad_sym")).toContain('(property "Footprint" "AMS1117-3.3:SOT-223-3_TabPin2"')
    expect(text(lib, ".kicad_mod")).toBe(pairSource("kicad").kicad!.footprint!.text)
    const readme = text(lib, "README.md")
    expect(readme).toContain("KiCad's library: Regulator_Linear:AMS1117-3.3 (release 10.0.7)")
    expect(readme).toContain("© KiCad library contributors")
    expect(readme).not.toContain("EasyEDA")
    expect(readme).toContain("KiCad 10 files")
  })

  it("credits a board's symbol to its repository, drawn as its author drew it, and the footprint to KiCad", async () => {
    for (const format of ["kicad", "altium", "eagle"] as const) {
      const lib = await partLibrary(pairSource("board"), format)
      const readme = text(lib, "README.md")
      expect(readme, format).toContain("**Symbol**: the schematic of https://github.com/someone/board at 0123456 (myparts:AP1117-15).")
      expect(readme, format).toContain("Licence: MIT.")
      expect(readme, format).toContain("The symbol (myparts:AP1117-15) from https://github.com/someone/board, by its authors, under MIT.")
      expect(readme, format).toContain("**Footprint**: KiCad's library: Package_TO_SOT_SMD:SOT-223-3_TabPin2 (release 10.0.7).")
      expect(readme, format).not.toContain("EasyEDA")
      expect(lib.pieces.map((p) => p.license), format).toEqual(["MIT", "CC-BY-SA-4.0", "CC-BY-SA-4.0 WITH KiCad-libraries-exception"])
    }
    const kicad = await partLibrary(pairSource("board"), "kicad")
    // KiCad's footprint name, not the supplier's package and record.
    expect(Object.keys(kicad.files)).toContain("AMS1117-3.3.pretty/SOT-223-3_TabPin2.kicad_mod")
    expect(text(kicad, ".kicad_mod")).toContain("land pattern from KiCad's library: Package_TO_SOT_SMD:SOT-223-3_TabPin2")
  })
})

describe("the part as a project of its own", () => {
  it("draws a KiCad part with KiCad's own symbol, and places every unit", () => {
    const one = onePartProject(kicadSource("Amplifier_Operational:MCP6002-xMC"))
    if ("error" in one) throw new Error(one.error)
    expect(one.drawn).toBe("kicad")
    expect(one.units.map((c) => [c.ref, c.unit ?? 1])).toEqual([
      ["U1", 1],
      ["U1", 2],
      ["U1", 3],
    ])
    // Only unit 1 is on the board, with every pad.
    expect(one.project.components.filter((c) => c.pcb.placed)).toHaveLength(1)
    expect(pcbPads(one.component).length).toBe(one.land.pads.length)
  })

  it("keeps the source's own land, never the editor's library land it matches", () => {
    // A ferrite bead in 0603, whose two pads the editor's own `0603` draws too: the library still has the record's land.
    const bead = supplierSource("C80165")
    bead.part.pins = [
      { number: "1", name: "1", aliases: [], role: "signal" },
      { number: "2", name: "2", aliases: [], role: "signal" },
    ]
    const one = onePartProject(bead)
    if ("error" in one) throw new Error(one.error)
    expect(one.land.name).toBe("L0603_C80165")
    expect(one.spec.footprint).toBe(one.land.name)
    expect(padList(pcbPads(one.component).map((p) => ({ ...p, number: p.padNumber ?? "" })))).toEqual(padList(bead.part.land.pads))
  })

  it("can't be made from a record with no pins, and says so", () => {
    expect(onePartProject(supplierSource("C80165"))).toEqual({ error: expect.stringContaining("no pins") })
    expect(partLibraryFormats(supplierSource("C80165"))).toEqual({ formats: [], refused: null })
  })
})

describe("KiCad", () => {
  it("is KiCad's own files for a KiCad part: the symbol with the one it extends, the footprint as shipped", async () => {
    const source = kicadSource("Regulator_Linear:AMS1117-3.3")
    const lib = await partLibrary(source, "kicad")
    expect(Object.keys(lib.files).sort()).toEqual(["AMS1117-3.3.kicad_sym", "AMS1117-3.3.pretty/SOT-223-3_TabPin2.kicad_mod", "README.md"])
    expect(lib.files["AMS1117-3.3.pretty/SOT-223-3_TabPin2.kicad_mod"]).toBe(source.kicad!.footprint!.text)
    const symbols = parseSymbols(text(lib, ".kicad_sym"))
    expect(symbols.map((s) => s.name)).toEqual(["AP1117-15", "AMS1117-3.3"])
    const ams = symbols.find((s) => s.name === "AMS1117-3.3")!
    expect(ams.extendsName).toBe("AP1117-15")
    expect(ams.props.Footprint).toBe("AMS1117-3.3:SOT-223-3_TabPin2")
    // The base keeps its own field, as KiCad ships it.
    expect(symbols[0].props.Footprint).toBe("Package_TO_SOT_SMD:SOT-223-3_TabPin2")
    // Nothing but the field changed: the symbol's text is KiCad's, line for line.
    const own = source.kicad!.symbol!.text
    const body = own.slice(own.indexOf('\t(symbol "AMS1117-3.3"'), own.lastIndexOf(")")).replace('"Package_TO_SOT_SMD:SOT-223-3_TabPin2"', '"AMS1117-3.3:SOT-223-3_TabPin2"')
    expect(text(lib, ".kicad_sym")).toContain(body.trimEnd())
    expect(lib.pieces.map((p) => [p.what, p.license])).toEqual([
      ["Symbol", KICAD_LICENSE],
      ["Footprint", KICAD_LICENSE],
      ["3D model", KICAD_LICENSE],
    ])
  })

  it("carries the 3D model's STEP file when the source gives it, in a .3dshapes folder, and says so in the README; other formats keep the link", async () => {
    const source = kicadSource("Regulator_Linear:AMS1117-3.3")
    const file = new TextEncoder().encode("ISO-10303-21; END-ISO-10303-21;")
    const withFile = { ...source, model: { ...source.model!, file } }
    const lib = await partLibrary(withFile, "kicad")
    expect(lib.files["AMS1117-3.3.3dshapes/SOT-223.step"]).toBe(file)
    expect(lib.files["README.md"]).toContain("SOT-223.step, in this download")
    expect(lib.files["README.md"]).not.toContain("not in this download")
    expect(lib.notes.join(" ")).toContain("AMS1117-3.3.3dshapes/SOT-223.step")
    const zip = await JSZip.loadAsync((await partLibraryZip(withFile, "kicad")).bytes)
    expect(Object.keys(zip.files)).toContain("AMS1117-3.3-kicad/AMS1117-3.3.3dshapes/SOT-223.step")
    // Without the file it stays a link, as before; and the other formats never carry it.
    const link = await partLibrary(source, "kicad")
    expect(Object.keys(link.files).some((f) => f.includes("3dshapes"))).toBe(false)
    expect(link.files["README.md"]).toContain("not in this download")
    const altium = await partLibrary(withFile, "altium")
    expect(Object.keys(altium.files).some((f) => f.includes("3dshapes"))).toBe(false)
  })

  it("is the editor's export cut down to the symbol and footprint for a supplier's record, which KiCad's readers read back whole", async () => {
    for (const lcsc of ["C6186", "C8734", "C15483"]) {
      const source = supplierSource(lcsc)
      const lib = await partLibrary(source, "kicad")
      const name = source.part.mpn.replace(/[^A-Za-z0-9._+-]+/g, "_")
      const [sym] = parseSymbols(text(lib, ".kicad_sym"))
      expect(sym.name).toBe(name)
      expect(sym.props.Value).toBe(source.part.mpn)
      expect(sym.props.LCSC).toBe(lcsc)
      expect(sym.props.Footprint).toMatch(new RegExp(`^${name.replace(/[.+]/g, "\\$&")}:`))
      expect([...new Set(sym.pins.map((p) => p.number))].sort()).toEqual(pinNumbers(source.part))
      for (const pin of source.part.pins) expect(sym.pins.find((p) => p.number === pin.number)?.name, `${lcsc} pin ${pin.number}`).toBe(pin.name)
      const fpFile = Object.keys(lib.files).find((n) => n.endsWith(".kicad_mod"))!
      expect(fpFile).toBe(`${name}.pretty/${sym.props.Footprint.split(":")[1]}.kicad_mod`)
      const read = convertFootprint(text(lib, ".kicad_mod"), sym.props.Footprint)
      if (!read.ok) throw new Error(read.reason)
      // Every pad number, and every pad but a polygon (a custom pad in KiCad, read back as its anchor) where it was and as big.
      expect([...new Set(read.land.pads.map((p) => p.number))].sort(), lcsc).toEqual([...new Set(source.part.land.pads.map((p) => p.number))].sort())
      const polygons = new Set(source.part.land.pads.filter((p) => p.shape === "polygon").map((p) => p.number))
      expect(padList(read.land.pads.filter((p) => !polygons.has(p.number))), lcsc).toEqual(padList(source.part.land.pads.filter((p) => !polygons.has(p.number))))
      // KiCad's own pins: each as long as the line the export drew for it, which is gone, and KiCad shows the numbers.
      expect(text(lib, ".kicad_sym")).not.toMatch(/\(length 0\.01\)/)
      expect(text(lib, ".kicad_sym")).not.toMatch(/\(pin_numbers/)
      expect(sym.pins.every((p) => Math.abs(Math.round(p.x / 1.27) * 1.27 - p.x) < 1e-6 && Math.abs(Math.round(p.y / 1.27) * 1.27 - p.y) < 1e-6), lcsc).toBe(true)
      // Every pin points into the symbol, from its end toward the middle.
      const cx = (Math.min(...sym.pins.map((p) => p.x)) + Math.max(...sym.pins.map((p) => p.x))) / 2
      const cy = (Math.min(...sym.pins.map((p) => p.y)) + Math.max(...sym.pins.map((p) => p.y))) / 2
      for (const p of sym.pins) {
        const a = (p.angle * Math.PI) / 180
        expect(Math.cos(a) * (cx - p.x) + Math.sin(a) * (cy - p.y), `${lcsc} pin ${p.number}`).toBeGreaterThan(0)
      }
      expect(text(lib, ".kicad_mod")).toMatch(/^\(footprint "[^"]+"\n\t\(version 20241229\)/)
      expect(text(lib, ".kicad_mod")).not.toMatch(/\(net |\(at 100 100|\(path /)
    }
  })

  it("writes a README of each piece, its licence and the credit", async () => {
    const kicad = await partLibrary(kicadSource("Regulator_Linear:AMS1117-3.3"), "kicad")
    const readme = text(kicad, "README.md")
    expect(readme).toContain("CC BY-SA 4.0")
    expect(readme).toContain("KiCad's library exception")
    expect(readme).toContain("© KiCad library contributors")
    expect(readme).toContain("Regulator_Linear:AMS1117-3.3")
    expect(readme).toContain("SOT-223.step, not in this download: https://gitlab.com/")
    expect(readme).toContain("KiCad 10 files")
    const easy = await partLibrary(supplierSource("C6186"), "kicad")
    expect(text(easy, "README.md")).toContain(EASYEDA_CREDIT)
    expect(text(easy, "README.md")).toContain("LicenseRef-EasyEDA-Library")
    expect(text(easy, "README.md")).toContain("KiCad 9 files")
    // The symbol Cherry Blossom drew from the record's pins: the drawing under CC BY 4.0 with our credit, the pins under the record's.
    expect(text(easy, "README.md")).toContain("drawn by Cherry Blossom from the pins of")
    expect(text(easy, "README.md")).toContain("Licence: CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/) for the drawing; the pins: LicenseRef-EasyEDA-Library.")
    expect(text(easy, "README.md")).toContain("Symbol drawn by Cherry Blossom (https://www.trycherryblossom.com), CC BY 4.0.")
  })
})

describe("Altium", () => {
  async function broughtBack(source: PartLibrarySource) {
    const lib = await partLibrary(source, "altium")
    const all: ForeignFile[] = Object.entries(lib.files)
      .filter(([n]) => n !== "README.md")
      .map(([path, b]) => ({ path, bytes: typeof b === "string" ? new TextEncoder().encode(b) : b }))
    const out = convertAltium({ board: all.find((f) => f.path.endsWith(".PcbDoc"))!, schematics: all.filter((f) => f.path.endsWith(".SchDoc")), project: all.find((f) => f.path.endsWith(".PrjPcb"))! })
    const files = [
      { path: out.board!.path, data: out.board!.text },
      ...(out.project ? [{ path: out.project.path, data: out.project.text }] : []),
      ...out.schematics.map((s) => ({ path: s.path, data: s.text })),
    ]
    const result = importKicadProject(files)
    if (result.status !== "imported") throw new Error(result.message)
    return { lib, project: result.project }
  }

  it("is a project with the part placed, which the Altium importer brings back pad for pad and pin for pin", async () => {
    for (const source of [supplierSource("C6186"), supplierSource("C5689093"), kicadSource("Timer:NE555P"), kicadSource("Amplifier_Operational:MCP6002-xMC")]) {
      const { lib, project } = await broughtBack(source)
      expect(Object.keys(lib.files).filter((n) => /\.(PrjPcb|SchDoc|PcbDoc)$/.test(n))).toHaveLength(3)
      const placed = project.components.filter((c) => c.pcb.placed)
      expect(placed).toHaveLength(1)
      const pads = pcbPads(placed[0]).map((p) => ({ number: p.padNumber ?? "", x: p.x - placed[0].pcb.x, y: p.y - placed[0].pcb.y, width: p.width, height: p.height }))
      // Altium keeps lengths in its own unit (a ten-thousandth of a mil), so a pad can move by a micrometre or two.
      expectPadsNear(pads, source.part.land.pads, 0.003, source.part.mpn)
      // Every pin of the part is on the sheet, on whichever unit draws it.
      const pins = new Set(project.components.filter((c) => c.ref === placed[0].ref).flatMap((c) => schematicPins(c).map((p) => p.pin)))
      expect([...pins].sort(), source.part.mpn).toEqual(pinNumbers(source.part))
    }
  })

  it("says in the README to make the libraries from the project, and that it has not been opened in Altium yet", async () => {
    const lib = await partLibrary(supplierSource("C6186"), "altium")
    expect(text(lib, "README.md")).toContain("Design > Make Schematic Library")
    expect(text(lib, "README.md")).toContain("not a .SchLib and .PcbLib")
  })
})

describe("EAGLE", () => {
  function read(lib: PartLibrary) {
    const library = readEagleLibrary(parseXml(text(lib, ".lbr")))
    if (!library) throw new Error("not an EAGLE library")
    return library
  }

  it("is a library the EAGLE importer reads: the package's pads where the land has them, every pin joined to its pads", async () => {
    for (const source of [kicadSource("Regulator_Linear:AMS1117-3.3"), supplierSource("C8734"), supplierSource("C5689093"), kicadSource("Timer:NE555P")]) {
      const lib = await partLibrary(source, "eagle")
      const library = read(lib)
      expect(library.packages.size).toBe(1)
      expect(library.devicesets.size).toBe(1)
      const pkg = [...library.packages.values()][0]
      const pads = [
        ...pkg.smds.map((s) => ({ number: s.name, x: s.x, y: s.y, width: s.rot.angle % 180 === 90 ? s.dy : s.dx, height: s.rot.angle % 180 === 90 ? s.dx : s.dy })),
        ...pkg.pads.map((p) => ({ number: p.name, x: p.x, y: p.y, width: p.diameter, height: p.diameter })),
      ]
      // Through-hole pads are round or square in EAGLE: compared by place and number; SMD pads by size too.
      const tht = source.part.land.pads.some((p) => p.holeDiameter)
      const where = (list: { number: string; x: number; y: number }[]) => list.map((p) => `${p.number.replace(/_\d+$/, "")}@${p.x.toFixed(3)},${p.y.toFixed(3)}`).sort()
      expect(where(pads), source.part.mpn).toEqual(where(source.part.land.pads))
      if (!tht) expect(padList(pads), source.part.mpn).toEqual(padList(source.part.land.pads))
      const set = [...library.devicesets.values()][0]
      expect(set.name).toBe(safeName(source.part.mpn).toUpperCase())
      const device = set.devices[0]
      expect(device.package).toBe(pkg.name)
      // Every pad of a pin is joined to it, once.
      const joined = device.connects.flatMap((c) => c.pads)
      expect(new Set(joined).size).toBe(joined.length)
      expect(joined.sort()).toEqual(pads.map((p) => p.number).sort())
      // And every pin of every gate is joined.
      const pins = set.gates.flatMap((g) => library.symbols.get(g.symbol)!.pins.map((p) => `${g.name}.${p.name}`))
      expect(device.connects.map((c) => `${c.gate}.${c.pin}`).sort()).toEqual(pins.sort())
    }
  })

  it("makes a gate of each unit, and units drawn alike share one symbol", async () => {
    const lib = await partLibrary(kicadSource("Amplifier_Operational:MCP6002-xMC"), "eagle")
    const library = read(lib)
    const set = [...library.devicesets.values()][0]
    expect(set.gates.map((g) => g.name)).toEqual(["A", "B", "C"])
    expect(set.gates[2].addlevel).toBe("request")
    // A and B are the same op-amp: one symbol for both, as EAGLE's own libraries draw them.
    expect(set.gates[0].symbol).toBe(set.gates[1].symbol)
    expect(library.symbols.size).toBe(2)
    // Pin 9, the exposed pad, is stacked on V- in KiCad's symbol: one EAGLE pin joined to both pads.
    expect(set.devices[0].connects.map((c) => `${c.gate}.${c.pin}=${c.pads.join(" ")}`).sort()).toEqual(["A.+=3", "A.-=2", "A.P$1=1", "B.+=5", "B.-=6", "B.P$1=7", "C.V+=8", "C.V-=4 9"])
  })

  it("draws a pin as EAGLE does when its length is one of EAGLE's, and keeps a KiCad symbol's own drawing otherwise", async () => {
    // The editor's box: every pin 2.54 mm, EAGLE's short pin, so EAGLE draws the pins and their numbers and the names stay the
    // editor's texts, laid out to fit the box. Two pins named VOUT (the
    // lead and the tab) are told apart by EAGLE's `@2`.
    const box = read(await partLibrary(supplierSource("C6186"), "eagle"))
    const pins = [...box.symbols.values()][0].pins
    expect(pins.map((p) => [p.name, p.length, p.direction, p.visible]).sort()).toEqual([
      ["GND", "short", "pwr", "pad"],
      ["VIN", "short", "pwr", "pad"],
      ["VOUT", "short", "out", "pad"],
      ["VOUT@2", "short", "out", "pad"],
    ])
    // KiCad's MCP6002 draws its op-amps' pins 2.54 mm long too, with its triangles.
    const opamp = read(await partLibrary(kicadSource("Amplifier_Operational:MCP6002-xMC"), "eagle"))
    const a = opamp.symbols.get(opamp.devicesets.values().next().value!.gates[0].symbol)!
    expect(a.pins.map((p) => p.length)).toEqual(["short", "short", "short"])
    expect(a.wires.length).toBeGreaterThanOrEqual(3)
  })

  it("is valid XML with the library's credit and licence in it", async () => {
    const lib = await partLibrary(kicadSource("Regulator_Linear:AMS1117-3.3"), "eagle")
    const lbr = text(lib, ".lbr")
    expect(lbr.startsWith('<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE eagle SYSTEM "eagle.dtd">')).toBe(true)
    expect(lbr).toContain("CC-BY-SA-4.0 WITH KiCad-libraries-exception")
    expect(text(lib, "README.md")).toContain("ADD the device `AMS1117-3.3`")
  })
})

describe("the zip", () => {
  it("is one folder with the README, and the same bytes every time", async () => {
    const source = supplierSource("C6186")
    const a = await partLibraryZip(source, "eagle")
    const b = await partLibraryZip(source, "eagle")
    expect(a.name).toBe("AMS1117-3.3-eagle.zip")
    expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes))).toBe(true)
    const zip = await JSZip.loadAsync(a.bytes)
    expect(Object.keys(zip.files).sort()).toEqual(["AMS1117-3.3-eagle/AMS1117-3.3.lbr", "AMS1117-3.3-eagle/README.md"])
  })
})

// KiCad itself, where it is installed: what the editor's readers read, KiCad reads too.
const KICAD_CLI = process.env.KICAD_CLI
describe.skipIf(!KICAD_CLI || !existsSync(KICAD_CLI))("read by KiCad (KICAD_CLI)", () => {
  const cli = (...args: string[]) => execFileSync(KICAD_CLI!, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  const unpack = (lib: PartLibrary) => {
    const dir = mkdtempSync(join(tmpdir(), "part-library-"))
    for (const [n, t] of Object.entries(lib.files)) {
      const path = join(dir, n)
      execFileSync(process.execPath, ["-e", `require("fs").mkdirSync(require("path").dirname(${JSON.stringify(path)}),{recursive:true})`])
      writeFileSync(path, t)
    }
    return dir
  }

  it("plots every KiCad symbol and footprint", async () => {
    for (const source of [kicadSource("Regulator_Linear:AMS1117-3.3"), supplierSource("C6186"), supplierSource("C15483")]) {
      const lib = await partLibrary(source, "kicad")
      const dir = unpack(lib)
      const sym = Object.keys(lib.files).find((n) => n.endsWith(".kicad_sym"))!
      const pretty = Object.keys(lib.files).find((n) => n.endsWith(".kicad_mod"))!.split("/")[0]
      cli("sym", "export", "svg", join(dir, sym), "-o", join(dir, "sym-svg"))
      expect(readdirSync(join(dir, "sym-svg")).length).toBeGreaterThan(0)
      execFileSync(process.execPath, ["-e", `require("fs").mkdirSync(${JSON.stringify(join(dir, "fp-svg"))})`])
      cli("fp", "export", "svg", join(dir, pretty), "-o", join(dir, "fp-svg"))
      expect(readdirSync(join(dir, "fp-svg")).length).toBe(1)
    }
  })

  it("reads the EAGLE library's footprint with every pad where the land has it", async () => {
    const source = supplierSource("C8734")
    const lib = await partLibrary(source, "eagle")
    const dir = unpack(lib)
    cli("fp", "upgrade", join(dir, Object.keys(lib.files).find((n) => n.endsWith(".lbr"))!), "-o", join(dir, "out.pretty"))
    const mod = readdirSync(join(dir, "out.pretty"))[0]
    const read = convertFootprint(readFileSync(join(dir, "out.pretty", mod), "utf8"), mod)
    if (!read.ok) throw new Error(read.reason)
    expect(padList(read.land.pads)).toEqual(padList(source.part.land.pads))
  })

  it("imports the Altium board with every pad where the land has it", async () => {
    const source = supplierSource("C6186")
    const lib = await partLibrary(source, "altium")
    const dir = unpack(lib)
    const board = join(dir, Object.keys(lib.files).find((n) => n.endsWith(".PcbDoc"))!)
    cli("pcb", "import", "--format", "altium", board, "-o", join(dir, "board.kicad_pcb"))
    const pcb = readFileSync(join(dir, "board.kicad_pcb"), "utf8")
    const fp = pcb.slice(pcb.indexOf("(footprint"))
    const read = convertFootprint(fp.slice(0, fp.lastIndexOf(")")), "board")
    if (!read.ok) throw new Error(read.reason)
    expect(padList(read.land.pads)).toEqual(padList(source.part.land.pads))
  })
})
