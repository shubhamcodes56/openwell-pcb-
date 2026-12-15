import { CellGrid } from "../lib/cellGrid"
import { boxesOverlap, round, type Box } from "../lib/geometry"
import { isNpth, maskSides, type WorldPad } from "./instances"
import { maskMargin } from "./padOpening"
import { padBox, padCopper } from "./padDistance"
import type { CopperItem } from "./pcb"
import { BOARD_SHAPE_OWNER, worldShapes } from "./shapeItems"
import { SHAPE_NAMES, shapeCopper, shapeInkBox, shapeShapeDistance, type ShapeCopper } from "./shapes"
import { designatorStrokes, getDesignators, SILK_WIDTH } from "./silk"
import { layerText, shownOf, worldTexts, type WorldText } from "./texts"
import type { PcbSide, Project, Vec2 } from "./types"
import { viaTentedOn } from "./viaRules"

// Silkscreen over copper the solder mask leaves bare (KiCad's `silk_over_copper`): the fab clips the ink where the mask opens, so a label
// placed on a pad or an untented via comes out with letters missing, or not at all. Text put on a pad and on a via with pcb_text passed
// every check and look said "Problems: none" (November 2026). A part's own outline over its own pads is not reported: footprints draw
// them so and fabs clip them as a matter of course, and a part crowding another's pads is the courtyard check's. What is reported is
// board text and the board's own silkscreen drawings over any exposed copper, and a part's texts (its designator, placed by the editor
// or by hand) over another part's.

/** How each finding ends: look leaves it off, naming only what covers what. */
export const SILK_CLIPPED = ": the fab clips silkscreen where the mask opens"

/** One silkscreen item over exposed copper: what it is, what it covers, and where. */
export interface SilkFinding {
  message: string
  at: Vec2
}

/** A silkscreen item as the check reads it: its ink as copper is read, the box of that ink, the part it belongs to (whose own pads it may cover), and its name. */
interface SilkInk {
  ink: ShapeCopper[]
  box: Box
  owner: string | null
  what: string
}

/** Bare copper under the mask: a pad's opening (its own margin round it) or an untented via's. */
interface Opening {
  copper: ShapeCopper
  /** How far past the copper the mask stands back. */
  margin: number
  box: Box
  owner: string | null
  name: string
  at: Vec2
}

const grow = (b: Box, d: number): Box => ({ minX: b.minX - d, minY: b.minY - d, maxX: b.maxX + d, maxY: b.maxY + d })

/** Lines drawn with a round pen as the edges of copper: a dot (a line of one point) is an edge of no length. */
const edgesOf = (lines: Vec2[][]): [Vec2, Vec2][] => lines.flatMap((line) => (line.length === 1 ? [[line[0], line[0]] as [Vec2, Vec2]] : line.slice(1).map((p, i) => [line[i], p] as [Vec2, Vec2])))

/** A text's ink and its box: its strokes as lines of the pen's width, a knockout's or an outline font's letters as filled rings, a text box's border. */
function textInkOf(project: Project, wt: WorldText): { ink: ShapeCopper[]; box: Box } | null {
  const t = layerText(project, wt)
  if (!t) return null
  const ink: ShapeCopper[] = []
  if (t.strokes.length) ink.push({ edges: edgesOf(t.strokes), half: t.pen / 2, fill: [] })
  for (const polygon of t.fills) ink.push({ edges: polygon.flatMap((ring) => ring.map((p, i) => [p, ring[(i + 1) % ring.length]] as [Vec2, Vec2])), half: 0, fill: polygon })
  if (t.border) ink.push({ edges: edgesOf([[...t.border.points, t.border.points[0]]]), half: t.border.width / 2, fill: [] })
  return { ink, box: t.box }
}

/** The silkscreen of one side the check reads: texts, the editor's designators and the board's drawings. */
function silkOn(project: Project, side: PcbSide): SilkInk[] {
  const layer = side === "top" ? "F.SilkS" : "B.SilkS"
  const refOf = new Map(project.components.map((c) => [c.id, c.ref]))
  const out: SilkInk[] = []
  for (const wt of worldTexts(project)) {
    if (!wt.placed || wt.hidden || wt.layer !== layer) continue
    const inked = textInkOf(project, wt)
    if (!inked) continue
    const part = wt.component ? refOf.get(wt.component.id) : undefined
    const shown = shownOf(project, wt).trim()
    const what = !part ? `Silkscreen text "${shown}"` : wt.kind === "reference" ? `${part}'s designator` : wt.kind === "value" ? `${part}'s value text` : `${part}'s text "${shown}"`
    out.push({ ...inked, owner: wt.component?.id ?? null, what })
  }
  for (const d of getDesignators(project).values()) {
    if (d.side !== side) continue
    const edges = edgesOf(designatorStrokes(d))
    if (edges.length) out.push({ ink: [{ edges, half: SILK_WIDTH / 2, fill: [] }], box: d.box, owner: d.componentId, what: `${d.text}'s designator` })
  }
  for (const s of worldShapes(project)) {
    if (s.owner !== BOARD_SHAPE_OWNER || !s.placed || s.shape.layer !== layer) continue
    out.push({ ink: [shapeCopper(s.shape)], box: shapeInkBox(s.shape), owner: null, what: `A silkscreen ${s.dim ? "dimension" : SHAPE_NAMES[s.shape.type].toLowerCase()}` })
  }
  return out
}

/** The copper the mask leaves bare on one side: pads that open the mask there, and vias not tented there. */
function openingsOn(project: Project, items: CopperItem[], side: PcbSide): Opening[] {
  const refOf = new Map(project.components.map((c) => [c.id, c.ref]))
  const vias = new Map(project.vias.map((v) => [v.id, v]))
  const padName = (pad: WorldPad) => {
    const ref = refOf.get(pad.componentId)
    return ref ? `${ref}.${pad.padNumber ?? pad.pin ?? "?"}'s pad` : "a mounting hole's pad"
  }
  const out: Opening[] = []
  for (const it of items) {
    if (it.kind === "pad") {
      if (isNpth(it.pad) || !maskSides(it.pad).includes(side)) continue
      const margin = maskMargin(it.pad, project.rules)
      out.push({ copper: padCopper(it.pad), margin, box: grow(padBox(it.pad), Math.max(margin, 0)), owner: it.pad.componentId, name: padName(it.pad), at: { x: it.pad.x, y: it.pad.y } })
    } else if (it.kind === "via") {
      const via = vias.get(it.viaId)
      if (!via || !it.layers.includes(side) || viaTentedOn(project.rules, via, side)) continue
      const margin = project.rules.maskExpansion
      out.push({ copper: { edges: [[it.at, it.at]], half: it.diameter / 2, fill: [] }, margin, box: grow(it.box, Math.max(margin, 0)), owner: null, name: `an untented via at (${round(it.at.x, 2)}, ${round(it.at.y, 2)})`, at: it.at })
    }
  }
  return out
}

/**
 * Silkscreen over copper the mask leaves bare, one finding for each silkscreen item, naming the first few pads or vias it reaches into
 * the opening of. `items` are the board's copper as the checks read it (`analyzePcb`).
 */
export function silkOverCopper(project: Project, items: CopperItem[]): SilkFinding[] {
  const findings: SilkFinding[] = []
  for (const side of ["top", "bottom"] as const) {
    const silk = silkOn(project, side)
    if (!silk.length) continue
    const openings = openingsOn(project, items, side)
    if (!openings.length) continue
    const grid = new CellGrid(4)
    openings.forEach((o, i) => grid.add(i, o.box))
    for (const s of silk) {
      const hits: Opening[] = []
      for (const i of grid.near(s.box)) {
        const o = openings[i]
        // A part's own pads are its land's: its texts beside them are its maker's business, as its outline is.
        if (s.owner !== null && o.owner === s.owner) continue
        if (!boxesOverlap(s.box, o.box)) continue
        // Ink on the copper, or in the margin the mask stands back by round it (none where the margin is negative and the mask covers the pad's rim).
        const reach = Math.max(o.margin, 0)
        if (s.ink.some((ink) => shapeShapeDistance(ink, o.copper, reach + 1e-3) < Math.max(reach - 1e-6, 1e-9))) hits.push(o)
      }
      if (!hits.length) continue
      const names = hits.slice(0, 3).map((o) => o.name)
      const over = `${names.join(", ")}${hits.length > 3 ? ` and ${hits.length - 3} more` : ""}`
      findings.push({ message: `${s.what} is over ${over}${SILK_CLIPPED}`, at: hits[0].at })
    }
  }
  return findings
}
