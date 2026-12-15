import {
  BoxGeometry,
  BufferAttribute,
  Color,
  CylinderGeometry,
  DirectionalLight,
  ExtrudeGeometry,
  Group,
  HemisphereLight,
  InstancedMesh,
  Matrix4,
  MeshStandardMaterial,
  Mesh,
  Path,
  PerspectiveCamera,
  PMREMGenerator,
  Quaternion,
  Scene,
  Shape,
  ShapeGeometry,
  SRGBColorSpace,
  TextureLoader,
  Vector2,
  Vector3,
  WebGLRenderer,
  type Texture,
} from "three"
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js"
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js"
import { BODY_COLORS } from "./bodies"
import { blockOnBoard, type BoardView3D } from "./format"

/**
 * The public board pages' 3D view: a board from `BoardView3D` (its shape and thickness, its finished picture on its top face,
 * its parts as blocks) on a transparent canvas the page puts on its own background. Read only: it turns (drag, or the arrow
 * keys when it has focus) and zooms (+ and -, or pinch), and draws only when something moved. Its own module, so a page loads
 * three.js only when someone opens the view.
 */

export interface BoardView3DOptions {
  /** The board's finished picture (`boardPreviewSvg`'s framing), for its top face; a plain mask colour without it. */
  picture?: string | null
  /** What the canvas is called to a screen reader. */
  label?: string
}

export interface BoardView3DHandle {
  /** Back to the view it opened on. */
  reset(): void
  dispose(): void
}

/** Thrown when the browser can't draw WebGL at all, so a page can say so rather than fail. */
export class NoWebGLError extends Error {
  constructor() {
    super("This browser can't draw 3D (WebGL is off or unavailable).")
    this.name = "NoWebGLError"
  }
}

const HOME = new Vector3(0.42, -1, 0.95).normalize()
const UP = new Vector3(0, 0, 1)

/** A flat list x0, y0, x1, y1... as points, turned to run counter-clockwise (or clockwise, for a hole). */
function ringPoints(flat: readonly number[], clockwise: boolean): Vector2[] {
  const pts: Vector2[] = []
  for (let i = 0; i + 1 < flat.length; i += 2) pts.push(new Vector2(flat[i], flat[i + 1]))
  let area = 0
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]
    const b = pts[(i + 1) % pts.length]
    area += a.x * b.y - b.x * a.y
  }
  return area > 0 === clockwise ? pts.reverse() : pts
}

function boardShapes(data: BoardView3D, cx: number, cy: number): Shape[] {
  return data.shapes.map((s) => {
    const shape = new Shape(ringPoints(s.outer, false).map((p) => new Vector2(p.x - cx, p.y - cy)))
    for (const h of s.holes) shape.holes.push(new Path(ringPoints(h, true).map((p) => new Vector2(p.x - cx, p.y - cy))))
    return shape
  })
}

/** A mix of two colours, `t` of the way from a to b. */
const mix = (a: string, b: string, t: number) => new Color(a).lerp(new Color(b), t)

export function mountBoardView3D(host: HTMLElement, data: BoardView3D, options: BoardView3DOptions = {}): BoardView3DHandle {
  let renderer: WebGLRenderer
  try {
    renderer = new WebGLRenderer({ antialias: true, alpha: true, powerPreference: "low-power" })
  } catch {
    throw new NoWebGLError()
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
  renderer.setClearColor(0x000000, 0)
  renderer.outputColorSpace = SRGBColorSpace
  const canvas = renderer.domElement
  canvas.style.display = "block"
  canvas.style.width = "100%"
  canvas.style.height = "100%"
  canvas.style.touchAction = "none"
  canvas.tabIndex = 0
  canvas.setAttribute("role", "img")
  canvas.setAttribute("aria-label", options.label ?? "The board in 3D. Drag, or use the arrow keys, to turn it; plus and minus to zoom.")
  host.appendChild(canvas)

  const disposables: { dispose(): void }[] = []
  const keep = <T extends { dispose(): void }>(x: T): T => {
    disposables.push(x)
    return x
  }

  const scene = new Scene()
  const pmrem = keep(new PMREMGenerator(renderer))
  const room = new RoomEnvironment()
  scene.environment = keep(pmrem.fromScene(room, 0.04).texture)
  room.dispose()
  scene.environmentIntensity = 0.55
  scene.add(new HemisphereLight("#f6f2ea", "#3a3640", 0.7))
  const key = new DirectionalLight("#fff7ec", 1.8)
  key.position.set(-0.4, -0.7, 1.2)
  scene.add(key)
  const fill = new DirectionalLight("#dfe6ff", 0.5)
  fill.position.set(0.8, 0.6, 0.4)
  scene.add(fill)

  const [minX, minY, maxX, maxY] = data.box
  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  const t = Math.max(0.2, data.thickness)
  const board = new Group()
  scene.add(board)

  // The board: its shape extruded to its thickness, top face at z = 0; the mask on its faces, the fibreglass on its edges.
  const shapes = boardShapes(data, cx, cy)
  const body = keep(new ExtrudeGeometry(shapes, { depth: t, bevelEnabled: false, curveSegments: 1 }))
  body.translate(0, 0, -t)
  const maskMat = keep(new MeshStandardMaterial({ color: mix(data.mask, "#000000", 0.15), roughness: 0.55, metalness: 0 }))
  const edgeMat = keep(new MeshStandardMaterial({ color: mix(data.mask, "#d9cf9f", 0.55), roughness: 0.8, metalness: 0 }))
  board.add(new Mesh(body, [maskMat, edgeMat]))

  // The top face wears the finished picture, which is framed on the box with the margin round it.
  const face = keep(new ShapeGeometry(shapes, 1))
  const pos = face.getAttribute("position")
  const uv = new Float32Array(pos.count * 2)
  const fx = minX - data.margin
  const fy = minY - data.margin
  const fw = maxX - minX + data.margin * 2
  const fh = maxY - minY + data.margin * 2
  for (let i = 0; i < pos.count; i++) {
    uv[i * 2] = (pos.getX(i) + cx - fx) / fw
    uv[i * 2 + 1] = (pos.getY(i) + cy - fy) / fh
  }
  face.setAttribute("uv", new BufferAttribute(uv, 2))
  const faceMat = keep(new MeshStandardMaterial({ color: mix(data.mask, "#000000", 0.15), roughness: 0.5, metalness: 0, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }))
  board.add(new Mesh(face, faceMat))
  let texture: Texture | null = null
  if (options.picture) {
    new TextureLoader().load(options.picture, (tex) => {
      if (disposed) {
        tex.dispose()
        return
      }
      tex.colorSpace = SRGBColorSpace
      tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy())
      texture = tex
      faceMat.map = tex
      faceMat.color.set("#ffffff")
      faceMat.needsUpdate = true
      requestRender()
    })
  }

  // The parts: one instanced mesh per kind of block and what it is made of, so a board of thousands of parts is a few draw calls.
  const groups = new Map<string, number[][]>()
  for (const whole of data.parts) {
    const p = blockOnBoard(whole, data.box)
    if (!p) continue
    const k = `${p[7]}:${p[8]}`
    const list = groups.get(k) ?? []
    list.push(p)
    groups.set(k, list)
  }
  const unitBox = keep(new BoxGeometry(1, 1, 1))
  const unitCylinder = keep(new CylinderGeometry(0.5, 0.5, 1, 28).rotateX(Math.PI / 2))
  const m = new Matrix4()
  const q = new Quaternion()
  const at = new Vector3()
  const size = new Vector3()
  for (const [k, list] of groups) {
    const [bodyId, round] = k.split(":").map(Number)
    const metal = bodyId === 2
    const mat = keep(new MeshStandardMaterial({ color: BODY_COLORS[bodyId] ?? BODY_COLORS[0], roughness: metal ? 0.32 : 0.62, metalness: metal ? 0.85 : 0 }))
    const mesh = new InstancedMesh(round ? unitCylinder : unitBox, mat, list.length)
    list.forEach(([x, y, w, d, rot, h, side], i) => {
      const r = round ? Math.min(w, d) : 0
      size.set(round ? r : w, round ? r : d, h)
      at.set(x - cx, y - cy, side ? -t - h / 2 : h / 2)
      q.setFromAxisAngle(UP, (rot * Math.PI) / 180)
      mesh.setMatrixAt(i, m.compose(at, q, size))
    })
    mesh.instanceMatrix.needsUpdate = true
    board.add(mesh)
  }

  // The camera looks at the board from the front right, high, far enough to see it all; z is up.
  const camera = new PerspectiveCamera(30, 1, 0.1, 10000)
  camera.up.copy(UP)
  const tallest = data.parts.reduce((h, p) => Math.max(h, p[5]), 0)
  const radius = Math.hypot(maxX - minX, maxY - minY, t + tallest) / 2
  const distance = (radius / Math.sin((camera.fov * Math.PI) / 360)) * 0.92
  camera.near = Math.max(0.05, distance / 200)
  camera.far = distance * 20
  const home = () => {
    camera.position.copy(HOME).multiplyScalar(distance)
    camera.lookAt(0, 0, 0)
  }
  home()
  const controls = new OrbitControls(camera, canvas)
  controls.enableDamping = true
  controls.dampingFactor = 0.12
  controls.enablePan = false
  // The wheel scrolls the page, as it does everywhere else on it; zoom is + and -, or a pinch.
  controls.enableZoom = true
  controls.zoomToCursor = false
  controls.minDistance = distance * 0.25
  controls.maxDistance = distance * 3
  controls.target.set(0, 0, 0)
  controls.update()
  const stopWheel = (e: WheelEvent) => e.stopImmediatePropagation()
  canvas.addEventListener("wheel", stopWheel, { capture: true })

  // Drawn only when something moved: the camera (and its easing to a stop), the picture arriving, the size changing.
  let disposed = false
  let pending = 0
  function render() {
    pending = 0
    if (disposed) return
    controls.update()
    renderer.render(scene, camera)
  }
  function requestRender() {
    if (!pending && !disposed) pending = requestAnimationFrame(render)
  }
  controls.addEventListener("change", requestRender)

  const onKey = (e: KeyboardEvent) => {
    const step = Math.PI / 24
    if (e.key === "ArrowLeft") controls.rotateLeft(step)
    else if (e.key === "ArrowRight") controls.rotateLeft(-step)
    else if (e.key === "ArrowUp") controls.rotateUp(step)
    else if (e.key === "ArrowDown") controls.rotateUp(-step)
    else if (e.key === "+" || e.key === "=") controls.dollyIn(1.15)
    else if (e.key === "-" || e.key === "_") controls.dollyOut(1.15)
    else return
    e.preventDefault()
    controls.update()
    requestRender()
  }
  canvas.addEventListener("keydown", onKey)

  const resize = () => {
    const w = Math.max(1, host.clientWidth)
    const h = Math.max(1, host.clientHeight)
    renderer.setSize(w, h, false)
    camera.aspect = w / h
    camera.updateProjectionMatrix()
    requestRender()
  }
  const observer = new ResizeObserver(resize)
  observer.observe(host)
  resize()

  return {
    reset() {
      home()
      controls.target.set(0, 0, 0)
      controls.update()
      requestRender()
    },
    dispose() {
      if (disposed) return
      disposed = true
      if (pending) cancelAnimationFrame(pending)
      observer.disconnect()
      canvas.removeEventListener("keydown", onKey)
      canvas.removeEventListener("wheel", stopWheel, { capture: true })
      controls.dispose()
      texture?.dispose()
      for (const d of disposables) d.dispose()
      board.traverse((o) => {
        if (o instanceof InstancedMesh) o.dispose()
      })
      renderer.dispose()
      // Let the context go now: a browser keeps only a few, and the view is opened and closed as tabs are.
      renderer.forceContextLoss()
      canvas.remove()
    },
  }
}

