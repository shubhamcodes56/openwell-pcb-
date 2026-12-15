// The exploded 3D view's physical layers, front to back, read straight from the board's own stackup (`boardStackRows` in
// model/stack.ts): every copper layer it has, not just the outer two, each dielectric between them (prepreg or core, its real
// material and thickness), and the outer silkscreen, paste and soldermask. A row's `meshName` says which mesh in the scene it
// moves and shows or hides: a copper layer's own, or, for silk/paste/mask, the one baked face mesh the three share
// (`buildBoard.ts`'s "mask-top"/"mask-bottom"); a dielectric or inner copper layer's is built lazily, only once the exploded
// view is opened (`explodeStack.ts`), and protects the board's default, collapsed rendering cost (see AGENTS.md's "Speed on
// big boards").

import { boardStackRows, layerOfKicadName } from "../../model/stack"
import type { BoardDef, CopperLayer, StackRow } from "../../model/types"

export type ExplodeLayerId = string

/** The exploded view's own look, matching the professional stackup viewers this is deliberately built to read like: every
 * layer, mask and copper and dielectric alike, in one warm gold "X-ray" tone while the stack is pulled apart or a layer of
 * its own is isolated, back to the board's real materials at rest (`boardScene.ts`'s `applyExplode`). The panel's own swatch
 * colours (`swatchFor` below) stay each layer's real material tone regardless, since they are a legend, not the 3D render. */
export const EXPLODE_XRAY_COLOR = "#caa05c"

type ExplodeLayerKind = "silk" | "paste" | "mask" | "copper" | "dielectric" | "component" | "other"

export interface ExplodeLayerInfo {
  id: ExplodeLayerId
  label: string
  tag: string
  kind: ExplodeLayerKind
  copperLayer?: CopperLayer
  thickness?: number
  material?: string
  epsilonR?: number
  lossTangent?: number
  /** The mesh this row's isolate and hide toggles act on; several rows can name the same one (the top side's silk, paste and
   * mask are one baked face). */
  meshName: string
  swatch: string
}

function kindOf(row: StackRow, copperLayer: CopperLayer | undefined): ExplodeLayerKind {
  if (copperLayer) return "copper"
  if (row.type === "core" || row.type === "prepreg") return "dielectric"
  if (/mask/i.test(row.name)) return "mask"
  if (/paste/i.test(row.name)) return "paste"
  if (/silk/i.test(row.name)) return "silk"
  return "other"
}

function labelAndTag(row: StackRow, kind: ExplodeLayerKind, copperLayer: CopperLayer | undefined): { label: string; tag: string } {
  const top = !row.name.startsWith("B.")
  switch (kind) {
    case "copper":
      if (copperLayer === "top") return { label: "Top copper", tag: "F.Cu" }
      if (copperLayer === "bottom") return { label: "Bottom copper", tag: "B.Cu" }
      return { label: `Inner copper ${copperLayer?.slice(2)}`, tag: row.name }
    case "dielectric":
      return { label: row.type === "core" ? "Core" : row.type === "prepreg" ? "Prepreg" : "Dielectric", tag: row.material ?? row.name }
    case "mask":
      return { label: top ? "Top mask" : "Bottom mask", tag: "Soldermask" }
    case "paste":
      return { label: top ? "Top paste" : "Bottom paste", tag: "Solder paste" }
    case "silk":
      return { label: top ? "Top silkscreen" : "Bottom silkscreen", tag: "Silkscreen" }
    default:
      return { label: row.name, tag: row.type }
  }
}

function swatchFor(kind: ExplodeLayerKind, row: StackRow): string {
  switch (kind) {
    case "copper":
      return "#c9824f"
    case "dielectric":
      return row.type === "core" ? "#c7a375" : "#4f8f6b"
    case "silk":
      return "#e7e7e2"
    case "paste":
      return "#9aa0a6"
    default:
      return "#6b6b70"
  }
}

/** A copper row's layer from its KiCad name (`F.Cu`, `In2.Cu`, `B.Cu`); undefined for a row that is not copper. */
function copperLayerOf(name: string): CopperLayer | undefined {
  return layerOfKicadName(name) ?? undefined
}

/** The mesh names `buildParts` (buildBoard.ts) gives a side's component holders, so they can isolate and hide like any other
 * physical layer (`PARTS_TOP_MESH`/`PARTS_BOTTOM_MESH` below) instead of only through the toolbar's one all-or-nothing toggle. */
export const PARTS_TOP_MESH = "parts-top"
export const PARTS_BOTTOM_MESH = "parts-bottom"

/** The mesh names `paintBoardSides`/`addMesh` (buildBoard.ts) give the board's baked outer faces, so every place that needs
 * one (there, and the exploded view's own isolate/hide/X-ray handling in boardScene.ts) names it once. */
export const MASK_TOP_MESH = "mask-top"
export const MASK_BOTTOM_MESH = "mask-bottom"
export const COPPER_TOP_MESH = "copper-top"
export const COPPER_BOTTOM_MESH = "copper-bottom"

/** A side's placed components, as a stackup row of their own: outside the physical layers (the board doesn't budget
 * thickness for a part's body), one at each end of the list, same as Diode's "Front components"/"Back components" rows. */
function componentsRow(meshName: string, label: string): ExplodeLayerInfo {
  return { id: meshName, label, tag: "Placed components", kind: "component", meshName, swatch: "#8a8a92" }
}

/** The mesh a row's isolate and hide toggles act on: a copper layer's own name, the shared baked face for silk/paste/mask,
 * or the row's own name for anything else (a dielectric, built with its own mesh name already). */
function meshNameFor(row: StackRow, kind: ExplodeLayerKind, copperLayer: CopperLayer | undefined): string {
  if (kind === "copper") {
    if (copperLayer === "top") return COPPER_TOP_MESH
    if (copperLayer === "bottom") return COPPER_BOTTOM_MESH
    return row.name
  }
  if (kind === "mask" || kind === "silk" || kind === "paste") return row.name.startsWith("B.") ? MASK_BOTTOM_MESH : MASK_TOP_MESH
  return row.name
}

/** The board's physical layers, front to back, for the exploded 3D view's stackup list. */
export function explodeLayers(board: BoardDef): ExplodeLayerInfo[] {
  const stack = boardStackRows(board).map((row): ExplodeLayerInfo => {
    const copperLayer = copperLayerOf(row.name)
    const kind = kindOf(row, copperLayer)
    const meshName = meshNameFor(row, kind, copperLayer)
    const { label, tag } = labelAndTag(row, kind, copperLayer)
    return { id: row.name, label, tag, kind, copperLayer, thickness: row.thickness, material: row.material, epsilonR: row.epsilonR, lossTangent: row.lossTangent, meshName, swatch: swatchFor(kind, row) }
  })
  return [componentsRow(PARTS_TOP_MESH, "Front components"), ...stack, componentsRow(PARTS_BOTTOM_MESH, "Back components")]
}

export interface ExplodeMeshPlan {
  meshName: string
  /** The mesh's natural, collapsed-board centre Z (mm), for building a lazy layer's geometry there (`explodeStack.ts`). */
  z: number
  /** Its place in the stack, front (positive) to back (negative), for spacing it out when exploded (`explodeOffset`). */
  rank: number
}

/**
 * One entry per distinct mesh the stackup moves, in front-to-back order, with its natural Z and its rank for the explode
 * spread. Only a copper or dielectric row's thickness moves the running Z (mask, paste and silk are a coating on the face
 * they share, with no budget of their own in `board.thickness`); a row with several sharing a mesh (silk, paste, mask) all
 * read the same entry, so hiding or isolating any one of them does the same to the others.
 */
export function explodeStackPlan(layers: ExplodeLayerInfo[], boardThickness: number): ExplodeMeshPlan[] {
  const z = new Map<string, number>()
  const order: string[] = []
  let cursor = boardThickness / 2
  for (const layer of layers) {
    // A side's components are outside the physical stack this plan lays out (boardScene.ts positions them separately, past
    // the outermost physical layer); they'd otherwise become the stack's own ends and compress every real layer's spread.
    if (layer.kind === "component") continue
    if (layer.kind === "copper" || layer.kind === "dielectric") {
      const thickness = layer.thickness ?? 0
      const centre = cursor - thickness / 2
      cursor -= thickness
      if (!z.has(layer.meshName)) {
        z.set(layer.meshName, centre)
        order.push(layer.meshName)
      }
    } else if (!z.has(layer.meshName)) {
      z.set(layer.meshName, layer.id.startsWith("B.") ? -boardThickness / 2 : boardThickness / 2)
      order.push(layer.meshName)
    }
  }
  const mid = (order.length - 1) / 2
  return order.map((meshName, i) => ({ meshName, z: z.get(meshName)!, rank: mid - i }))
}

/** How far a mesh of `rank` sits from the stack's centre at full explode, as a multiple of the gap (`boardScene.ts`'s
 * `applyExplode`): a fixed ±2 gap units at the outermost however many layers the stack has, so an eight-layer board's explode
 * reaches no further than a two-layer board's (just with more, thinner steps between). */
export function explodeOffset(rank: number, maxRank: number): number {
  return maxRank > 0 ? (rank / maxRank) * 2 : 0
}
