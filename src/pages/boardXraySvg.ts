import { PCB, copperColor, pourColor } from "../editor/theme"
import { traceD } from "../editor/pcb/traceGraphics"
import { mountingHoles, pictureMargin } from "../model/board"
import { isNpth, pcbPads, slotEnds, type WorldPad } from "../model/instances"
import { holeCentre } from "../model/padDistance"
import { onBoard } from "../model/partFlags"
import type { ZoneFill } from "../model/pour"
import { resolvedComponents } from "../model/ruleAreas"
import { pathsSvgPath } from "../model/shapes"
import { copperLayers, viaLayers } from "../model/stack"
import type { Project } from "../model/types"

/**
 * A board's X-ray, as the text of an SVG file: its copper, every layer, seen through a near-black board with its gold edge, in
 * the editor's layer colours (red top, blue bottom, each inner layer its own), with pads, vias and holes. The public board pages
 * show it beside the finished picture (`boardPreviewSvg`), and its Sketch view is this picture inverted to grey on white, so:
 *
 * - It is framed exactly as `boardPreviewSvg` frames a board (the board's box and 6% of its longer side round it), and drawn
 *   at the same pixel size, the two pictures line up when one is laid over the other.
 * - Outside the board is transparent, so a page can put it on any background.
 * - Pours are half see-through, so the planes of a many-layer board don't hide what is under them; traces, pads and vias are
 *   solid. Nothing but copper and holes: no silkscreen, labels, ratsnest or check marks.
 *
 * `pixelWidth` is the width the picture will be drawn at, for the edge's and the plating's widths in pixels.
 */

const n = (v: number) => String(Math.round(v * 1000) / 1000)
const pts = (ps: readonly { x: number; y: number }[]) => ps.map((p) => `${n(p.x)},${n(p.y)}`).join(" ")
const ringsD = (rings: readonly (readonly { x: number; y: number }[])[]) => rings.map((ring) => `M${ring.map((p) => `${n(p.x)},${n(p.y)}`).join("L")}Z`).join("")

/** How much of a pour shows through it: the rest is what lies under it. */
export const XRAY_POUR_OPACITY = 0.32

function padShape(p: WorldPad, fill: string): string {
  if (p.shape === "circle") return `<circle cx="${n(p.x)}" cy="${n(p.y)}" r="${n(p.width / 2)}" fill="${fill}"/>`
  if (p.rings && p.rings.length > 1) return `<path d="${ringsD(p.rings)}" fill-rule="evenodd" fill="${fill}"/>`
  if (p.shape === "polygon" && p.points) return `<polygon points="${pts(p.points)}" fill="${fill}"/>`
  const rx = p.shape === "pill" ? Math.min(p.width, p.height) / 2 : p.x7 ? (p.corner ?? 0) : Math.min(p.width, p.height) * 0.12
  return `<rect x="${n(p.x - p.width / 2)}" y="${n(p.y - p.height / 2)}" width="${n(p.width)}" height="${n(p.height)}" rx="${n(rx)}" fill="${fill}"/>`
}

/** A pad's hole: dark, ringed with plating when it is plated. */
function padHole(p: WorldPad, px: number): string {
  if (!p.holeDiameter) return ""
  const d = p.holeDiameter
  const plated = !isNpth(p)
  const sw = Math.min(d * 0.12, Math.max(0.05, 1.2 * px))
  const ends = slotEnds(p)
  if (!ends) {
    const at = holeCentre(p)
    return `<circle cx="${n(at.x)}" cy="${n(at.y)}" r="${n(d / 2)}" fill="${PCB.hole}"${plated ? ` stroke="${PCB.plating}" stroke-width="${n(sw)}"` : ""}/>`
  }
  const [a, b] = ends
  const line = (color: string, w: number) => `<line x1="${n(a.x)}" y1="${n(a.y)}" x2="${n(b.x)}" y2="${n(b.y)}" stroke="${color}" stroke-width="${n(w)}" stroke-linecap="round"/>`
  return plated ? line(PCB.plating, d + sw) + line(PCB.hole, d - sw) : line(PCB.hole, d)
}

export function boardXraySvg(project: Project, fills: readonly ZoneFill[], pixelWidth = 512): string {
  const b = project.board
  const minX = b.x - b.width / 2
  const minY = b.y - b.height / 2
  const pad = pictureMargin(b)
  const W = b.width + pad * 2
  const H = b.height + pad * 2
  const px = W / Math.max(1, pixelWidth)
  const layers = copperLayers(b)
  const parts = resolvedComponents(project).filter((c) => c.pcb.placed && onBoard(c))
  const pads = parts.flatMap((c) => pcbPads(c, layers.length))
  const closed = b.outline?.paths.filter((p) => p.closed) ?? []
  const open = b.outline?.paths.filter((p) => !p.closed) ?? []
  const edge = `stroke="${PCB.edge}" stroke-width="${n(Math.max(0.15, 2 * px))}" stroke-linejoin="round" stroke-linecap="round"`
  const shape = (paint: string) =>
    closed.length
      ? `<path d="${pathsSvgPath(closed)}" fill-rule="evenodd" ${paint}/>`
      : `<rect x="${n(minX)}" y="${n(minY)}" width="${n(b.width)}" height="${n(b.height)}" rx="${n(b.cornerRadius)}" ${paint}/>`
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${n(W)}" height="${n(H)}" viewBox="${n(minX - pad)} ${n(-(minY + b.height) - pad)} ${n(W)} ${n(H)}">`,
    `<g transform="scale(1,-1)">`,
    shape(`fill="${PCB.board}"`),
  ]
  // The bottom layer first and the top last, as the board would be seen from above if it were glass.
  for (const l of [...layers].reverse()) {
    const d = fills
      .filter((f) => f.layer === l)
      .map((f) => f.polygons.map(ringsD).join(""))
      .join("")
    if (d) out.push(`<path d="${d}" fill="${pourColor(l)}" fill-opacity="${XRAY_POUR_OPACITY}" fill-rule="evenodd"/>`)
    out.push(`<g fill="none" stroke="${copperColor(l)}" stroke-linecap="round" stroke-linejoin="round">`)
    for (const t of project.traces) {
      if (t.layer !== l) continue
      out.push(t.arc ? `<path d="${traceD(t)}" stroke-width="${n(t.width)}"/>` : `<polyline points="${pts(t.points)}" stroke-width="${n(t.width)}"/>`)
    }
    out.push(`</g>`)
    for (const p of pads) if (p.layers.length === 1 && p.layers[0] === l && !isNpth(p)) out.push(padShape(p, l === "top" ? PCB.pad : PCB.padBack))
  }
  for (const p of pads) if (p.layers.length >= 2 && !isNpth(p)) out.push(padShape(p, PCB.pad))
  for (const v of project.vias) {
    if (!viaLayers(b, v).length) continue
    out.push(`<circle cx="${n(v.x)}" cy="${n(v.y)}" r="${n(v.diameter / 2)}" fill="${PCB.via}"/><circle cx="${n(v.x)}" cy="${n(v.y)}" r="${n(v.drill / 2)}" fill="${PCB.hole}"/>`)
  }
  for (const p of pads) out.push(padHole(p, px))
  for (const h of mountingHoles(b)) {
    if (h.diameter > h.drill) out.push(`<circle cx="${n(h.x)}" cy="${n(h.y)}" r="${n(h.diameter / 2)}" fill="${PCB.pad}"/>`)
    out.push(`<circle cx="${n(h.x)}" cy="${n(h.y)}" r="${n(h.drill / 2)}" fill="${PCB.hole}"/>`)
  }
  out.push(shape(`fill="none" ${edge}`))
  if (open.length) out.push(`<path d="${pathsSvgPath(open)}" fill="none" ${edge}/>`)
  out.push(`</g></svg>`)
  return out.join("")
}
