import * as THREE from "three"
import { viaLayers } from "../../model/stack"
import type { BoardDef, CopperLayer, Trace, Via, Vec2 } from "../../model/types"
import { merged } from "./buildBoard"

// The glowing geometry for one net in the exploded 3D view: a tube along each of its traces, at its own copper layer's current
// (possibly exploded) Z, and a thin cylinder at each via spanning the Z's of every copper layer it reaches that is currently
// shown. Built fresh whenever the selected net, the explode amount or a layer's visibility changes (`rebuildHighlight` in
// boardScene.ts) — cheap, since it is one net's geometry, never the whole board's.

const TRACE_RADIUS_SCALE = 1.6
const VIA_RADIUS_SCALE = 0.55
const MIN_RADIUS = 0.05

export interface NetHighlightInput {
  traces: Trace[]
  vias: Via[]
}

interface NetHighlightGeometry {
  traces: THREE.BufferGeometry | null
  vias: THREE.BufferGeometry | null
}

/** A piecewise-straight curve through a trace's points, so the tube follows its actual bends rather than rounding them off. */
function traceCurve(points: readonly Vec2[], z: number): THREE.CurvePath<THREE.Vector3> {
  const path = new THREE.CurvePath<THREE.Vector3>()
  for (let i = 0; i < points.length - 1; i++) {
    const a = new THREE.Vector3(points[i].x, points[i].y, z)
    const b = new THREE.Vector3(points[i + 1].x, points[i + 1].y, z)
    path.add(new THREE.LineCurve3(a, b))
  }
  return path
}

function traceLength(points: readonly Vec2[]): number {
  let len = 0
  for (let i = 1; i < points.length; i++) len += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y)
  return len
}

function traceTube(points: readonly Vec2[], z: number, radius: number): THREE.BufferGeometry | null {
  if (points.length < 2) return null
  const curve = traceCurve(points, z)
  const segments = Math.max(points.length - 1, Math.round(traceLength(points) * 3))
  return new THREE.TubeGeometry(curve, segments, Math.max(MIN_RADIUS, radius), 8, false)
}

/** A thin plated-looking cylinder standing at a via's x/y, spanning `fromZ` to `toZ`. */
function viaCylinder(v: Via, fromZ: number, toZ: number): THREE.BufferGeometry | null {
  const height = Math.abs(fromZ - toZ)
  if (height < 1e-6) return null
  const r = Math.max(MIN_RADIUS, (v.diameter / 2) * VIA_RADIUS_SCALE)
  const g = new THREE.CylinderGeometry(r, r, height, 16, 1, true)
  g.rotateX(Math.PI / 2)
  g.translate(v.x, v.y, (fromZ + toZ) / 2)
  return g
}

/** A copper layer's current world Z, when it is shown; absent when its layer is hidden or has not been built yet. */
type LayerZ = ReadonlyMap<CopperLayer, number>

/**
 * The highlight geometry for one net's copper, at every copper layer's current world Z (`layerZ`, read from the layers'
 * meshes in the scene: `rebuildHighlight` in boardScene.ts). A trace on a layer that is hidden, or that the board does not
 * currently show a mesh for, is left out; a via is one cylinder spanning the shown layers it reaches furthest apart on, or
 * nothing when it touches fewer than two.
 */
export function netHighlightGeometry(board: BoardDef, copper: NetHighlightInput, layerZ: LayerZ): NetHighlightGeometry {
  const traceGeoms: THREE.BufferGeometry[] = []
  for (const t of copper.traces) {
    const z = layerZ.get(t.layer)
    if (z === undefined) continue
    const g = traceTube(t.points, z, (t.width / 2) * TRACE_RADIUS_SCALE)
    if (g) traceGeoms.push(g)
  }
  const viaGeoms: THREE.BufferGeometry[] = []
  for (const v of copper.vias) {
    const zs = viaLayers(board, v)
      .map((l) => layerZ.get(l))
      .filter((z): z is number => z !== undefined)
    if (zs.length < 2) continue
    const g = viaCylinder(v, Math.max(...zs), Math.min(...zs))
    if (g) viaGeoms.push(g)
  }
  return { traces: merged(traceGeoms), vias: merged(viaGeoms) }
}
