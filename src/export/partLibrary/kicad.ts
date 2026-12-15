import type { PartIndexPart } from "@cherryblossom/api-contract"
import type { OnePart } from "./project"
import { blockName, childBlock, childBlocks, quote, replaceBlocks, type Block } from "./sexprText"
import type { KicadLibraryFile, PartLibrarySource } from "./types"

// The KiCad download: a symbol library (`<name>.kicad_sym`) and a footprint library (`<name>.pretty/<footprint>.kicad_mod`), the
// symbol's Footprint field naming the footprint in that library, so adding both under the nickname `<name>` is the whole setup.
//
// A part of KiCad's own libraries is KiCad's files as KiCad ships them (the symbol, the symbol it extends, the footprint), in KiCad 10's
// format, with only the Footprint field pointed at the copy beside it: nothing is converted, so nothing can be lost. Any other part (a
// supplier's record) is the editor's KiCad export of the part, cut out of the files it writes: the library symbol of its schematic and
// the footprint of its board, renamed and given the part's fields. Those are KiCad 9 files, which KiCad 9 and 10 both open.

export interface KicadLibraryFiles {
  files: Record<string, string>
  /** The footprint's name, as the symbol's Footprint field names it after the nickname. */
  footprint: string
  /** `original`: KiCad's own files; `converted`: written by the editor's KiCad export. */
  kind: "original" | "converted"
  notes: string[]
}

/** KiCad 9's version of a symbol library file and of a footprint file: what the editor's export writes. */
const SYMBOL_LIB_VERSION = 20241209
const FOOTPRINT_VERSION = 20241229

const GENERATOR = `\t(generator "cherryblossom")\n\t(generator_version "1.0")\n`

/** The top-level list of a file, which every KiCad file is. */
function rootOf(text: string): Block {
  const root = childBlocks(text)[0]
  if (!root) throw new Error("The file is empty.")
  return root
}

/** The number in a file's `(version N)`. */
const versionOf = (text: string, root: Block) => {
  const v = childBlock(text, root, "version")
  return v ? Number(/\(version\s+(\d+)/.exec(text.slice(v.start, v.end))?.[1] ?? 0) : 0
}

/** A block's text set one tab deeper, as a child of a file's root list. */
const indent = (body: string, by = "\t") => by + body.replace(/\n/g, `\n${by}`)

/** The value of a property named `name` among a symbol's direct properties set to `value`, or the symbol as it was when it has none. */
function setProperty(body: string, name: string, value: string): { text: string; found: boolean } {
  const props = childBlocks(body, { start: 0, end: body.length, head: "" }).filter((b) => b.head === "property" && blockName(body, b) === name)
  if (!props.length) return { text: body, found: false }
  return {
    text: replaceBlocks(body, props, (p) => p.replace(/^(\(\s*property\s+"(?:[^"\\]|\\.)*"\s+)"(?:[^"\\]|\\.)*"/, (_m, head: string) => `${head}${quote(value)}`)),
    found: true,
  }
}

/** KiCad's own files for a part of its libraries: the symbol (with the one it extends) and the footprint, Footprint field aside, untouched. */
function originalFiles(lib: string, symbol: KicadLibraryFile, base: KicadLibraryFile | undefined, footprint: KicadLibraryFile): KicadLibraryFiles {
  const notes: string[] = []
  const fpRoot = rootOf(footprint.text)
  const fpName = blockName(footprint.text, fpRoot)
  if (!fpName) throw new Error("KiCad's footprint file has no name.")
  const own = symbol.ref.slice(symbol.ref.indexOf(":") + 1)
  const blocks: string[] = []
  let version = 0
  for (const file of [base, symbol]) {
    if (!file) continue
    const root = rootOf(file.text)
    version = Math.max(version, versionOf(file.text, root))
    for (const b of childBlocks(file.text, root).filter((x) => x.head === "symbol")) {
      let body = file.text.slice(b.start, b.end)
      if (blockName(file.text, b) === own) {
        const set = setProperty(body, "Footprint", `${lib}:${fpName}`)
        body = set.text
        if (!set.found) notes.push(`KiCad's symbol takes its Footprint field from the symbol it extends, so it still names KiCad's own ${footprint.ref}.`)
      }
      blocks.push(body)
    }
  }
  // Each block's inner lines are already one level in, as they were in their own file.
  const sym = `(kicad_symbol_lib\n\t(version ${version || SYMBOL_LIB_VERSION})\n${GENERATOR}${blocks.map((b) => `\t${b}`).join("\n")}\n)\n`
  return {
    files: { [`${lib}.kicad_sym`]: sym, [`${lib}.pretty/${fpName}.kicad_mod`]: footprint.text },
    footprint: fpName,
    kind: "original",
    notes,
  }
}

/** A property placed anew: at (x, y) in millimetres, y up as a symbol library has it, read across, with the justification given. */
function placeProperty(body: string, name: string, x: number, y: number, justify: string): string {
  const props = childBlocks(body, { start: 0, end: body.length, head: "" }).filter((b) => b.head === "property" && blockName(body, b) === name)
  return replaceBlocks(body, props, (p) => {
    const value = /^\(\s*property\s+"(?:[^"\\]|\\.)*"\s+("(?:[^"\\]|\\.)*")/.exec(p)?.[1] ?? '""'
    return `(property ${quote(name)} ${value}\n\t\t(at ${round(x)} ${round(y)} 0)\n\t\t(effects\n\t\t\t(font\n\t\t\t\t(size 1.27 1.27)\n\t\t\t)\n\t\t\t(justify ${justify})\n\t\t)\n\t)`
  })
}

const round = (n: number) => Math.round(n * 1e4) / 1e4

const NUM = String.raw`(-?[\d.]+(?:e-?\d+)?)`

/**
 * The export's pins as KiCad's own. The converter writes each pin 0.01 mm long and draws its line and number as lines and texts of the
 * symbol, which is right on a sheet and odd in a library: a pin's line doesn't move with the pin, and the pins on top of a box show no
 * number. Each pin takes the length and the way of the line drawn from its end (the converter points some side pins of a tall box up or
 * down, which a 0.01 mm pin never showed), that line and the text of its number go, and KiCad draws both. The names stay the symbol's
 * texts (the editor lays them out to fit its box). Where any pin has no such line, the symbol is left as written.
 */
export function nativePins(body: string): string {
  const self = { start: 0, end: body.length, head: "symbol" }
  const units = childBlocks(body, self).filter((b) => b.head === "symbol")
  const kids = units.flatMap((u) => childBlocks(body, u))
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-3
  const lines = kids.flatMap((b) => {
    if (b.head !== "polyline") return []
    const pts = [...body.slice(b.start, b.end).matchAll(new RegExp(String.raw`\(xy\s+${NUM}\s+${NUM}\)`, "g"))].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }))
    return pts.length === 2 ? [{ block: b, a: pts[0], b: pts[1] }] : []
  })
  const texts = kids.flatMap((b) => {
    if (b.head !== "text") return []
    const t = body.slice(b.start, b.end)
    const m = new RegExp(String.raw`^\(\s*text\s+"((?:[^"\\]|\\.)*)"[\s\S]*?\(at\s+${NUM}\s+${NUM}`).exec(t)
    return m ? [{ block: b, text: m[1], x: Number(m[2]), y: Number(m[3]) }] : []
  })
  const used = new Set<Block>()
  const edits: { block: Block; to: string }[] = []
  let numbers = 0
  for (const pin of kids.filter((b) => b.head === "pin")) {
    const t = body.slice(pin.start, pin.end)
    const m = new RegExp(String.raw`\(at\s+${NUM}\s+${NUM}\s+${NUM}\)[\s\S]*?\(length\s+${NUM}\)`).exec(t)
    const number = /\(number\s+"((?:[^"\\]|\\.)*)"/.exec(t)?.[1]
    if (!m || number === undefined) return body
    const [x, y, length] = [Number(m[1]), Number(m[2]), Number(m[4])]
    if (length > 0.02) continue
    // Its line: level or upright, from the pin's end into the symbol.
    const away = (l: (typeof lines)[number]) => (near(l.a.x, x) && near(l.a.y, y) ? l.b : near(l.b.x, x) && near(l.b.y, y) ? l.a : null)
    const line = lines.find((l) => {
      const to = !used.has(l.block) && away(l)
      return !!to && Math.hypot(to.x - x, to.y - y) > 0.02 && (near(to.x, x) || near(to.y, y))
    })
    if (!line) return body
    used.add(line.block)
    const to = away(line)!
    const len = round(Math.hypot(to.x - x, to.y - y))
    const d = { x: Math.sign(round(to.x - x)), y: Math.sign(round(to.y - y)) }
    const angle = d.x > 0 ? 0 : d.y > 0 ? 90 : d.x < 0 ? 180 : 270
    edits.push({ block: line.block, to: "" })
    edits.push({ block: pin, to: t.replace(new RegExp(String.raw`\(at\s+${NUM}\s+${NUM}\s+${NUM}\)`), `(at ${m[1]} ${m[2]} ${angle})`).replace(/\(length\s+[-\d.e]+\)/, `(length ${len})`) })
    // Its number, written over the middle of its line.
    const mid = { x: x + (d.x * len) / 2, y: y + (d.y * len) / 2 }
    const label = texts.find((q) => !used.has(q.block) && q.text === number && Math.hypot(q.x - mid.x, q.y - mid.y) < 2)
    if (label) {
      used.add(label.block)
      edits.push({ block: label.block, to: "" })
      numbers++
    }
  }
  if (!edits.length) return body
  // KiCad draws the numbers now, where the export drew any (a box's; the editor's two-pin symbols show none).
  const shown = numbers ? childBlocks(body, self).filter((b) => b.head === "pin_numbers") : []
  return replaceBlocks(body, [...edits.map((e) => e.block), ...shown], (_text, b) => (shown.includes(b) ? "" : edits.find((e) => e.block === b)!.to))
}

/**
 * The part's library symbol, cut out of the schematic the editor's export wrote, renamed and with the part's fields. The export writes the
 * Reference and Value of a library symbol over its middle, standing up (a placed symbol has its own); here they go above and below it.
 */
function convertedSymbol(sch: string, part: PartIndexPart, name: string, fieldFootprint: string): string {
  const root = rootOf(sch)
  const libs = childBlock(sch, root, "lib_symbols")
  const symbols = libs ? childBlocks(sch, libs).filter((b) => b.head === "symbol" && !/^power:/i.test(blockName(sch, b) ?? "")) : []
  const symbol = symbols[0]
  if (!symbol) throw new Error("The KiCad export wrote no library symbol for the part.")
  const old = blockName(sch, symbol)!
  const oldBare = old.slice(old.indexOf(":") + 1)
  let body = sch.slice(symbol.start, symbol.end)
  // The symbol's own name, and its units' (`<name>_<unit>_<style>`, which KiCad requires to be the symbol's name without its library).
  body = body.replace(/^\(\s*symbol\s+"(?:[^"\\]|\\.)*"/, `(symbol ${quote(name)}`)
  const units = childBlocks(body, { start: 0, end: body.length, head: "" }).filter((b) => b.head === "symbol")
  body = replaceBlocks(body, units, (u) => u.replace(/^\(\s*symbol\s+"((?:[^"\\]|\\.)*)"/, (_m, n: string) => `(symbol ${quote(n.startsWith(`${oldBare}_`) ? `${name}_${n.slice(oldBare.length + 1)}` : n)}`))
  body = nativePins(body)
  body = setProperty(body, "Value", part.mpn).text
  // The drawing's box, from its points and its pins' ends, in the symbol's own frame (the export draws it about its middle).
  const drawing = replaceBlocks(body, childBlocks(body, { start: 0, end: body.length, head: "" }).filter((b) => b.head === "property"), () => "")
  const points = [...drawing.matchAll(/\((?:xy|at)\s+(-?[\d.]+)\s+(-?[\d.]+)/g)]
  const xs = points.map((m) => Number(m[1]))
  const ys = points.map((m) => Number(m[2]))
  const bounds = xs.length ? { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) } : { minX: 0, maxX: 0, minY: 0, maxY: 0 }
  body = placeProperty(body, "Reference", bounds.minX, bounds.maxY + 1.27, "left bottom")
  body = placeProperty(body, "Value", bounds.minX, bounds.minY - 1.27, "left top")
  body = setProperty(body, "Footprint", fieldFootprint).text
  body = setProperty(body, "Datasheet", part.datasheet ?? "~").text
  body = setProperty(body, "Description", part.description ?? part.mpn).text
  body = setProperty(body, "ki_keywords", [...new Set(part.keywords)].join(" ")).text
  body = setProperty(body, "ki_fp_filters", fieldFootprint.slice(fieldFootprint.indexOf(":") + 1)).text
  // The part's numbers as hidden fields, after the last property, as the export writes them on a placed symbol.
  const extra: [string, string | null][] = [
    ["MPN", part.mpn],
    ["Manufacturer", part.manufacturer],
    ["LCSC", part.lcsc],
  ]
  const props = childBlocks(body, { start: 0, end: body.length, head: "" }).filter((b) => b.head === "property")
  const last = props[props.length - 1]
  if (last) {
    const fields = extra
      .filter((e): e is [string, string] => !!e[1])
      .map(([k, v]) => `\n\t(property ${quote(k)} ${quote(v)}\n\t\t(at 0 0 0)\n\t\t(effects\n\t\t\t(font\n\t\t\t\t(size 1.27 1.27)\n\t\t\t)\n\t\t\t(hide yes)\n\t\t)\n\t)`)
      .join("")
    body = body.slice(0, last.end) + fields.replace(/\n\t/g, "\n      ") + body.slice(last.end)
  }
  return `(kicad_symbol_lib\n\t(version ${SYMBOL_LIB_VERSION})\n${GENERATOR}${indent(body)}\n)\n`
}

/** The part's footprint, cut out of the board the editor's export wrote: placed nowhere, on no net, named for the library. */
function convertedFootprint(pcb: string, part: PartIndexPart, name: string, from?: string): string {
  const root = rootOf(pcb)
  const fp = childBlock(pcb, root, "footprint")
  if (!fp) throw new Error("The KiCad export wrote no footprint for the part.")
  let body = pcb.slice(fp.start, fp.end)
  const self = { start: 0, end: body.length, head: "footprint" }
  // What placing it on a board added: where it is, which sheet's symbol it is, and the nets of its pads.
  const placed = childBlocks(body, self).filter((b) => b.head === "at" || b.head === "path" || b.head === "sheetname" || b.head === "sheetfile")
  body = replaceBlocks(body, placed, () => "")
  const pads = childBlocks(body, self).filter((b) => b.head === "pad")
  body = replaceBlocks(body, pads, (p) => replaceBlocks(p, childBlocks(p, { start: 0, end: p.length, head: "pad" }).filter((b) => b.head === "net"), () => ""))
  body = setProperty(body, "Reference", "REF**").text
  body = body.replace(/(\(\s*fp_text\s+reference\s+)"(?:[^"\\]|\\.)*"/, `$1"REF**"`)
  body = setProperty(body, "Description", part.description ?? part.mpn).text
  body = body.replace(/^\(\s*footprint\s+"(?:[^"\\]|\\.)*"/, `(footprint ${quote(name)}\n\t(version ${FOOTPRINT_VERSION})\n${GENERATOR.replace(/\n$/, "")}\n\t(descr ${quote(`${part.mpn}${part.package ? ` (${part.package})` : ""}, land pattern from ${from ?? (part.source === "kicad" ? "KiCad's library" : `LCSC ${part.lcsc ?? part.sourceKey}`)}`)})`)
  // The lines emptied above.
  return body.replace(/\n[ \t]*(?=\n)/g, "") + "\n"
}

/** The names of the symbols a symbol file defines, and those its symbols extend. */
function symbolNames(text: string): { defines: string[]; extends: string[] } {
  const root = rootOf(text)
  const blocks = childBlocks(text, root).filter((b) => b.head === "symbol")
  return {
    defines: blocks.map((b) => blockName(text, b) ?? ""),
    extends: blocks.flatMap((b) => {
      const e = childBlock(text, b, "extends")
      return e ? [blockName(text, e) ?? ""] : []
    }),
  }
}

/** Whether KiCad's own files make a library on their own: a symbol that extends another needs that one beside it. */
export function originalsComplete(source: PartLibrarySource): boolean {
  const k = source.kicad
  // KiCad's part, or a pair whose symbol and footprint are both KiCad's own files (the board corpus's, `origin`).
  const kicadOwn = source.origin ? source.origin.symbol.kicad && source.origin.footprint.kicad : source.part.source === "kicad"
  if (!kicadOwn || !k?.symbol?.text || !k.footprint?.text) return false
  try {
    const own = symbolNames(k.symbol.text)
    const base = k.base?.text ? symbolNames(k.base.text) : { defines: [], extends: [] }
    const defined = new Set([...own.defines, ...base.defines])
    return [...own.extends, ...base.extends].every((n) => defined.has(n)) && !!blockName(k.footprint.text, rootOf(k.footprint.text))
  } catch {
    return false
  }
}

/** The KiCad library of a part: KiCad's own files when the part is KiCad's and they are given whole, else the editor's export of it. */
export async function kicadLibraryFiles(source: PartLibrarySource, one: OnePart | null, lib: string): Promise<KicadLibraryFiles> {
  const k = source.kicad
  if (originalsComplete(source)) return originalFiles(lib, k!.symbol!, k!.base, k!.footprint!)
  if (!one) throw new Error("The part could not be built.")
  const { kicadFiles } = await import("../kicad")
  const written = await kicadFiles(one.project)
  const sch = Object.entries(written.files).find(([n]) => n.endsWith(".kicad_sch"))?.[1]
  const pcb = Object.entries(written.files).find(([n]) => n.endsWith(".kicad_pcb"))?.[1]
  if (!sch || !pcb) throw new Error("The KiCad export wrote no schematic or board.")
  const footprint = one.land.name
  return {
    files: {
      [`${lib}.kicad_sym`]: convertedSymbol(sch, source.part, lib, `${lib}:${footprint}`),
      [`${lib}.pretty/${footprint}.kicad_mod`]: convertedFootprint(pcb, source.part, footprint, source.origin?.footprint.from),
    },
    footprint,
    kind: "converted",
    notes: [],
  }
}
