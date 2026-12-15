import { isSchematicPart } from "../../model/instances"
import { findPart } from "../../model/library"
import { sheetUses } from "../../model/sheets"
import type { Project } from "../../model/types"

// What a sheet symbol says under its rectangle about the sheet it stands for: its page number (the title block's Sheet N), how many
// parts are on it, and how many uses the sheet has. Worked out from the whole project once per project object, so a drag on the
// parent sheet redraws nothing.

export interface SheetSymbolInfo {
  /** The use's page, as the title block numbers it. */
  page: string
  /** Parts on that use, by reference (a part's units are one), power ports and virtual symbols left out. */
  parts: number
  /** How many uses the sheet it stands for has. */
  uses: number
}

const cache = new WeakMap<Project, Map<string, SheetSymbolInfo>>()

function infoOf(whole: Project): Map<string, SheetSymbolInfo> {
  const hit = cache.get(whole)
  if (hit) return hit
  const uses = sheetUses(whole)
  const copies = new Map<string, number>()
  for (const u of uses) copies.set(u.sheet, (copies.get(u.sheet) ?? 0) + 1)
  // A part belongs to a use by its `inst`: one pass over the parts counts every use's. A part is counted as the BOM counts it, once by its
  // reference (a quad op-amp's four units are one part), and power ports and virtual symbols (`#FLG`) not at all.
  const refs = new Map<string, Set<string>>()
  for (const c of whole.components) {
    const part = findPart(c.partId)
    if (!isSchematicPart(part) && !part?.unitOf) continue
    const inst = c.inst ?? ""
    ;(refs.get(inst) ?? refs.set(inst, new Set()).get(inst)!).add(c.ref)
  }
  const out = new Map(uses.map((u) => [u.path, { page: u.page, parts: refs.get(u.path)?.size ?? 0, uses: copies.get(u.sheet) ?? 1 }] as const))
  cache.set(whole, out)
  return out
}

/** What the sheet symbol of the use at `path` says about its sheet; null for a path that is no use (a symbol whose sheet was refused). */
export const sheetSymbolInfo = (whole: Project, path: string): SheetSymbolInfo | null => infoOf(whole).get(path) ?? null

/** The line under a sheet symbol: `Sheet 2 · 9 parts`, with `· used ×3` for a sheet used more than once. */
export function sheetSymbolCaption(info: SheetSymbolInfo): string {
  const parts = info.parts ? ` · ${info.parts} part${info.parts === 1 ? "" : "s"}` : ""
  return `Sheet ${info.page}${parts}${info.uses > 1 ? ` · used ×${info.uses}` : ""}`
}
