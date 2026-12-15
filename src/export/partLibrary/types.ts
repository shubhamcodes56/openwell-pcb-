import type { PartIndexPart } from "@cherryblossom/api-contract"

// A one-part library for another tool, made from a part the parts index stores whole (the website's
// `/parts/<slug>` pages offer them as downloads): KiCad's symbol and footprint files, an Altium
// project to make a library from, or an EAGLE library. What each holds and why is in `index.ts`.

export type PartLibraryFormat = "kicad" | "altium" | "eagle"

export const PART_LIBRARY_FORMATS: readonly PartLibraryFormat[] = ["kicad", "altium", "eagle"]

/** A file of KiCad's own libraries, as the parts index keeps it. */
export interface KicadLibraryFile {
  /** Its id in KiCad's libraries: `Regulator_Linear:AMS1117-3.3`, `Package_TO_SOT_SMD:SOT-223-3_TabPin2`. */
  ref: string
  /** The file whole, as KiCad ships it. */
  text: string
  /** The licence the index stored with it (SPDX). */
  license: string | null
  /** Where the file is at its source, for the README. */
  url?: string | null
}

/** A 3D model the part names, as a link; a KiCad download carries the file too when `file` is given (see the README). */
export interface ModelLink {
  /** The file's name, `SOT-223.step`. */
  name: string
  /** Where to get it. */
  url: string
  license: string | null
  /** The STEP file itself, for a KiCad download to carry: the website gives it only when it is small enough for a function's response. */
  file?: Uint8Array
}

/** Where a piece of a download came from when it isn't the part record's own (the board corpus's pick for the part). */
export interface PieceOrigin {
  /** Its id where it came from: `kicad:Device:LED`, `sym:<hash>` (a board's drawing), `kicad:LED_THT:LED_D5.0mm`. */
  ref: string
  /** In words, for the README: "KiCad's library: Device:LED (release 10.0.7)", "the schematic of user/repo at abc1234 (Device:LED)". */
  from: string
  /** SPDX, or null when the source states none: such a piece is not passed on (`DOWNLOAD_WITHOUT_LICENCE`). */
  license: string | null
  /** The credit its source asks for. */
  credit: string
  /** One of KiCad's own library files. */
  kicad: boolean
}

/** Which sources a download may be made from: the website's switches. */
export interface DownloadRules {
  /** A part whose pins and land are EasyEDA's (LCSC's) records. */
  easyeda: boolean
  /** A part, or a piece of one, from KiCad's libraries. */
  kicad: boolean
}

/** Everything a part's library is made from. */
export interface PartLibrarySource {
  /** The part as the parts index stores it whole (`readIndexPart`): pins, land, where it came from. */
  part: PartIndexPart
  /**
   * KiCad's own files, for a part of KiCad's libraries: its symbol, the symbol that one `extends`, and its footprint. Absent for a
   * supplier's record, which has no drawing of its own beyond its pins and land.
   */
  kicad?: { symbol?: KicadLibraryFile; base?: KicadLibraryFile; footprint?: KicadLibraryFile }
  /** Its 3D model, when the index links one. */
  model?: ModelLink | null
  /** The page the part is on, for the README: `https://www.trycherryblossom.com/parts/ams1117-3-3`. */
  pageUrl?: string
  /**
   * Where the symbol and the footprint come from when they are not the part record's own: the board corpus's pair for the part,
   * checked pin for pad. `part`'s pins and land are then the pair's, `kicad` holds the
   * pair's files where they are KiCad text, and the README credits these pieces, never the record.
   */
  origin?: { symbol: PieceOrigin; footprint: PieceOrigin; footprintName?: string }
}

/** One piece of a download and where it came from, for the README and the licence check. */
export interface Piece {
  /** `symbol`, `footprint`, `3D model`. */
  what: string
  /** Who made it, in words: "KiCad's library (Regulator_Linear:AMS1117-3.3, release 10.0.7)". */
  from: string
  /** SPDX licence, or null when the source states none. */
  license: string | null
  /** The credit the source asks for. */
  credit: string
  /** How it was changed on the way, in words, when it was. */
  changed?: string
}

export interface PartLibrary {
  format: PartLibraryFormat
  /** The folder the files go in, and the zip's name without `.zip`: `ams1117-3.3-kicad`. */
  folder: string
  /** File path inside the folder to its bytes or text. The README is among them. */
  files: Record<string, string | Uint8Array>
  /** What didn't come across as it is, in sentences (also in the README). */
  notes: string[]
  pieces: Piece[]
}
