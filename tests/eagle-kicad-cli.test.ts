import { execFile } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { convertEagle } from "../src/model/eagle"
import { pcbPads } from "../src/model/instances"
import { importKicadBoard } from "../src/model/kicad/board/import"
import { readKicadBoard } from "../src/model/kicad/board/read"
import { copperCount } from "../src/model/stack"

// The EAGLE converter against KiCad's own EAGLE importer (`kicad-cli pcb import`), on real boards: every board of a local corpus
// (`EAGLE_CORPUS=<dir>`, one folder per design holding its `.brd`, never committed) is converted by both, each result is imported
// by the KiCad importer, and every pad of every part must be where KiCad puts it, with the same drill, on the same net, and every polygon of a signal a zone of its net on the same layer. Pad sizes are
// counted where they differ: KiCad takes a library's pad diameter over the design rules' ring, where EAGLE takes the larger.
// Skipped without KiCad (`KICAD_CLI`, else where KiCad's installer puts it on a Mac) or without a corpus, as CI is.

const KICAD_CLI = process.env.KICAD_CLI ?? "/Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli"
const CORPUS = process.env.EAGLE_CORPUS ?? ""
const available = existsSync(KICAD_CLI) && !!CORPUS && existsSync(CORPUS)

const run = (args: string[]) =>
  new Promise<string>((resolve, reject) => execFile(KICAD_CLI, args, { maxBuffer: 64 * 1024 * 1024 }, (err, out, errOut) => (err ? reject(new Error(`${err.message}\n${errOut}`)) : resolve(out))))

/** "REF:pad" -> net, as the KiCad importer's reader reads a .kicad_pcb (net names decoded as it decodes them). */
function padNets(pcb: string): Map<string, string> {
  const nets = new Map<string, string>()
  for (const fp of readKicadBoard(pcb).board.footprints) for (const p of fp.pads) if (p.number) nets.set(`${fp.ref}:${p.number}`, p.netRaw ?? "")
  return nets
}

const boards = available
  ? readdirSync(CORPUS)
      .filter((d) => statSync(join(CORPUS, d)).isDirectory())
      .flatMap((d) => readdirSync(join(CORPUS, d)).filter((f) => f.endsWith(".brd")).map((f) => ({ name: d, path: join(CORPUS, d, f) })))
      .filter((b) => readFileSync(b.path).subarray(0, 200).toString("latin1").includes("<eagle"))
  : []

describe.skipIf(!available)("EAGLE boards against KiCad's EAGLE importer", () => {
  for (const b of boards) {
    it(`puts every pad of ${b.name} where KiCad does, on the same net`, async () => {
      const work = mkdtempSync(join(tmpdir(), "eagle-"))
      const out = join(work, "kicad.kicad_pcb")
      await run(["pcb", "import", "--format", "eagle", "-o", out, b.path])
      const theirsText = readFileSync(out, "utf8")
      const oursText = convertEagle({ board: { path: b.path, bytes: readFileSync(b.path) }, schematics: [], project: null }).board!.text
      const theirs = importKicadBoard(theirsText)
      const ours = importKicadBoard(oursText)
      expect(ours.status, ours.status === "refused" ? ours.message : "").toBe("imported")
      if (ours.status !== "imported" || theirs.status !== "imported") return
      const count = (p: typeof ours.project) => copperCount(p.board)
      let pads = 0
      let sizes = 0
      const misplaced: string[] = []
      for (const c of theirs.project.components) {
        if (!c.ref) continue
        // KiCad gives a reference that ends in no digit a 0 (CHG is CHG0); the converter keeps EAGLE's names.
        const theirPads = pcbPads(c, count(theirs.project))
        const samePads = (x: (typeof ours.project.components)[number]) => {
          const mine = pcbPads(x, count(ours.project))
          return mine.length === theirPads.length && theirPads.every((p) => mine.some((q) => Math.abs((q.hole ?? q).x - (p.hole ?? p).x) < 1e-3 && Math.abs((q.hole ?? q).y - (p.hole ?? p).y) < 1e-3))
        }
        // A hole drawn on the board is a footprint of KiCad's naming (UNK_HOLE_0) and of ours (H1): it is found by where it is.
        const mine = ours.project.components.find((x) => x.ref === c.ref) ?? ours.project.components.find((x) => `${x.ref}0` === c.ref) ?? (theirPads.length ? ours.project.components.find(samePads) : undefined)
        expect(mine, c.ref).toBeDefined()
        if (!mine) continue
        expect(mine.pcb.side, `${c.ref} side`).toBe(c.pcb.side)
        const myPads = pcbPads(mine, count(ours.project))
        for (const pad of theirPads) {
          // A pad's place is its hole's where it has one: an offset pad's copper is beside its hole, by as much as its size says.
          const at = pad.hole ?? pad
          const match = myPads.find((q) => (q.padNumber ?? "") === (pad.padNumber ?? "") && Math.abs((q.hole ?? q).x - at.x) < 1e-3 && Math.abs((q.hole ?? q).y - at.y) < 1e-3)
          if (!match) {
            misplaced.push(`${c.ref}.${pad.padNumber}`)
            continue
          }
          expect(Math.abs((match.holeDiameter ?? 0) - (pad.holeDiameter ?? 0)) < 1e-3, `${c.ref}.${pad.padNumber} drill`).toBe(true)
          // The copper beside an offset pad's hole lies the same way; of the same size, it is in the same place.
          if (pad.hole && match.hole) {
            const dot = (pad.x - pad.hole.x) * (match.x - match.hole.x) + (pad.y - pad.hole.y) * (match.y - match.hole.y)
            const off = Math.hypot(pad.x - pad.hole.x, pad.y - pad.hole.y)
            if (off > 1e-3) expect(dot > 0, `${c.ref}.${pad.padNumber} copper beside its hole`).toBe(true)
          }
          const sameSize = Math.abs(match.width - pad.width) <= 1e-3 && Math.abs(match.height - pad.height) <= 1e-3
          if (sameSize) expect(Math.abs(match.x - pad.x) < 1e-3 && Math.abs(match.y - pad.y) < 1e-3, `${c.ref}.${pad.padNumber} copper`).toBe(true)
          if (!sameSize) {
            if (sizes < 3) process.stderr.write(`  ${c.ref}.${pad.padNumber}: KiCad ${pad.width.toFixed(3)}x${pad.height.toFixed(3)} ${pad.shape}, ours ${match.width.toFixed(3)}x${match.height.toFixed(3)} ${match.shape}\n`)
            sizes++
          }
          pads++
        }
      }
      expect(misplaced, "pads not where KiCad puts them").toEqual([])
      const theirNets = padNets(theirsText)
      const ourNets = padNets(oursText)
      const mineOf = (pad: string) => ourNets.get(pad) ?? ourNets.get(pad.replace(/0:/, ":"))
      const wrong = [...theirNets].filter(([pad, net]) => mineOf(pad) !== undefined && mineOf(pad) !== net).map(([pad, net]) => `${pad}: ${net} / ${mineOf(pad)}`)
      expect(wrong, "pads on another net").toEqual([])
      // every polygon of a signal is a zone of its net on its layer, as KiCad has it; KiCad leaves out the polygons of a signal with no pads (a
      // panel's copper fill), which the converter keeps, so only signals with pads are compared
      const pours = (text: string) => {
        const board = readKicadBoard(text).board
        const padded = new Set(board.footprints.flatMap((fp) => fp.pads.flatMap((p) => (p.netRaw ? [p.netRaw] : []))))
        return board.zones
          .filter((z) => z.netRaw && padded.has(z.netRaw))
          .map((z) => `${z.netRaw}@${z.layers.join("+")}`)
          .sort()
      }
      expect(pours(oursText)).toEqual(pours(theirsText))
      process.stderr.write(`${b.name}: ${theirs.project.components.length} parts, ${pads} pads match KiCad's place and net, ${sizes} differ in size\n`)
    }, 600_000)
  }
})
