import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative } from "node:path"
import { describe, expect, it } from "vitest"
import { convertAltium } from "../src/model/altium"
import { ForeignReadError, type ForeignFile } from "../src/model/foreign/types"
import { importKicadBoard } from "../src/model/kicad/board/import"
import { readKicadBoard } from "../src/model/kicad/board/read"
import { importKicadProject, pickProjectFiles } from "../src/model/kicad/project/import"
import { importKicadSchematic } from "../src/model/kicad/schematic/import"

// Real Altium projects, converted and imported through the production path: `ALTIUM_CORPUS=<dir> npx vitest run tests/altium-import-corpus`
// prints a table (and writes it as `altium-import-report.md` in the corpus) with each project's Altium release, copper layers, parts, whether
// it imported, the pads whose board net differs from the schematic's, and, when KiCad is installed (`KICAD_CLI`, else where KiCad's installer
// puts it on a Mac), every pad compared with KiCad's own Altium import: in place and on the same net. Skipped without a corpus, as in CI.

const CORPUS = process.env.ALTIUM_CORPUS
const KICAD_CLI = process.env.KICAD_CLI ?? "/Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli"

const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]))
const isDoc = (f: string) => /\.(pcbdoc|schdoc|prjpcb)$/i.test(f)

/** The projects of the corpus: each `.PrjPcb` with the documents under its folder, then each folder of documents no project file lists. */
function projects(root: string): { name: string; files: string[] }[] {
  const docs = walk(root).filter(isDoc)
  const prj = docs.filter((f) => /\.prjpcb$/i.test(f))
  const taken = new Set<string>()
  const out: { name: string; files: string[] }[] = []
  for (const p of prj) {
    const dir = dirname(p)
    const files = docs.filter((f) => !taken.has(f) && f.startsWith(`${dir}/`) && (f === p || !/\.prjpcb$/i.test(f)))
    for (const f of files) taken.add(f)
    out.push({ name: relative(root, p), files })
  }
  const loose = new Map<string, string[]>()
  for (const f of docs) if (!taken.has(f)) (loose.get(dirname(f)) ?? loose.set(dirname(f), []).get(dirname(f))!).push(f)
  for (const [dir, files] of loose) out.push({ name: relative(root, dir) || basename(dir), files })
  return out
}

type Pad = { num: string; x: number; y: number; net: string; w: number; h: number; drill: number; npth: boolean }
/** Every copper pad of a board, in the board's frame, with its net, and each footprint's place by reference. */
function padsOf(text: string): { pads: Pad[]; at: Map<string, { x: number; y: number }[]> } {
  const b = readKicadBoard(text).board
  const pads: Pad[] = []
  const at = new Map<string, { x: number; y: number }[]>()
  for (const fp of b.footprints) {
    ;(at.get(fp.ref) ?? at.set(fp.ref, []).get(fp.ref)!).push(fp.at)
    const r = (fp.angle * Math.PI) / 180
    for (const p of fp.pads) if (p.layers.some((l) => /Cu/.test(l))) pads.push({ num: p.number, x: fp.at.x + p.at.x * Math.cos(r) + p.at.y * Math.sin(r), y: fp.at.y - p.at.x * Math.sin(r) + p.at.y * Math.cos(r), net: p.net ?? "", w: p.w, h: p.h, drill: p.drill ? Math.min(p.drill.w, p.drill.h) : 0, npth: p.type === "np_thru_hole" })
  }
  return { pads, at }
}

/** Our pads against KiCad's: found by number within 2 µm (the boards sit on their pages by different offsets) and on the same net. */
function compare(mine: string, theirs: string): string {
  const a = padsOf(mine)
  const b = padsOf(theirs)
  const d: number[][] = []
  for (const [ref, p] of a.at) {
    const t = b.at.get(ref)
    if (t?.length === 1 && p.length === 1) d.push([t[0].x - p[0].x, t[0].y - p[0].y])
  }
  d.sort((u, v) => u[0] - v[0])
  const [ox, oy] = d.length ? d[Math.floor(d.length / 2)] : [0, 0]
  const cell = (x: number, y: number) => `${Math.round(x * 10)}|${Math.round(y * 10)}`
  const pool = new Map<string, Pad[]>()
  for (const p of b.pads) (pool.get(cell(p.x - ox, p.y - oy)) ?? pool.set(cell(p.x - ox, p.y - oy), []).get(cell(p.x - ox, p.y - oy))!).push(p)
  let found = 0
  let nets = 0
  let sized = 0
  for (const p of a.pads) {
    let hit: { list: Pad[]; i: number } | null = null
    for (let i = -1; i <= 1 && !hit; i++)
      for (let j = -1; j <= 1 && !hit; j++) {
        const list = pool.get(`${Math.round(p.x * 10) + i}|${Math.round(p.y * 10) + j}`) ?? []
        const k = list.findIndex((q) => q.num === p.num && Math.hypot(q.x - ox - p.x, q.y - oy - p.y) < 0.002)
        if (k >= 0) hit = { list, i: k }
      }
    if (!hit) continue
    found++
    const k = hit.list.splice(hit.i, 1)[0]
    // A net the schematic's labels name has their sheet path before its name in ours (`/Power/EN`), and Altium's name in KiCad's.
    if (k.net.replace(/^.*\//, "").toLowerCase() === p.net.replace(/^.*\//, "").toLowerCase()) nets++
    // A hole that is not plated has no copper: ours is as big as its hole, KiCad keeps Altium's size (often smaller, or none), so only its drill counts.
    if ((p.npth || (Math.abs(k.w - p.w) < 0.002 && Math.abs(k.h - p.h) < 0.002)) && Math.abs(k.drill - p.drill) < 0.002) sized++
  }
  return `${found}/${a.pads.length} in place, ${nets} on KiCad's net, ${sized} of KiCad's size and drill (KiCad ${b.pads.length})`
}

describe.skipIf(!CORPUS)("Altium import over a local corpus", () => {
  it("converts and imports every project", () => {
    const rows: string[] = []
    const crashes: string[] = []
    const cli = existsSync(KICAD_CLI) && process.env.ALTIUM_KICAD_CLI !== "0"
    const work = mkdtempSync(join(tmpdir(), "altium-corpus-"))
    for (const { name, files } of projects(CORPUS!)) {
      const read = (f: string): ForeignFile => ({ path: relative(CORPUS!, f), bytes: new Uint8Array(readFileSync(f)) })
      const boardPath = files.find((f) => /\.pcbdoc$/i.test(f))
      const input = { board: boardPath ? read(boardPath) : null, schematics: files.filter((f) => /\.schdoc$/i.test(f)).map(read), project: files.find((f) => /\.prjpcb$/i.test(f)) ? read(files.find((f) => /\.prjpcb$/i.test(f))!) : null }
      let row = `| ${name} |`
      try {
        const out = convertAltium(input)
        // Notes are in the user's terms: they gave Altium files and never see the KiCad ones.
        expect(out.notes.filter((n) => /kicad/i.test(`${n.object} ${n.why}`)), name).toEqual([])
        const layers = out.board ? readKicadBoard(out.board.text).board.copper.names.length : 0
        const parts = out.board ? readKicadBoard(out.board.text).board.footprints.length : 0
        const kfiles = [...(out.board ? [{ path: out.board.path, data: out.board.text }] : []), ...(out.project ? [{ path: out.project.path, data: out.project.text }] : []), ...out.schematics.map((s) => ({ path: s.path, data: s.text }))]
        let result: string
        if (out.board) {
          const r = importKicadProject(kfiles, { name })
          const rules = r.status === "imported" ? `clearance ${r.project.rules.clearance} mm, ${r.project.rules.netClasses?.length ?? 0} net classes` : ""
          result = r.status !== "imported" ? `refused (${r.reason}): ${r.message}` : out.schematics.length ? `imported, ${out.schematics.length} sheets, ${r.differences.filter((x) => !x.nameOnly).length} pads off their pin's net, ${rules}` : `imported (board), ${rules}`
          if (r.status === "imported") expect(importKicadBoard(new TextEncoder().encode(out.board.text), { name }).status, `${name} board alone`).toBe("imported")
        } else {
          const picked = pickProjectFiles(kfiles)
          const r = importKicadSchematic({ files: picked.sheets, root: picked.root!.path }, { name })
          result = r.status === "imported" ? `imported (schematic, ${out.schematics.length} sheets)` : `refused (${r.reason}): ${r.message}`
        }
        let kicad = ""
        if (cli && out.board && boardPath) {
          const target = join(work, `${rows.length}.kicad_pcb`)
          try {
            execFileSync(KICAD_CLI, ["pcb", "import", "--format", "altium", "-o", target, boardPath], { stdio: "ignore", timeout: 600_000 })
            kicad = compare(out.board.text, readFileSync(target, "utf8"))
          } catch {
            kicad = "kicad-cli failed"
          }
        }
        row += ` ${out.generator ?? ""} | ${layers || ""} | ${parts || ""} | ${result.replace(/\|/g, "/")} | ${out.notes.length} | ${kicad} |`
      } catch (e) {
        if (!(e instanceof ForeignReadError)) crashes.push(`${name}: ${(e as Error).stack}`)
        row += ` | | | not read: ${(e as Error).message.replace(/\|/g, "/")} | | |`
      }
      rows.push(row)
    }
    const table = ["| project | Altium | copper | parts | import | notes | against kicad-cli |", "|---|---|---|---|---|---|---|", ...rows].join("\n")
    writeFileSync(join(CORPUS!, "altium-import-report.md"), `${table}\n`)
    console.log(table)
    expect(crashes).toEqual([])
  }, 3_600_000)
})
