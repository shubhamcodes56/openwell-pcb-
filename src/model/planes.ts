import { boardAreaMm2, signedArea } from "./outline"
import { copperLayers, layerType } from "./stack"
import type { CopperLayer, Project } from "./types"
import { isWholeBoardPour, zoneLayers, zoneRings } from "./zones"

/** How much of the board one net's pour has to cover on an inner layer for the layer to be a plane. */
export const PLANE_SHARE = 0.5

/**
 * The inner copper layers that are planes, which the autorouter runs no track along (a through via still goes through them, and a pad of
 * the plane's net joins it by one): those the stack calls `power` (KiCad's layer type), and those where one net's pour covers at least
 * `PLANE_SHARE` of the board, as a ground or supply plane does whatever its layer is called (most boards from KiCad leave every layer
 * `signal`). A layer called `mixed` is routed on whatever is poured there. Outer layers are never planes: the ground pour on a two-layer
 * board's bottom is routed through, as it always was.
 *
 * The router used to route along every layer: on Lowe, whose designer left the ground layer empty, it put 38 tracks across it, and
 * Freerouting 76 (told every layer was for signals). Told the layer is a plane, Freerouting keeps it clear too (November 26 2026).
 */
export function planeLayers(project: Pick<Project, "board" | "zones">): Set<CopperLayer> {
  const layers = copperLayers(project.board)
  const inner = new Set(layers.slice(1, -1))
  const out = new Set<CopperLayer>()
  if (!inner.size) return out
  for (const l of inner) if (layerType(project.board, l) === "power") out.add(l)
  const board = boardAreaMm2(project.board)
  if (!(board > 0)) return out
  // Each net's poured area on each inner layer, its pieces added up.
  const poured = new Map<string, number>()
  for (const z of project.zones) {
    if (!z.net || z.keepout || z.teardrop) continue
    // A zone's first ring is its outline (the ones after it may be holes or islands: they are left out either way).
    const rings = isWholeBoardPour(z) ? [] : zoneRings(z)
    const area = isWholeBoardPour(z) ? board : rings.length ? Math.abs(signedArea(rings[0])) : 0
    if (!(area > 0)) continue
    for (const l of zoneLayers(z)) {
      if (!inner.has(l) || layerType(project.board, l) === "mixed") continue
      const key = `${l}\n${z.net}`
      poured.set(key, (poured.get(key) ?? 0) + area)
    }
  }
  for (const [key, area] of poured) if (area >= PLANE_SHARE * board) out.add(key.split("\n")[0] as CopperLayer)
  return out
}
