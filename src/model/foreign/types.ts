// What an importer of another tool's files hands the project import: the design as KiCad files, which the KiCad importer (`model/kicad/`)
// then reads exactly as it reads a KiCad project, so a board from Altium or EAGLE gets the same pads, zones, rules and report as one from KiCad.
// KiCad's own importers of those tools work the same way, into its board model. The KiCad files are an intermediate and nothing else: they are
// never kept, shown or exported, and the project says only where it came from ("Imported from: EAGLE 9.6.2").

/** A file of the design as it was given: its path inside what the user picked or dropped (`/` separated) and its bytes. */
export interface ForeignFile {
  path: string
  bytes: Uint8Array
}

/** The files of one design. */
export interface ForeignInput {
  /** The board (`.brd` for EAGLE, `.PcbDoc` for Altium), or null when only a schematic was given. */
  board: ForeignFile | null
  /** The schematic: EAGLE's one `.sch`, or every `.SchDoc` of an Altium project. Empty when none was given. */
  schematics: ForeignFile[]
  /** Altium's `.PrjPcb`, which lists the documents and holds the project's settings; null for EAGLE or when none was given. */
  project: ForeignFile | null
}

/** A KiCad file the converter wrote: a name ending in `.kicad_pcb` or `.kicad_sch`, and its text. */
export interface GeneratedFile {
  path: string
  text: string
}

/** Something that did not come across as it was, in a sentence for whoever imported it: `object` is what ("3 text items on layer tDocu"), `why` says what happened to it and why. */
export interface ForeignNote {
  object: string
  why: string
  count?: number
}

export interface ConvertedDesign {
  /** The board as a `.kicad_pcb`, or null when the input had no board. */
  board: GeneratedFile | null
  /**
   * The schematic as `.kicad_sch` files, the root sheet first (it names the others in its sheets' `Sheetfile`), with symbols whose references
   * match the board's footprints (the KiCad importer links them by reference). Empty when the input had no schematic, or it could not be
   * converted (a note then says why, and the board comes in with a schematic drawn from its connections).
   */
  schematics: GeneratedFile[]
  /**
   * The design's rules as a `.kicad_pro` (JSON): its net classes, which nets are in which, and the board's design rules (clearances, least track
   * width, drill and via sizes), which KiCad keeps in the project file and not in the board. Read with the board. Absent or null: the project
   * starts with the editor's default rules.
   */
  project?: GeneratedFile | null
  /**
   * What did not come across exactly, in the user's terms: the user gave EAGLE or Altium files and never sees the KiCad ones, so a note never
   * names KiCad or its files.
   */
  notes: ForeignNote[]
  /** The program and version that wrote the input, as the report says it: "EAGLE 9.6.2", "Altium Designer". Null when the files do not say. */
  generator: string | null
}

/** The input is not a file of this tool, or is one this converter cannot read (damaged, a binary EAGLE 5 file): `message` is a sentence for the user. */
export class ForeignReadError extends Error {}

/** A converter of one tool's files. Throws `ForeignReadError` when nothing usable can be read; anything it can read but not convert is a note. */
export type ForeignConverter = (input: ForeignInput) => ConvertedDesign
