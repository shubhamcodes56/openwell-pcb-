import { ForeignReadError, type ConvertedDesign, type ForeignFile, type ForeignInput, type GeneratedFile } from "../foreign/types"
import { writeBoard } from "./board"
import { Notes } from "./notes"
import { writeProject } from "./project"
import { readEagle, type EagleDoc } from "./read"
import { writeSchematic } from "./schematic"
import { parseXml, XmlError } from "./xml"

// EAGLE's (and Fusion Electronics') XML board and schematic, converted to KiCad files for the project import (`model/foreign/types.ts`).
// The board becomes a `.kicad_pcb` (`board.ts`) with its rules and net classes in a `.kicad_pro` (`project.ts`), the schematic one `.kicad_sch` per sheet under a root (`schematic.ts`); the KiCad
// importer then reads them exactly as it reads a KiCad project. The schematic is converted first, so each footprint can name its
// symbol by path; a schematic that cannot be converted leaves the board to come in alone, with a note.

/** The file's bytes as text: EAGLE writes UTF-8, and says so; an older file may declare Latin-1. */
function decode(bytes: Uint8Array): string {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 200))
  const declared = /encoding\s*=\s*["']([^"']+)["']/i.exec(head)?.[1]?.toLowerCase()
  const latin = declared === "iso-8859-1" || declared === "latin1" || declared === "windows-1252"
  return new TextDecoder(latin ? "windows-1252" : "utf-8").decode(bytes)
}

const nameOf = (f: ForeignFile) => f.path.slice(f.path.lastIndexOf("/") + 1)

/** Reads one file as an EAGLE drawing, or says in a sentence why it is not one. */
function readFile(f: ForeignFile): EagleDoc {
  const b = f.bytes
  const name = nameOf(f)
  const head = new TextDecoder("latin1").decode(b.subarray(0, 64))
  if (/^\s*PCBNEW-BOARD/.test(head)) throw new ForeignReadError(`${name} is a board from KiCad 4 or earlier, not an EAGLE board. Import it as a KiCad board.`)
  if (/^\s*EESchema/.test(head)) throw new ForeignReadError(`${name} is a KiCad 5 schematic, not an EAGLE schematic. Import it as a KiCad schematic.`)
  // EAGLE up to version 5 saved a binary file, which begins with a record of type 0x10.
  if (b.length > 0 && b[0] === 0x10) throw new ForeignReadError(`${name} was saved by EAGLE 5 or earlier, in a binary format this import does not read. Open it in EAGLE 6 or later (or Fusion) and save it again, which writes the XML format, then import that file.`)
  if (!/^\s*(﻿)?\s*</.test(new TextDecoder("utf-8").decode(b.subarray(0, 64)))) throw new ForeignReadError(`${name} is not an EAGLE file: EAGLE's boards and schematics are XML, and this file is not.`)
  let root
  try {
    root = parseXml(decode(b))
  } catch (e) {
    if (e instanceof XmlError) throw new ForeignReadError(`${name} could not be read as EAGLE's XML: ${e.message}`)
    throw e
  }
  if (root.name !== "eagle") throw new ForeignReadError(`${name} is an XML file, but not an EAGLE one.`)
  const doc = readEagle(root)
  if (!doc.board && !doc.schematic) throw new ForeignReadError(doc.library ? `${name} is an EAGLE library, not a board or schematic. Import the board (.brd) or schematic (.sch) that uses it.` : `${name} has no board or schematic in it.`)
  return doc
}

const stem = (path: string) => nameOf({ path, bytes: new Uint8Array() }).replace(/\.[^.]*$/, "")

/** A KiCad file name made from the design's: letters, digits and a few signs, so it reads on any system. */
const safeName = (s: string) => s.replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "") || "eagle"

export function convertEagle(input: ForeignInput): ConvertedDesign {
  const notes = new Notes()
  const found: { board: EagleDoc | null; sch: EagleDoc | null; schFile: ForeignFile | null } = { board: null, sch: null, schFile: null }
  if (!input.board && !input.schematics.length) throw new ForeignReadError("There is no EAGLE board or schematic among the files.")
  // The board is read first: a board that cannot be read stops the import, with the reason.
  const unreadSchematics: string[] = []
  const take = (f: ForeignFile, doc: EagleDoc) => {
    // A file is what it holds, whichever slot it came in: a schematic named .brd is still a schematic.
    if (doc.board && !found.board) found.board = doc
    else if (doc.schematic && !found.sch) {
      found.sch = doc
      found.schFile = f
    }
  }
  if (input.board) take(input.board, readFile(input.board))
  for (const f of input.schematics) {
    try {
      take(f, readFile(f))
    } catch (e) {
      // A schematic that cannot be read leaves the board to come in alone; with no board, its reason is the import's.
      if (!(e instanceof ForeignReadError) || !input.board) throw e
      unreadSchematics.push(e.message)
    }
  }
  const { board: boardDoc, sch: schDoc, schFile } = found
  const given = [input.board, ...input.schematics].filter((f): f is ForeignFile => !!f)
  if (unreadSchematics.length) notes.once("schematic-unread", "the schematic", `${unreadSchematics[0]} The board came in alone, with a schematic drawn from its connections.`)
  if (input.schematics.length > 1) notes.once("more-schematics", `${input.schematics.length} schematics`, "An EAGLE design has one schematic; the first one was imported.")
  const base = safeName(stem((input.board ?? schFile ?? given[0]).path))
  const versions = [boardDoc?.version, schDoc?.version].filter((v): v is string => !!v)
  const generator = versions.length ? `EAGLE ${versions[0]}` : null

  let schematics: GeneratedFile[] = []
  let paths: ReadonlyMap<string, string> | undefined
  if (schDoc?.schematic) {
    const schNotes = new Notes()
    try {
      const out = writeSchematic(schDoc.schematic, schNotes, { base })
      schematics = out.files
      paths = out.paths
      notes.extend(schNotes.list())
    } catch (e) {
      if (!boardDoc) throw new ForeignReadError(`The schematic could not be converted: ${e instanceof Error ? e.message : String(e)}`)
      schematics = []
      notes.once("schematic-failed", "the schematic", `It could not be converted (${e instanceof Error ? e.message.split("\n")[0] : String(e)}), so the board came in alone, with a schematic drawn from its connections.`)
    }
  }
  const board = boardDoc?.board ? { path: `${base}.kicad_pcb`, text: writeBoard(boardDoc, boardDoc.board, notes, { paths, drawingName: stem((input.board ?? given[0]).path) }) } : null
  // The design rules and net classes belong to the board, and are read with it.
  const project = boardDoc?.board ? writeProject(boardDoc.board, notes, base) : null
  return { board, schematics, project, notes: notes.list(), generator }
}
