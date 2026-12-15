import type { ForeignFile } from "../foreign/types"
import { cp1252Text } from "./records"

// The `.PrjPcb`: an INI file listing the project's documents (`[DocumentN]` with `DocumentPath=`) and its settings, of which the converter reads
// the net identifier scope (`HierarchyMode`), which decides how ports and net labels join nets across sheets.

/** How Altium joins nets across sheets. */
export type NetScope = "automatic" | "flat" | "hierarchical" | "global" | "strict"

export interface AltiumProject {
  /** The documents in the project's order, as written (Windows separators turned to `/`). */
  documents: string[]
  scope: NetScope
  /** Every `[Design]` setting, by key. */
  design: Map<string, string>
  /** The project's parameters (`[ParameterN]`), for the title block. */
  parameters: Map<string, string>
  /** The schematics given, in the project's order; those it does not list after, in their own order. */
  order(files: ForeignFile[]): ForeignFile[]
}

const SCOPES: Record<string, NetScope> = { "0": "automatic", "1": "global", "2": "flat", "3": "hierarchical", "4": "strict" }

export function readPrjPcb(file: ForeignFile): AltiumProject {
  const utf8 = file.bytes[0] === 0xef && file.bytes[1] === 0xbb && file.bytes[2] === 0xbf
  const text = utf8 ? new TextDecoder().decode(file.bytes.subarray(3)) : cp1252Text(file.bytes)
  const sections = new Map<string, Map<string, string>>()
  let current = new Map<string, string>()
  sections.set("", current)
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    const head = /^\[(.+)\]$/.exec(line)
    if (head) {
      current = new Map()
      sections.set(head[1].toLowerCase(), current)
      continue
    }
    const eq = line.indexOf("=")
    if (eq > 0) current.set(line.slice(0, eq).trim().toLowerCase(), line.slice(eq + 1).trim())
  }
  const documents: string[] = []
  for (let i = 1; sections.has(`document${i}`); i++) {
    const p = sections.get(`document${i}`)!.get("documentpath")
    if (p) documents.push(p.replace(/\\/g, "/"))
  }
  const design = sections.get("design") ?? new Map<string, string>()
  const parameters = new Map<string, string>()
  for (let i = 1; sections.has(`parameter${i}`); i++) {
    const s = sections.get(`parameter${i}`)!
    const name = s.get("name")
    if (name) parameters.set(name, s.get("value") ?? "")
  }
  const scope = SCOPES[design.get("hierarchymode") ?? "0"] ?? "automatic"
  const base = (p: string) => (p.split("/").pop() ?? p).toLowerCase()
  const rank = (f: ForeignFile) => {
    const path = f.path.toLowerCase()
    let i = documents.findIndex((d) => path === d.toLowerCase() || path.endsWith(`/${d.toLowerCase()}`))
    if (i < 0) i = documents.findIndex((d) => base(d) === base(f.path))
    return i < 0 ? documents.length : i
  }
  return {
    documents,
    scope,
    design,
    parameters,
    order: (files) =>
      files
        .map((f, i) => ({ f, i, r: rank(f) }))
        .sort((a, b) => a.r - b.r || a.i - b.i)
        .map((x) => x.f),
  }
}
