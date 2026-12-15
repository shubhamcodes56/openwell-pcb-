import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { convertEagle } from "../src/model/eagle"
import { ForeignReadError } from "../src/model/foreign/types"
import { importKicadBoard } from "../src/model/kicad/board/import"
import { readKicadBoard } from "../src/model/kicad/board/read"
import { importKicadProject, pickProjectFiles } from "../src/model/kicad/project/import"
import { importKicadSchematic } from "../src/model/kicad/schematic/import"

// Real EAGLE designs through the converter and the production import, one row each: a local corpus (`EAGLE_CORPUS=<dir>`, one folder
// per design holding its `.brd` and `.sch`; never committed, the files are other people's) is converted and imported as the import
// screen would, board with schematic, board alone or schematic alone, and the table says what each came to. A file EAGLE 5 saved
// in its binary format must be refused with a sentence; every other design must import. Skipped without a corpus, as CI is.

const CORPUS = process.env.EAGLE_CORPUS ?? ""
const available = !!CORPUS && existsSync(CORPUS)
const designs = available ? readdirSync(CORPUS).filter((d) => statSync(join(CORPUS, d)).isDirectory()).sort() : []

describe.skipIf(!available)("the EAGLE corpus", () => {
  const rows: string[] = []
  for (const d of designs) {
    it(`imports ${d}`, () => {
      const files = readdirSync(join(CORPUS, d))
      const read = (f: string | undefined) => (f ? { path: f, bytes: new Uint8Array(readFileSync(join(CORPUS, d, f))) } : null)
      const board = read(files.find((f) => /\.brd$/i.test(f)))
      const sch = read(files.find((f) => /\.sch$/i.test(f)))
      const started = Date.now()
      let converted
      try {
        converted = convertEagle({ board, schematics: sch ? [sch] : [], project: null })
      } catch (e) {
        expect(e).toBeInstanceOf(ForeignReadError)
        rows.push(`${d.padEnd(18)} refused: ${(e as Error).message.slice(0, 90)}`)
        return
      }
      const generated = [converted.board, ...converted.schematics, converted.project].flatMap((f) => (f ? [{ path: f.path, data: f.text }] : []))
      let status: string
      let detail = ""
      const rulesOf = (p: { rules: { clearance: number; minTraceWidth: number; netClasses?: unknown[] } }) => `clearance ${p.rules.clearance}, track ${p.rules.minTraceWidth}, ${p.rules.netClasses?.length ?? 0} classes`
      if (converted.board && (converted.schematics.length || converted.project)) {
        const r = importKicadProject(generated, { name: d })
        status = r.status
        detail = r.status === "imported" ? `${converted.schematics.length ? `${r.differences.length} pads differ from the schematic, ` : "board alone, "}${rulesOf(r.project)}` : r.message
        if (r.status === "imported") expect(r.report.entries.filter((e) => e.code === "rules-not-brought").map((e) => e.why)).toEqual([])
      } else if (converted.board) {
        const r = importKicadBoard(converted.board.text, { name: d })
        status = r.status
        detail = r.status === "imported" ? "board alone" : r.message
      } else {
        const picked = pickProjectFiles(generated)
        const r = importKicadSchematic({ files: picked.sheets, root: picked.root!.path }, { name: d })
        status = r.status
        detail = r.status === "imported" ? "schematic alone" : r.message
      }
      const kb = converted.board ? readKicadBoard(converted.board.text).board : null
      const layers = kb ? kb.copper.names.length : "-"
      const parts = kb ? kb.footprints.length : "-"
      const sheets = Math.max(converted.schematics.length - (converted.schematics.length > 1 ? 1 : 0), 0)
      rows.push(`${d.padEnd(18)} ${String(converted.generator).padEnd(12)} ${String(layers).padStart(2)} layers ${String(parts).padStart(4)} parts ${sheets} sheets  ${status.padEnd(8)} ${detail}  (${converted.notes.length} notes, ${Date.now() - started} ms)`)
      expect(status, detail).toBe("imported")
    }, 600_000)
  }
  it("prints the table", () => {
    process.stderr.write(`\n${rows.join("\n")}\n`)
  })
})
