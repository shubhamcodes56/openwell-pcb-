import { ForeignReadError, type ConvertedDesign, type ForeignFile, type ForeignInput, type GeneratedFile } from "../foreign/types"
import { boardReferences, writeBoard } from "./board"
import { CfbError, isCfb, readCfb } from "./cfb"
import { Notes } from "./notes"
import { readPcbDoc, type AltiumPcb } from "./pcbDoc"
import { readPrjPcb } from "./prjPcb"
import { AltiumFormatError } from "./records"
import { readSchDoc, readSchDocAscii, type AltiumSheet } from "./schDoc"
import { writeSchematics } from "./schematic"

// Altium Designer's `.PcbDoc`, `.SchDoc` and `.PrjPcb`, converted to KiCad files for the project import (`model/foreign/types.ts`): the board
// as a `.kicad_pcb` (`board.ts`), the schematic as `.kicad_sch` sheets (`schematic.ts`), and what did not come across as notes. Each document is
// a compound file (`cfb.ts`) of property lists and binary records (`records.ts`), read into plain data first (`pcbDoc.ts`, `schDoc.ts`).

const baseName = (path: string) => path.split("/").pop() ?? path
const stem = (path: string) => baseName(path).replace(/\.[^.]*$/, "")

/** Whether bytes look like text: Altium's ASCII documents are property lists, one record a line. */
const looksAscii = (bytes: Uint8Array) => {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 256))
  return /^\s*\|?RECORD=/i.test(head) || /\|RECORD=/i.test(head)
}

/** The streams of a document, or the sentence that says why it cannot be read. */
function openDocument(file: ForeignFile, kind: "board" | "schematic"): Map<string, Uint8Array> {
  const name = baseName(file.path)
  if (!isCfb(file.bytes)) {
    if (looksAscii(file.bytes))
      throw new ForeignReadError(
        kind === "board"
          ? `${name} is saved in Altium's ASCII format, which cannot be imported. Open it in Altium Designer, save it as a binary PCB document (File, Save As, PCB Binary Files), and import that file.`
          : `${name} is saved in Altium's ASCII format, which cannot be imported. Open it in Altium Designer, save it as a binary schematic document, and import that file.`,
      )
    throw new ForeignReadError(`${name} is not an Altium document: it does not start as Altium's binary files do.`)
  }
  let streams: Map<string, Uint8Array>
  try {
    streams = readCfb(file.bytes)
  } catch (e) {
    // A RangeError is a read past what the bytes hold, or a size no array can take: damage too.
    if (e instanceof CfbError || e instanceof RangeError) throw new ForeignReadError(`${name} could not be read: the file is damaged (${e.message}).`)
    throw e
  }
  // Altium's older PCB 5.0 binary format (Protel 99 SE's, which Altium Designer can still save) has the same compound file with streams of
  // other names and records: `Board/Data` where a PCB document has `Board6/Data`.
  if (kind === "board" && streams.has("Board/Data") && !streams.has("Board6/Data"))
    throw new ForeignReadError(`${name} is saved in Altium's older PCB 5.0 binary format, which cannot be imported. Open it in Altium Designer, save it as a binary PCB document (File, Save As, PCB Binary Files), and import that file.`)
  return streams
}

/** A failure to read a document's records, as the sentence for the user. */
function damaged(file: ForeignFile, e: unknown): ForeignReadError {
  if (e instanceof ForeignReadError) return e
  if (e instanceof AltiumFormatError || e instanceof RangeError) return new ForeignReadError(`${baseName(file.path)} could not be read: ${e.message}. The file may be damaged or from a version of Altium this importer does not know.`)
  throw e
}

/** "Altium Designer 23.6 or later", from the newest Altium release whose features the board records; a schematic does not say. */
function generatorOf(pcb: AltiumPcb | null): string {
  const release = pcb?.release
  if (release) {
    const r = /^Release\s+(\d+(?:\.\d+)?)/i.exec(release)
    if (r) return `Altium Designer ${r[1]} or later`
    if (/^(Summer|Winter)\s+\d+$/i.test(release)) return `Altium Designer ${release} or later`
  }
  return "Altium Designer"
}

export function convertAltium(input: ForeignInput): ConvertedDesign {
  const notes = new Notes()
  if (!input.board && !input.schematics.length) throw new ForeignReadError("There is no Altium board (.PcbDoc) or schematic (.SchDoc) among the files.")
  const name = stem(input.board?.path ?? input.project?.path ?? input.schematics[0].path) || "board"

  // ---------- the board ----------
  let pcb: AltiumPcb | null = null
  if (input.board) {
    const streams = openDocument(input.board, "board")
    try {
      pcb = readPcbDoc(streams)
    } catch (e) {
      throw damaged(input.board, e)
    }
  }
  const references = pcb ? boardReferences(pcb) : null

  // ---------- the project and the schematic ----------
  const project = input.project ? readPrjPcb(input.project) : null
  const sheets: AltiumSheet[] = []
  for (const file of project ? project.order(input.schematics) : input.schematics) {
    try {
      // A schematic saved as text is the same records, one a line, and is read as they are.
      sheets.push(!isCfb(file.bytes) && looksAscii(file.bytes) ? readSchDocAscii(file.bytes, file.path) : readSchDoc(openDocument(file, "schematic"), file.path))
    } catch (e) {
      const err = damaged(file, e)
      if (!pcb && input.schematics.length === 1) throw err
      notes.once(`sheet-${file.path}`, baseName(file.path), `${err.message} The rest of the design was imported without it.`)
    }
  }
  if (!pcb && !sheets.length) throw new ForeignReadError("None of the Altium schematics could be read.")

  let schematics: GeneratedFile[] = []
  let netNames = new Map<string, string>()
  let schematicRefs = new Set<string>()
  if (sheets.length) {
    try {
      const written = writeSchematics({ sheets, project, pcb, references, name, notes })
      schematics = written.files
      netNames = written.netNames
      schematicRefs = written.references
    } catch (e) {
      if (!(e instanceof AltiumFormatError)) throw e
      if (!pcb) throw new ForeignReadError(`The schematic could not be converted: ${e.message}.`)
      notes.once("schematic-failed", "the schematic", `It could not be converted (${e.message}), so the board came in with a schematic drawn from its connections.`)
      schematics = []
    }
  }
  // The board is written last, its nets named as the schematic's labels name them, so the two agree.
  const board = pcb ? writeBoard(pcb, notes, name, schematics.length ? netNames : new Map(), schematicRefs) : null
  const boardFile: GeneratedFile | null = board ? { path: `${name}.kicad_pcb`, text: board.text } : null
  const projectFile: GeneratedFile | null = board ? { path: `${name}.kicad_pro`, text: board.project } : null
  return { board: boardFile, schematics, project: projectFile, notes: notes.list(), generator: generatorOf(pcb) }
}
