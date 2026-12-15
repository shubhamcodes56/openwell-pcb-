import type { PartIndexPart } from "@cherryblossom/api-contract"
import type { PartLibraryFormat, PartLibrarySource, Piece } from "./types"

// The README every download carries: what each file is, how to add it to the tool, and where each piece came from under which licence,
// with the credit its source asks for. KiCad's libraries are CC-BY-SA 4.0 with KiCad's exception for designs: anything made from them
// keeps that licence and the credit, and a design that uses the part owes nothing. A supplier's record (EasyEDA's library) asks for its
// credit wherever it is used outside EasyEDA's editor.

export const KICAD_CREDIT = "Symbols, footprints and 3D models from the KiCad libraries (https://gitlab.com/kicad/libraries), © KiCad library contributors, CC BY-SA 4.0."
const KICAD_LICENSE_TEXT =
  "CC BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0/) with KiCad's library exception (https://www.kicad.org/libraries/license/): a board or schematic you make with these files is yours under any licence you like; the files themselves, and anything made from them, stay under CC BY-SA 4.0 with the same exception and the credit above."

/**
 * How the README says a symbol the editor drew from a part's pins was made. The drawing is Cherry Blossom's, under CC BY 4.0 (the
 * owner, November 28, 2026): free to use, change and share, commercially too, with credit. The pin names and numbers it shows are
 * the source's, under the source's licence and credit, which the README gives beside it.
 */
export const DRAWN_SYMBOL_WORDS = "drawn by Cherry Blossom"

/** The licence of a symbol Cherry Blossom drew, and the credit it asks for. */
export const DRAWN_SYMBOL_LICENSE = "CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/) for the drawing"
export const DRAWN_SYMBOL_CREDIT = "Symbol drawn by Cherry Blossom (https://www.trycherryblossom.com), CC BY 4.0."

/** A drawn symbol's licence line: the drawing's, then the pins' source's. */
const drawnLicense = (source: string | null | undefined) => `${DRAWN_SYMBOL_LICENSE}; the pins: ${source ?? "none stated by the source"}`

/** Words for a part's source, for the README. */
function sourceWords(part: PartIndexPart): string {
  if (part.source === "kicad") return `KiCad's library (${part.sourceKey}${part.provenance.release ? `, release ${part.provenance.release}` : ""})`
  return `the supplier's record of LCSC ${part.lcsc ?? part.sourceKey} (EasyEDA's library)`
}

/** Where each piece of a download came from, by format and by what the writer did with it. */
/** Where the 3D model is: in a KiCad download that carries the file, a link otherwise. */
const modelWords = (model: NonNullable<PartLibrarySource["model"]>, format: PartLibraryFormat) =>
  model.file && format === "kicad" ? `${model.name}, in this download (the \`.3dshapes\` folder; also at ${model.url})` : `${model.name}, not in this download: ${model.url}`

export function piecesOf(
  source: PartLibrarySource,
  format: PartLibraryFormat,
  how: { kicadFiles: "original" | "converted" | null; symbol: "kicad" | "editor" },
): Piece[] {
  const { part } = source
  const credit = part.provenance.attribution || (part.source === "kicad" ? KICAD_CREDIT : "")
  const license = part.provenance.licence || null
  const fromPart = sourceWords(part)
  const kicadSymbol = source.kicad?.symbol
  const kicadFootprint = part.provenance.footprint ?? source.kicad?.footprint?.ref
  const into = format === "kicad" ? "KiCad" : format === "altium" ? "Altium" : "EAGLE"
  const pieces: Piece[] = []
  if (source.origin) {
    // A pair taken from elsewhere than the record (the board corpus's): each piece credited to its own source.
    const { symbol, footprint } = source.origin
    const original = how.kicadFiles === "original"
    pieces.push({
      what: "Symbol",
      from: how.symbol === "kicad" ? symbol.from : `${DRAWN_SYMBOL_WORDS} from the pins of ${symbol.from}`,
      license: how.symbol === "kicad" ? symbol.license : drawnLicense(symbol.license),
      credit: how.symbol === "kicad" ? symbol.credit : [DRAWN_SYMBOL_CREDIT, symbol.credit].filter(Boolean).join(" "),
      ...(original ? { changed: "Its Footprint field names the footprint in this download." } : { changed: how.symbol === "kicad" ? `Written as ${into} files by Cherry Blossom.` : `The pin names, numbers and kinds are the source's; ${into} files written by Cherry Blossom.` }),
    })
    pieces.push({ what: "Footprint", from: footprint.from, license: footprint.license, credit: footprint.credit, ...(original ? {} : { changed: `Converted to ${into} by Cherry Blossom.` }) })
    if (source.model) pieces.push({ what: "3D model", from: modelWords(source.model, format), license: source.model.license, credit: /CC-BY-SA-4\.0/.test(source.model.license ?? "") ? KICAD_CREDIT : "" })
    return pieces
  }
  if (how.kicadFiles === "original") {
    pieces.push({ what: "Symbol", from: `KiCad's library: ${kicadSymbol?.ref ?? part.sourceKey}${source.kicad?.base ? `, which extends ${source.kicad.base.ref} (both in the file)` : ""}`, license: kicadSymbol?.license ?? license, credit: KICAD_CREDIT, changed: "Its Footprint field names the footprint in this download." })
    pieces.push({ what: "Footprint", from: `KiCad's library: ${source.kicad?.footprint?.ref ?? kicadFootprint ?? ""}, the file as KiCad ships it`, license: source.kicad?.footprint?.license ?? license, credit: KICAD_CREDIT })
  } else {
    pieces.push({
      what: "Symbol",
      from: how.symbol === "kicad" ? `KiCad's library: ${kicadSymbol?.ref ?? part.sourceKey}` : `${DRAWN_SYMBOL_WORDS} from the pins of ${fromPart}`,
      license: how.symbol === "kicad" ? license : drawnLicense(license),
      credit: how.symbol === "kicad" ? credit : [DRAWN_SYMBOL_CREDIT, credit].filter(Boolean).join(" "),
      changed: how.symbol === "kicad" ? `Converted to ${into} by Cherry Blossom.` : `The pin names, numbers and kinds are the record's; ${into} files written by Cherry Blossom.`,
    })
    pieces.push({
      what: "Footprint",
      from: part.source === "kicad" ? `the pads, silkscreen and courtyard of KiCad's footprint ${kicadFootprint ?? part.land.from}` : `the pads and silkscreen of ${fromPart}`,
      license,
      credit,
      changed: `Converted to ${into} by Cherry Blossom.`,
    })
  }
  if (source.model) pieces.push({ what: "3D model", from: modelWords(source.model, format), license: source.model.license, credit: part.source === "kicad" ? KICAD_CREDIT : credit })
  return pieces
}

const HOW: Record<PartLibraryFormat, (lib: string, files: string[], extra: { footprint?: string; device?: string; kicadOriginal?: boolean; kicadRef?: string }) => string[]> = {
  kicad: (lib, _files, x) => [
    `1. Preferences > Manage Symbol Libraries > Add existing library (the folder button): pick \`${lib}.kicad_sym\`, nickname \`${lib}\`.`,
    `2. Preferences > Manage Footprint Libraries > Add existing library: pick the folder \`${lib}.pretty\`, nickname \`${lib}\`.`,
    `3. Place the symbol \`${lib}\` from the library \`${lib}\`: its Footprint field already names \`${lib}:${x.footprint ?? ""}\`.`,
    ...(x.kicadOriginal
      ? [
          "",
          `These are KiCad 10 files, as KiCad's own library ships them; KiCad 9 and older can't open them. KiCad already installs this part as \`${x.kicadRef ?? ""}\`, so in KiCad 9 use its own library's copy.`,
        ]
      : ["", "These are KiCad 9 files: KiCad 9 and 10 open them."]),
  ],
  altium: (lib, files) => [
    `1. Open \`${files.find((f) => f.endsWith(".PrjPcb")) ?? `${lib}.PrjPcb`}\` in Altium Designer: the part is placed on the schematic (every unit of it) and its footprint on a small board.`,
    "2. With the schematic open: Design > Make Schematic Library. With the board open: Design > Make PCB Library.",
    "3. Altium writes the .SchLib and .PcbLib beside the project; add them to your libraries.",
    "",
    "This is a project to make the library from, not a .SchLib and .PcbLib: Cherry Blossom's Altium writer writes projects. It is new: KiCad's Altium importer reads these files, and they have not been opened in Altium Designer yet.",
  ],
  eagle: (lib, _files, x) => [
    `1. Copy \`${lib}.lbr\` into a folder listed in Options > Directories > Libraries (or open it with File > Open > Library).`,
    `2. In a schematic, ADD the device \`${x.device ?? lib}\` from the library \`${lib}\`.`,
    "",
    "EAGLE 6 to 9 and Fusion Electronics read this file (Fusion: Library > Open library, or import it into a library).",
  ],
}

/** The README of a download. */
export function readmeText(source: PartLibrarySource, format: PartLibraryFormat, lib: string, files: string[], pieces: Piece[], notes: string[], extra: { footprint?: string; device?: string; kicadOriginal?: boolean }): string {
  const { part } = source
  const tool = format === "kicad" ? "KiCad" : format === "altium" ? "Altium Designer" : "EAGLE"
  const lines: string[] = [
    `# ${part.mpn} for ${tool}`,
    "",
    [part.manufacturer, part.package, part.description].filter(Boolean).join(" · ") || part.mpn,
    ...(part.datasheet ? ["", `Datasheet: ${part.datasheet}`] : []),
    ...(source.pageUrl ? ["", `From Cherry Blossom's page for the part: ${source.pageUrl}`] : []),
    "",
    "## Files",
    "",
    ...files.filter((f) => f !== "README.md").map((f) => `- \`${f}\``),
    "",
    "## How to add it",
    "",
    ...HOW[format](lib, files, { ...extra, kicadRef: source.origin ? (source.origin.symbol.kicad ? source.origin.symbol.ref.replace(/^kicad:/, "") : undefined) : part.source === "kicad" ? part.sourceKey : undefined }),
    "",
    "## Where each piece came from",
    "",
    ...pieces.flatMap((p) => [`- **${p.what}**: ${p.from}.${p.changed ? ` ${p.changed}` : ""} Licence: ${p.license ?? "none stated by the source"}.`]),
    ...(pieces.some((p) => p.what === "3D model") ? [] : ["- **3D model**: none in this download, and none with a public link for this part."]),
    "",
    "### Licence and credit",
    "",
  ]
  // KiCad's pieces: credited as KiCad's, or (the record's own) under KiCad's licence. A board's piece under CC BY-SA is its author's, not KiCad's.
  const isKicad = (p: Piece) => !p.license?.startsWith(DRAWN_SYMBOL_LICENSE) && (p.credit === KICAD_CREDIT || (!source.origin && /CC-BY-SA-4\.0/.test(p.license ?? "")))
  const kicad = pieces.some(isKicad)
  if (kicad) lines.push(`KiCad's library: ${KICAD_CREDIT}`, "", KICAD_LICENSE_TEXT, "")
  const others = [...new Set(pieces.filter((p) => !isKicad(p) && p.credit).map((p) => p.credit))]
  for (const credit of others) lines.push(credit, "")
  if (part.source === "easyeda" && !source.origin) lines.push("EasyEDA's library asks that use of its records outside its own editor credit \"JLCEDA/EasyEDA Official Library\"; keep the credit above with these files.", "")
  if (notes.length) lines.push("## Notes", "", ...notes.map((n) => `- ${n}`), "")
  lines.push(
    "## Check it before you order boards",
    "",
    "These files are made from the part's data as Cherry Blossom stores it. Check the pinout and the land pattern against the manufacturer's datasheet before you send a board to be made: they come with no warranty.",
    "",
  )
  return lines.join("\n")
}
