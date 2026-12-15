// Altium's text conventions, shared by the board and the schematic: its overbar and the references KiCad accepts.

/**
 * Altium's overbar, a backslash after each character under the bar (`R\E\S\E\T\`), as KiCad's `~{RESET}`. A text with no backslash is as it was.
 */
export function overbar(s: string): string {
  if (!s.includes("\\")) return s
  let out = ""
  let run = ""
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === "\\") continue
    if (s[i + 1] === "\\") run += c
    else {
      if (run) {
        out += `~{${run}}`
        run = ""
      }
      out += c
    }
  }
  if (run) out += `~{${run}}`
  return out
}

/** A designator as a KiCad reference: KiCad wants letters before the number, so one that is only a number gets `UNK` before it, as KiCad's importer does. */
export function kicadReference(designator: string): string {
  const d = designator.trim()
  if (!d) return ""
  return /^[0-9]+$/.test(d) ? `UNK${d}` : d
}
