import type { OnePart } from "./project"

// The Altium download is the editor's Altium export of the part as a project of its own (`export/altium`): a `.PrjPcb`, a `.SchDoc`
// with every unit of the part placed, and a `.PcbDoc` with its footprint on a board just big enough for it. The export writes no
// `.SchLib` or `.PcbLib`; Altium makes them from the documents (Design » Make Schematic Library, Design » Make PCB Library), which is
// what the README says to do. Nothing here has been opened in Altium Designer yet; KiCad's own Altium importer reads the files.

export interface AltiumLibraryFiles {
  files: Record<string, string | Uint8Array>
  notes: string[]
}

export async function altiumLibraryFiles(one: OnePart, name: string): Promise<AltiumLibraryFiles> {
  const { altiumFiles } = await import("../altium")
  const written = await altiumFiles({ ...one.project, name })
  return {
    files: written.files,
    // Only what the export says of the part itself: nets, libraries and 3D models are the README's to say (a model is a link there).
    notes: written.notes.filter((n) => !/^Nets that the schematic does not name|^Every part carries its symbol|^3D models are not in the board/.test(n)),
  }
}
