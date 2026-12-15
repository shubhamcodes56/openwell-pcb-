import { round, snap } from "../lib/geometry"
import { blockFrames, contentsOf, type BlockFrame } from "./blocks"
import { getConnectivity } from "./connectivityCache"
import { moveDrawing, updateDrawings } from "./drawings"
import { findPart } from "./library"
import { holds, paperName, paperOf, sheetDrawingBox, sheetItemBoxes, smallerSizes } from "./paper"
import { dragSelection } from "./schematicEdit"
import { fitSheetPaper } from "./sheetOps"
import { mergeSheetView, sheetView, symbolsOnSheet, syncCopies, useAt } from "./sheets"
import { SCH_GRID } from "./symbols"
import { BLOCK_GAP, pageTarget } from "./tidy"
import { packRows } from "./tidy/flow"
import type { Project, SheetPaper, Vec2 } from "./types"

// Blocks moved whole to new places on their sheet, as dragging each by its title does: what `arrange_blocks` puts in rows, and what
// fitting a page packs onto a smaller one.

const snapSch = (n: number) => round(snap(n, SCH_GRID))

/** Clear of everything on the sheet, where blocks wait between their old places and their new ones. */
const STAGING_MARGIN = 10

/** The blocks moved whole by `delta`, as dragging a title moves one: refused, with why, where the move would join or cut nets. */
function moveWhole(project: Project, blockIds: string[], delta: Vec2): { project: Project } | { error: string } {
  const held = contentsOf(project, blockIds)
  const moved = dragSelection(project, held, delta, { conn: getConnectivity })
  if (!moved.ok) return { error: moved.message }
  return { project: updateDrawings(moved.project, held.drawings, (d) => moveDrawing(d, delta)) }
}

/**
 * The blocks of a sheet view moved whole so each frame's top-left corner lands on its target (snapped to the grid); blocks not named stay.
 * One at a time, one dropped on its new place could land on another not moved yet (a pin on its wire, a stray part in line), so with more
 * than one to move they first go together, as they stand, clear of everything (the sheet and the targets alike), and then each to its
 * place, where nothing is any more. Refused whole, with why, where any move would join or cut nets.
 */
export function moveBlocksTo(project: Project, targets: Map<string, Vec2>): { project: Project; moved: string[] } | { error: string } {
  const frames = blockFrames(project)
  const deltaOf = (f: BlockFrame): Vec2 => {
    const t = targets.get(f.id)!
    return { x: snapSch(t.x - f.box.minX), y: snapSch(t.y - f.box.maxY) }
  }
  const moving = frames.filter((f) => {
    if (!targets.has(f.id)) return false
    const d = deltaOf(f)
    return d.x !== 0 || d.y !== 0
  })
  if (!moving.length) return { project, moved: [] }
  let next = project
  if (moving.length > 1) {
    const sheet = sheetDrawingBox(project)!
    const right = Math.max(sheet.maxX, ...moving.map((f) => targets.get(f.id)!.x + f.box.maxX - f.box.minX))
    const from = Math.min(...moving.map((f) => f.box.minX))
    const staged = moveWhole(next, moving.map((f) => f.id), { x: snapSch(right + STAGING_MARGIN - from), y: 0 })
    if ("error" in staged) return staged
    next = staged.project
  }
  for (const f of moving) {
    const now = blockFrames(next).find((x) => x.id === f.id)
    if (!now) return { error: `${f.name} lost its frame on the way.` }
    const moved = moveWhole(next, [f.id], deltaOf(now))
    if ("error" in moved) return { error: `moving ${f.name}, ${moved.error}` }
    next = moved.project
  }
  return { project: next, moved: moving.map((f) => f.id) }
}

/**
 * The block frames of a sheet in the order a reader takes them: row by row from the top, a row being the frames that start above the
 * bottom of the first of it, then left to right, a frame stacked under another after it.
 */
export function framesInReadingOrder(frames: BlockFrame[]): BlockFrame[] {
  const rest = [...frames].sort((a, b) => b.box.maxY - a.box.maxY || a.box.minX - b.box.minX)
  const out: BlockFrame[] = []
  while (rest.length) {
    let bottom = rest[0].box.minY
    const row: BlockFrame[] = []
    for (let i = 0; i < rest.length; ) {
      if (rest[i].box.maxY > bottom + 1e-6) {
        bottom = Math.min(bottom, rest[i].box.minY)
        row.push(...rest.splice(i, 1))
      } else i++
    }
    out.push(...row.sort((a, b) => a.box.minX - b.box.minX || b.box.maxY - a.box.maxY))
  }
  return out
}

/**
 * What moving every block of a sheet view whole would leave behind, in words for a reply: its sheet symbols, the parts in no block
 * (wherever they sit, inside a frame too: a part `arrange_blocks` left in one would stay as the frame moved away), wire or labels that
 * run between blocks, and drawings outside every frame. Null when a block holds each thing drawn.
 */
export function leftBehind(view: Project): string | null {
  const frames = blockFrames(view)
  if (!frames.length) return "the sheet has no blocks"
  if (view.sheetSymbols?.length && symbolsOnSheet(view, useAt(view, view.scope ?? "").sheet).length) return "its sheet symbols would be left behind"
  const held = contentsOf(view, frames.map((f) => f.id))
  const [parts, wires, labels, drawings] = [held.components, held.wires, held.labels, held.drawings].map((ids) => new Set(ids))
  const loose = view.components.filter((c) => !parts.has(c.id))
  const named = loose.filter((c) => !findPart(c.partId)?.powerNet).map((c) => c.ref)
  const said = [
    named.length ? `${named.slice(0, 6).join(", ")}${named.length > 6 ? ` and ${named.length - 6} more` : ""} (in no block)` : loose.length ? "power ports of no block" : "",
    view.wires.some((w) => !wires.has(w.id)) || view.labels.some((l) => !labels.has(l.id)) ? "wire or labels between blocks" : "",
    (view.drawings ?? []).some((d) => !drawings.has(d.id)) ? "drawings outside the frames" : "",
  ].filter(Boolean)
  return said.length ? `${said.join(", ")} would be left behind` : null
}

/**
 * The blocks of a sheet view packed onto a page as a whole-sheet Tidy packs them (in rows from the frame's top-left, a short frame under
 * the one before it, clear of the title block), in the order they are read now, each moved whole; their insides are not redrawn. Or why
 * not, in words for a reply: the sheet has anything a block doesn't hold (`leftBehind`), the blocks don't fit on the page, or a move
 * would join or cut nets.
 */
export function packBlocksOnPage(view: Project, paper: SheetPaper): Project | string {
  const behind = leftBehind(view)
  if (behind) return behind
  const order = framesInReadingOrder(blockFrames(view))
  const { corner, target } = pageTarget(paper)
  const packed = packRows(
    order.map((f) => ({ id: f.id, width: round(f.box.maxX - f.box.minX), height: round(f.box.maxY - f.box.minY) })),
    BLOCK_GAP,
    true,
    undefined,
    target,
  )
  const targets = new Map<string, Vec2>()
  for (const [id, p] of packed) targets.set(id, { x: round(corner.x + p.x), y: round(corner.y + p.y) })
  const moved = moveBlocksTo(view, targets)
  if ("error" in moved) return `moving the blocks would change connections (${moved.error})`
  return sheetItemBoxes(moved.project).every((b) => holds(paper, b)) ? moved.project : `the blocks don't fit on ${paperName(paper)} even packed`
}

/**
 * Fit to drawing that may move the blocks: where the drawing needs a page bigger than its family's standard one (A4, ANSI A, US Letter or
 * Legal) as it is drawn, its blocks packed onto the smallest page from that standard one up that they fit (`packBlocksOnPage`), in the
 * order they are read, and the page placed around them. A drawing a little too big for A4 (rows an assistant made too wide, a page Tidy
 * grew for one block) goes back on A4 rather than on A3, twice its area. When no smaller page takes them, why, for the reply (fitting
 * then grows the page round the drawing). Null when it needs no bigger page.
 */
export function packOntoSmallerPage(project: Project, path: string): { project: Project } | { why: string } | null {
  const use = useAt(project, path)
  const fitted = paperOf(fitSheetPaper(project, use.path), use.sheet)
  const sizes = smallerSizes(fitted)
  const view = sheetView(project, use.path)
  const box = sheetDrawingBox(view)
  if (!box || !sizes.length) return null
  // What would be left behind is the same on any page.
  const behind = leftBehind(view)
  if (behind) return { why: behind }
  let why = ""
  for (const size of sizes) {
    // The page with packing starting at the drawing's top-left corner, so the blocks stay about where they were.
    const at0: SheetPaper = { size, ...(fitted.portrait ? { portrait: true as const } : {}), x: 0, y: 0 }
    const { corner } = pageTarget(at0)
    const paper: SheetPaper = { ...at0, x: snapSch(box.minX - corner.x), y: snapSch(box.maxY - corner.y) }
    const packed = packBlocksOnPage(view, paper)
    if (typeof packed === "string") why = packed
    else return { project: fitSheetPaper(syncCopies(mergeSheetView(project, view, packed), use.path), use.path, [size]) }
  }
  return { why }
}
