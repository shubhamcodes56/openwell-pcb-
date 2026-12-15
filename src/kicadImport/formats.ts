// The design tools a project can be imported from. KiCad's files are read by the KiCad importer itself; Altium's and EAGLE's are converted to
// KiCad files first (`model/foreign/`) and then read the same way. The import button offers each with its own file picker, and a drop is told
// apart by the files it holds, so the choice in the menu only says which files to show: a KiCad zip picked from the EAGLE item still imports.

export type DesignFormat = "kicad" | "altium" | "eagle"

/** The tool's name as a sentence says it: "Imported from Altium". */
export const FORMAT_NAMES: Record<DesignFormat, string> = { kicad: "KiCad", altium: "Altium", eagle: "EAGLE" }

/** The working dialog's title: the tool once the files have said which (or the menu did), else what is known. */
export const importingTitle = (format?: DesignFormat) => (format ? `Importing from ${FORMAT_NAMES[format]}` : "Importing your design")

/** A source the import button offers. */
export interface ImportFormat {
  id: DesignFormat
  /** The menu's label. */
  label: string
  /** What to pick, in a few words under the label. */
  files: string
  /** What the file picker shows (the browser matches them whatever their case). */
  extensions: readonly string[]
}

export const KICAD_EXTENSIONS = [".kicad_pcb", ".kicad_sch", ".kicad_pro", ".kicad_dru", ".sch", ".lib", ".kicad_sym", ".pro", ".brd", ".zip"] as const
export const ALTIUM_EXTENSIONS = [".PrjPcb", ".PcbDoc", ".SchDoc", ".zip"] as const
export const EAGLE_EXTENSIONS = [".brd", ".sch", ".zip"] as const

export const IMPORT_FORMATS: readonly ImportFormat[] = [
  { id: "kicad", label: "KiCad", files: ".kicad_pro, .kicad_pcb or .kicad_sch, or the folder zipped", extensions: KICAD_EXTENSIONS },
  { id: "altium", label: "Altium Designer", files: ".PrjPcb with its .PcbDoc and .SchDoc, or the folder zipped", extensions: ALTIUM_EXTENSIONS },
  { id: "eagle", label: "EAGLE", files: ".brd and .sch, or the folder zipped. Fusion designs too, exported as EAGLE", extensions: EAGLE_EXTENSIONS },
]

/** Every extension any of them reads, for a picker that takes them all. */
export const ACCEPTED_EXTENSIONS = [...new Set(IMPORT_FORMATS.flatMap((f) => f.extensions))]

/** Whether a file's first bytes are EAGLE's XML (EAGLE 6 and later; EAGLE 5 and before wrote a binary file of its own). */
export function isEagleXml(head: Uint8Array): boolean {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(head.subarray(0, 1024))
  return /^\s*(?:﻿)?(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE\s+eagle[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<eagle[\s>]/i.test(text)
}

/**
 * A Git LFS pointer: the small text file a repository keeps in place of a file stored in Git LFS, which is what a download of the repository
 * without LFS (GitHub's Download ZIP among them) holds instead of the file.
 */
export function isLfsPointer(head: Uint8Array): boolean {
  if (head.length > 1024) return false
  return /^version https:\/\/(git-lfs\.github\.com|hawser\.github\.com)\/spec\/v1\r?\n/.test(new TextDecoder("utf-8", { fatal: false }).decode(head.subarray(0, 64)))
}

/** EAGLE 5's binary board or schematic: its first record's type, 0x10, is its first byte, which no text file starts with. */
export const isOldEagle = (head: Uint8Array) => head[0] === 0x10
