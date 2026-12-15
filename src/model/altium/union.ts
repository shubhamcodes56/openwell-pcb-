import { Clipper, Clipper64, ClipType, FillRule, PolyTree64, type Path64, type PolyPath64 } from "@countertype/clipper2-ts"
import type { Vec } from "./pcbDoc"

// The union of rings, as regions of an outline and its holes. The converter joins Altium's keep-outs with it: Altium draws a keep-out line as
// many tracks on the Keep-Out layer (one board has 8,319), each of which would otherwise be a rule area of its own.

/** Clipper's integer unit: a ten-thousandth of a millimetre. */
const SCALE = 1e4

const toPath = (ring: Vec[]): Path64 => ring.map((p) => ({ x: Math.round(p.x * SCALE), y: Math.round(p.y * SCALE) }))
const toRing = (path: Path64): Vec[] => path.map((p) => ({ x: p.x / SCALE, y: p.y / SCALE }))

function collect(node: PolyPath64, out: Vec[][][]) {
  for (let i = 0; i < node.count; i++) {
    const outer = node.child(i)
    if (!outer.poly) continue
    const region: Vec[][] = [toRing(outer.poly)]
    for (let j = 0; j < outer.count; j++) {
      const hole = outer.child(j)
      if (hole.poly) region.push(toRing(hole.poly))
      collect(hole, out)
    }
    out.push(region)
  }
}

/** The rings joined where they overlap or touch, each region its outline then its holes. */
export function unionRegions(rings: Vec[][]): Vec[][][] {
  const paths = rings.filter((r) => r.length >= 3).map((r) => {
    const p = toPath(r)
    return Clipper.isPositive(p) ? p : [...p].reverse()
  })
  if (!paths.length) return []
  const tree = new PolyTree64()
  const c = new Clipper64()
  c.addSubject(paths)
  c.execute(ClipType.Union, FillRule.NonZero, tree)
  const out: Vec[][][] = []
  collect(tree, out)
  return out
}
