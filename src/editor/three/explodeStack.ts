import * as THREE from "three"
import { pcbPads } from "../../model/instances"
import type { ZoneFill } from "../../model/pour"
import type { Project } from "../../model/types"
import { boardFace, boardOutlineShapes, placedComponents } from "./buildBoard"
import { paintCopperLayer, pictureTexture, texelsPerMm, type PaintInput } from "./boardTextures"
import { EXPLODE_XRAY_COLOR, explodeLayers, explodeStackPlan } from "./explodeLayers"

// The exploded view's layers the board's default, collapsed build has no mesh for: a flat slab per dielectric (prepreg or
// core, in its own colour) and a textured plane per inner copper layer, each at its natural, collapsed-board Z
// (`explodeStackPlan` in explodeLayers.ts). Built once, only when the exploded view's panel is first opened on a board
// (`BoardScene.ensureExplodedStack`), and cached until the board changes, so a user who never opens the panel never pays
// for it (AGENTS.md's "Speed on big boards").

export interface ExplodedStackBuild {
  group: THREE.Group
  dispose(): void
}

export function buildExplodedStack(project: Project, fills: ZoneFill[], anisotropy: number): ExplodedStackBuild {
  const group = new THREE.Group()
  group.name = "exploded-stack"
  const b = project.board
  const outline = boardOutlineShapes(b)
  const bounds = { minX: b.x - b.width / 2, minY: b.y - b.height / 2, w: b.width, h: b.height }
  const layers = explodeLayers(b)
  const plan = new Map(explodeStackPlan(layers, b.thickness).map((p) => [p.meshName, p]))

  const placed = placedComponents(project)
  const input: PaintInput = { project, placed, padsByComponent: new Map(placed.map((c) => [c.id, pcbPads(c)])), fills }
  // Capped well under the board's own face resolution: these planes are for seeing the stack pulled apart, not fab-precision
  // inspection, and a board of many layers paints one of these per inner copper layer.
  const ppm = Math.min(texelsPerMm(b.width, b.height), 18)

  const textures: THREE.Texture[] = []
  const materials: THREE.Material[] = []
  const seen = new Set<string>()

  for (const layer of layers) {
    if (seen.has(layer.meshName)) continue
    const inner = layer.kind === "copper" && layer.copperLayer !== "top" && layer.copperLayer !== "bottom"
    if (layer.kind !== "dielectric" && !inner) continue
    seen.add(layer.meshName)
    const at = plan.get(layer.meshName)
    if (!at) continue

    if (layer.kind === "dielectric") {
      const depth = Math.max(0.01, layer.thickness ?? 0.1)
      const geometry = new THREE.ExtrudeGeometry(outline, { depth, bevelEnabled: false, curveSegments: 28 })
      geometry.translate(0, 0, at.z - depth / 2)
      // These layers are built only while the exploded view's X-ray look is already showing (`applyExplode`'s `breakdown`
      // gate), so unlike mask-top/mask-bottom and copper-top/bottom they need no "real" material to swap back to.
      const material = new THREE.MeshStandardMaterial({ color: EXPLODE_XRAY_COLOR, roughness: 0.75, metalness: 0.05 })
      materials.push(material)
      const mesh = new THREE.Mesh(geometry, material)
      mesh.name = layer.meshName
      mesh.visible = false
      mesh.castShadow = true
      mesh.receiveShadow = true
      group.add(mesh)
    } else if (layer.copperLayer) {
      const picture = paintCopperLayer(input, layer.copperLayer, ppm, EXPLODE_XRAY_COLOR)
      const texture = pictureTexture(picture, true, anisotropy)
      textures.push(texture)
      const material = new THREE.MeshStandardMaterial({ map: texture, alphaTest: 0.5, side: THREE.DoubleSide, roughness: 0.5, metalness: 0.6 })
      materials.push(material)
      const geometry = boardFace(outline, at.z, false, bounds)
      const mesh = new THREE.Mesh(geometry, material)
      mesh.name = layer.meshName
      mesh.visible = false
      mesh.castShadow = false
      mesh.receiveShadow = true
      group.add(mesh)
    }
  }

  return {
    group,
    dispose() {
      group.traverse((o) => (o as THREE.Mesh).geometry?.dispose())
      for (const m of materials) m.dispose()
      for (const t of textures) t.dispose()
    },
  }
}
