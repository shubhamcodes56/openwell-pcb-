import { DEFAULT_MASK_COLOR, boardColors, mountingHoles, pictureMargin } from "../model/board"
import { componentFootprint, isNpth, pcbCourtyardRing, pcbPads } from "../model/instances"
import { outlineGeometry, outlineRegionsAt, pointInRing } from "../model/outline"
import { onBoard } from "../model/partFlags"
import { resolvedComponents } from "../model/ruleAreas"
import type { Project, Vec2 } from "../model/types"
import { partBlock } from "./bodies"
import { BOARD_VIEW_3D_VERSION, type BoardView3D } from "./format"

export { BOARD_VIEW_3D_VERSION, isBoardView3D, type BoardView3D } from "./format"

/** Holes smaller than this are left to the picture: they would add triangles and nothing anyone sees at this scale. */
const MIN_HOLE = 1.5
const MAX_HOLES = 96
/** A part's block is its courtyard less this much each side (or less, on a small part), the margin a courtyard keeps round the body. */
const COURTYARD_MARGIN = 0.25
/** Board outlines flattened to a twentieth of a millimetre: as smooth as the picture on it. */
const OUTLINE_TOLERANCE = 0.05

const r2 = (v: number) => Math.round(v * 100) / 100
const flat = (ring: readonly Vec2[]) => ring.flatMap((p) => [r2(p.x), r2(p.y)])

/** A rectangle with rounded corners, counter-clockwise, as a ring. */
function roundedRect(cx: number, cy: number, w: number, h: number, radius: number): Vec2[] {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2))
  if (r < 0.01) return [{ x: cx - w / 2, y: cy - h / 2 }, { x: cx + w / 2, y: cy - h / 2 }, { x: cx + w / 2, y: cy + h / 2 }, { x: cx - w / 2, y: cy + h / 2 }]
  const out: Vec2[] = []
  const corners = [
    [cx + w / 2 - r, cy - h / 2 + r, -90],
    [cx + w / 2 - r, cy + h / 2 - r, 0],
    [cx - w / 2 + r, cy + h / 2 - r, 90],
    [cx - w / 2 + r, cy - h / 2 + r, 180],
  ] as const
  for (const [x, y, start] of corners) {
    for (let i = 0; i <= 6; i++) {
      const a = ((start + (i * 90) / 6) * Math.PI) / 180
      out.push({ x: x + r * Math.cos(a), y: y + r * Math.sin(a) })
    }
  }
  return out
}

/** A circle as a clockwise ring (a hole). */
function circleRing(cx: number, cy: number, radius: number): Vec2[] {
  const n = radius > 3 ? 32 : 20
  return Array.from({ length: n }, (_, i) => {
    const a = (-i / n) * Math.PI * 2
    return { x: cx + radius * Math.cos(a), y: cy + radius * Math.sin(a) }
  })
}

/** The shortest distance from a point to a ring's edges. */
function distanceToRing(p: Vec2, ring: readonly Vec2[]): number {
  let best = Infinity
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]
    const b = ring[(i + 1) % ring.length]
    const dx = b.x - a.x
    const dy = b.y - a.y
    const len2 = dx * dx + dy * dy
    const t = len2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0
    best = Math.min(best, Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy)))
  }
  return best
}

export function boardView3dData(project: Project): BoardView3D {
  const b = project.board
  const minX = b.x - b.width / 2
  const minY = b.y - b.height / 2
  const regions = outlineGeometry(b)?.regions.length
    ? outlineRegionsAt(b, OUTLINE_TOLERANCE).map((r) => ({ outer: r.outer, holes: [...r.holes] }))
    : [{ outer: roundedRect(b.x, b.y, b.width, b.height, b.cornerRadius), holes: [] as Vec2[][] }]

  const placed = resolvedComponents(project).filter((c) => c.pcb.placed && onBoard(c))

  // Drilled holes big enough to see through: the board's own mounting holes and the parts' unplated ones, each wholly inside
  // one piece of board and clear of its edges and of the holes already cut.
  const drilled: { x: number; y: number; r: number }[] = [
    ...mountingHoles(b).map((h) => ({ x: h.x, y: h.y, r: h.drill / 2 })),
    ...placed.flatMap((c) => pcbPads(c).filter((p) => isNpth(p) && (p.holeDiameter ?? 0) >= MIN_HOLE && !p.slotLength).map((p) => ({ x: (p.hole ?? p).x, y: (p.hole ?? p).y, r: p.holeDiameter! / 2 }))),
  ]
  const cut: { x: number; y: number; r: number }[] = []
  for (const h of drilled) {
    if (cut.length >= MAX_HOLES || h.r * 2 < MIN_HOLE) continue
    const region = regions.find((r) => pointInRing(h, r.outer) && !r.holes.some((hole) => pointInRing(h, hole)))
    if (!region) continue
    if (distanceToRing(h, region.outer) < h.r + 0.3 || region.holes.some((hole) => distanceToRing(h, hole) < h.r + 0.3)) continue
    if (cut.some((o) => Math.hypot(o.x - h.x, o.y - h.y) < o.r + h.r + 0.3)) continue
    cut.push(h)
    region.holes.push(circleRing(h.x, h.y, h.r))
  }

  const parts: number[][] = []
  for (const c of placed) {
    const fp = componentFootprint(c)
    if (!fp || fp.noCourtyard) continue
    const ring = pcbCourtyardRing(c)
    if (!ring) continue
    const [a, q, , z] = ring
    const along = Math.hypot(q.x - a.x, q.y - a.y)
    const across = Math.hypot(z.x - a.x, z.y - a.y)
    const inset = (side: number) => Math.min(COURTYARD_MARGIN, side * 0.12)
    const width = along - 2 * inset(along)
    const depth = across - 2 * inset(across)
    const block = partBlock({
      footprint: c.footprint,
      ref: c.ref,
      width,
      depth,
      throughHole: fp.pads.some((p) => p.layer === "through" || !!p.holeDiameter),
    })
    if (!block || width < 0.1 || depth < 0.1) continue
    const cx = ring.reduce((s, p) => s + p.x, 0) / 4
    const cy = ring.reduce((s, p) => s + p.y, 0) / 4
    const rot = Math.round(((Math.atan2(q.y - a.y, q.x - a.x) * 180) / Math.PI) * 10) / 10
    parts.push([r2(cx), r2(cy), r2(width), r2(depth), rot, block.height, c.pcb.side === "bottom" ? 1 : 0, block.body, block.round ? 1 : 0])
  }

  return {
    v: BOARD_VIEW_3D_VERSION,
    box: [r2(minX), r2(minY), r2(minX + b.width), r2(minY + b.height)],
    margin: r2(pictureMargin(b)),
    thickness: r2(b.thickness > 0.1 && b.thickness < 10 ? b.thickness : 1.6),
    mask: /^#[0-9a-f]{6}$/i.test(boardColors(b).mask) ? boardColors(b).mask : DEFAULT_MASK_COLOR,
    shapes: regions.filter((r) => r.outer.length >= 3).map((r) => ({ outer: flat(r.outer), holes: r.holes.filter((h) => h.length >= 3).map(flat) })),
    parts,
  }
}
