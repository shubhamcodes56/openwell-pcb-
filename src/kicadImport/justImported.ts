import type { DesignFormat } from "./formats"

// A project an import has just made opens at once, and the editor then says so in one line
// (`ImportedNote`). The import screen marks the project here before it navigates, and the editor takes
// the mark when the project opens: in this tab's session, so it survives the page load into the editor
// and is shown once.

const KEY = "cherryblossom:editor:kicad-just-imported"
const FORMATS: readonly DesignFormat[] = ["kicad", "altium", "eagle"]

/** Mark the project an import just made, with the tool its files were from. */
export function markJustImported(projectId: string, format: DesignFormat = "kicad") {
  try {
    sessionStorage.setItem(KEY, `${format}:${projectId}`)
  } catch {
    // storage blocked: the project opens all the same, without the line
  }
}

/** The tool the project was just imported from, or null when it was not just made by an import; the mark is taken, so it is said once. */
export function takeJustImported(projectId: string): DesignFormat | null {
  try {
    const mark = sessionStorage.getItem(KEY) ?? ""
    const at = mark.indexOf(":")
    const format = mark.slice(0, at) as DesignFormat
    if (at < 0 || mark.slice(at + 1) !== projectId || !FORMATS.includes(format)) return null
    sessionStorage.removeItem(KEY)
    return format
  } catch {
    return null
  }
}
