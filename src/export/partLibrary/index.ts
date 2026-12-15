import JSZip from "jszip"
import { altiumLibraryFiles } from "./altium"
import { eagleLibrary } from "./eagle"
import { kicadLibraryFiles, originalsComplete } from "./kicad"
import { downloadPolicy } from "./policy"
import { onePartProject, safeName, type OnePart } from "./project"
import { piecesOf, readmeText } from "./readme"
import { PART_LIBRARY_FORMATS, type DownloadRules, type PartLibrary, type PartLibraryFormat, type PartLibrarySource } from "./types"

// A part as a library of another tool (the website's part pages, `/api/v1/catalog/parts/{slug}/download`):
//
// - KiCad: `<name>.kicad_sym` and `<name>.pretty/<footprint>.kicad_mod`. A part of KiCad's own libraries is KiCad's files as shipped;
//   any other is the editor's KiCad export of the part, cut down to the symbol and the footprint (`kicad.ts`).
// - Altium: the editor's Altium export of the part as a project of its own, to make the .SchLib and .PcbLib from (`altium.ts`).
// - EAGLE: `<name>.lbr`, written here (`eagle.ts`): the editor has no other EAGLE writer.
//
// Each comes with a README of where every piece came from and its licence. A part whose source doesn't allow passing it on changed
// (non-commercial, no-derivatives) is refused (`policy.ts`). 3D models are links in the README; a KiCad download carries the STEP file too when the source gives it (`model.file`).

export { ANY_SOURCE, DOWNLOAD_RESTRICTED_LICENCES, DOWNLOAD_WITHOUT_LICENCE, downloadPolicy, nonCommercial, noDerivatives, type DownloadPolicy } from "./policy"
export { DRAWN_SYMBOL_WORDS, KICAD_CREDIT } from "./readme"
export { footprintName, onePartProject, safeName, type OnePart } from "./project"
export {
  PART_LIBRARY_FORMATS,
  type DownloadRules,
  type KicadLibraryFile,
  type ModelLink,
  type PartLibrary,
  type PartLibraryFormat,
  type PartLibrarySource,
  type Piece,
  type PieceOrigin,
} from "./types"

/** A part that may not be downloaded, or can't be made in a format: the message says why, in a sentence. */
export class PartLibraryError extends Error {
  constructor(
    message: string,
    readonly reason: "refused" | "unbuildable",
  ) {
    super(message)
    this.name = "PartLibraryError"
  }
}

/** The name the library and its files take: the part number, as a file name. */
export const libraryName = (source: PartLibrarySource) => safeName(source.part.mpn)

/** Whether a format can be made for a part without making it: its licence allows it, and the part builds (or KiCad's files are given). */
export function partLibraryFormats(source: PartLibrarySource, rules?: DownloadRules): { formats: PartLibraryFormat[]; refused: string | null } {
  const policy = downloadPolicy(source, rules)
  if (!policy.allowed) return { formats: [], refused: policy.reason }
  const builds = !("error" in onePartProject(source))
  const kicadOriginal = originalsComplete(source)
  return { formats: builds ? [...PART_LIBRARY_FORMATS] : kicadOriginal ? ["kicad"] : [], refused: null }
}

/** The part's library in one format: its files (the README among them), what didn't come across, and where each piece came from. */
export async function partLibrary(source: PartLibrarySource, format: PartLibraryFormat, rules?: DownloadRules): Promise<PartLibrary> {
  const policy = downloadPolicy(source, rules)
  if (!policy.allowed) throw new PartLibraryError(policy.reason, "refused")
  const lib = libraryName(source)
  const built = onePartProject(source)
  const one: OnePart | null = "error" in built ? null : built
  const kicadOriginal = originalsComplete(source)
  if (!one && !(format === "kicad" && kicadOriginal)) throw new PartLibraryError(`${source.part.mpn} can't be made into a library: ${"error" in built ? built.error : ""}`, "unbuildable")
  const notes = [...(one?.notes ?? [])]
  let files: Record<string, string | Uint8Array>
  let extra: { footprint?: string; device?: string; kicadOriginal?: boolean } = {}
  let kicadFiles: "original" | "converted" | null = null
  switch (format) {
    case "kicad": {
      const k = await kicadLibraryFiles(source, one, lib)
      files = { ...k.files }
      notes.push(...k.notes)
      kicadFiles = k.kind
      extra = { footprint: k.footprint, kicadOriginal: k.kind === "original" }
      if (k.kind === "original") notes.splice(0, notes.length, ...k.notes)
      // The model goes in a folder of its own next to the library, as KiCad's own 3D libraries keep theirs.
      if (source.model?.file) {
        const name = safeName(source.model.name)
        files[`${lib}.3dshapes/${name}`] = source.model.file
        notes.push(`The footprint's 3D model is \`${lib}.3dshapes/${name}\`: in the footprint editor, Footprint Properties > 3D Models > add it, if the footprint doesn't name it already.`)
      }
      break
    }
    case "altium": {
      const a = await altiumLibraryFiles(one!, lib)
      files = a.files
      notes.push(...a.notes)
      break
    }
    case "eagle": {
      const pieces = piecesOf(source, format, { kicadFiles: null, symbol: one!.drawn })
      const description = [`${source.part.mpn}: ${source.part.description ?? ""}`.trim(), ...pieces.map((p) => `${p.what}: ${p.from}. Licence: ${p.license ?? "none stated"}.`), ...new Set(pieces.map((p) => p.credit).filter(Boolean))].join("\n")
      const e = eagleLibrary(one!, source.part, description)
      files = { [`${lib}.lbr`]: e.text }
      notes.push(...e.notes)
      extra = { device: e.device }
      break
    }
  }
  const pieces = piecesOf(source, format, { kicadFiles, symbol: one?.drawn ?? "editor" })
  const names = ["README.md", ...Object.keys(files)]
  files = { "README.md": readmeText(source, format, lib, names, pieces, notes, extra), ...files }
  return { format, folder: `${lib}-${format}`, files, notes, pieces }
}

/** The part's library in one format as a zip of one folder, `<name>-<format>/`. */
export async function partLibraryZip(source: PartLibrarySource, format: PartLibraryFormat, rules?: DownloadRules): Promise<{ bytes: Uint8Array; name: string; library: PartLibrary }> {
  const library = await partLibrary(source, format, rules)
  const zip = new JSZip()
  // A fixed date and no folder entries (which would take the time they were made), so the same part makes the same bytes every time.
  const date = new Date(Date.UTC(2026, 0, 1))
  for (const [path, content] of Object.entries(library.files)) zip.file(`${library.folder}/${path}`, content, { date, createFolders: false })
  const bytes = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE", compressionOptions: { level: 9 } })
  return { bytes, name: `${library.folder}.zip`, library }
}
