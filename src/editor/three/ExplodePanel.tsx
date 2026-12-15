import { useEffect, useMemo, useRef, useState } from "react"
import { Crosshair, Eye, EyeOff } from "lucide-react"
import { boardColors } from "../../model/board"
import type { Project } from "../../model/types"
import { getConnectivity, usePcbAnalysis } from "../../store/analysis"
import { Button, IconButton, Slider } from "../../ui/controls"
import { Select } from "../../ui/select"
import { Tooltip } from "../../ui/Tooltip"
import { netCopper } from "../pcb/hitIndex"
import type { BoardScene } from "./boardScene"
import { explodeLayers, type ExplodeLayerId, type ExplodeLayerInfo } from "./explodeLayers"

const ALL_NETS = "*"

// As tall as its content, but never taller than the room Board3D gives it (`max-h-full`): the layer list is what gives way
// and scrolls, so the slider and the net picker stay in view however many layers the board has. Only on a canvas too short
// even for those does the panel itself scroll.
const shell =
  "pointer-events-auto flex max-h-full w-[300px] flex-col gap-3 overflow-y-auto rounded-[10px] border border-line bg-surface/95 p-3 text-[12.5px] shadow-float backdrop-blur"

/** A swatch bar's height, mm scaled to pixels, floored so a layer with no thickness of its own (silk, paste) still reads as a
 * row: real board layers span a thousandfold in thickness (35 µm copper foil to a 1.5 mm core), so the scale is square-root,
 * which keeps a core visibly thicker than a prepreg without a copper row collapsing to nothing. */
function swatchHeight(thickness: number | undefined): number {
  return Math.round(Math.max(4, Math.sqrt(Math.max(0, thickness ?? 0)) * 34))
}

/** The swatch colours that reflect the board itself rather than a generic material tone: mask and silk layers take the
 * board's own soldermask and silkscreen colours, as the rendered board does. */
function swatchColor(layer: ExplodeLayerInfo, colors: { mask: string; silk: string }): string {
  if (layer.kind === "mask") return colors.mask
  if (layer.kind === "silk") return colors.silk
  return layer.swatch
}

/** The floating panel for the 3D view's exploded layers: a slider to pull the stack apart, a layer list to isolate (one or
 * several at once) or hide any, and a net picker that lights its traces and vias at their layers' current Z
 * (`BoardScene.setHighlightNet`). */
export function ExplodePanel({ project, scene }: { project: Project; scene: BoardScene | null }) {
  // Only subscribed while the panel is open, so the 3D view doesn't pay for PCB analysis when it isn't in use.
  const pcb = usePcbAnalysis()
  const [explode, setExplodeState] = useState(0)
  // Isolate and hide act on a layer's mesh, not the stackup row: the top side's silk, paste and mask are one baked face
  // (explodeLayers.ts), so isolating or hiding any one of them does the same to the others, which share its mesh name.
  // Isolate is a set, not a single id: like a mixing console's solo buttons, isolating a second layer adds it rather than
  // replacing the first, so picking two shows only those two.
  const [isolated, setIsolatedState] = useState<ReadonlySet<ExplodeLayerId>>(() => new Set())
  const [hidden, setHiddenState] = useState<ReadonlySet<ExplodeLayerId>>(() => new Set())
  const [netId, setNetId] = useState("")

  const layers = useMemo(() => explodeLayers(project.board), [project.board])

  // Isolate and hide both narrow what's shown, so "show the whole stack again" means clearing both, not just one - clearing
  // only isolate left a hidden layer still gone from a collapsed, otherwise-normal-looking board.
  const showAllLayers = () => {
    setIsolatedState(new Set())
    scene?.clearIsolatedLayers()
    setHiddenState(new Set())
    for (const layer of layers) scene?.setLayerHidden(layer.meshName, false)
  }

  // The toolbar's own toggle just unmounts this panel - nothing else ever told the scene the exploded view had closed, so
  // explode, isolate and every hidden layer stuck at whatever they last were: the board could come back looking like
  // floating copper over nothing (substrate is never drawn while a layer is exploded or isolated) with no panel left to fix
  // it from. A ref holds the latest reset so the unmount effect itself can stay mount-once and still read current state.
  const resetSceneRef = useRef<() => void>(undefined)
  resetSceneRef.current = () => {
    showAllLayers()
    scene?.setExplode(0, false)
    scene?.setHighlightNet(null)
  }
  useEffect(() => () => resetSceneRef.current?.(), [])

  // Collapse and Explode both mean "show the whole stack", so they drop every isolated and hidden layer too (`showAll`):
  // leaving one isolated meant Collapse pulled the layers back together but still showed that layer alone, gold and flat,
  // since isolating is what puts the view in its X-ray look in the first place, not just the explode amount being past
  // zero - and leaving one hidden meant the "normal" board Collapse promises came back still missing a layer. Dragging the
  // slider itself clears neither: nudging the amount while looking at an isolated or thinned-out stack shouldn't suddenly
  // snap back to the whole board.
  const applyExplode = (v: number, animate = true, showAll = false) => {
    setExplodeState(v)
    if (showAll) showAllLayers()
    scene?.setExplode(v, animate)
  }

  // Both read and write through the updater's own previous state, not the `isolated`/`hidden` this closure captured at
  // render time: two clicks in quick succession (two eye icons, one after another, before React re-renders between them)
  // otherwise both start from the same stale state, and the second click's setState silently overwrites the first's — the
  // scene received every click correctly, but the panel's own checkmarks fell out of step with it.
  const toggleIsolate = (meshName: string) => {
    setIsolatedState((prev) => {
      const was = prev.has(meshName)
      const next = new Set(prev)
      if (was) next.delete(meshName)
      else next.add(meshName)
      scene?.setLayerIsolated(meshName, !was)
      return next
    })
  }

  const toggleHidden = (meshName: string) => {
    setHiddenState((prev) => {
      const was = prev.has(meshName)
      const next = new Set(prev)
      if (was) next.delete(meshName)
      else next.add(meshName)
      scene?.setLayerHidden(meshName, !was)
      return next
    })
  }

  const pickNet = (id: string) => {
    setNetId(id)
    if (id === ALL_NETS) {
      scene?.setHighlightNet({ traces: project.traces, vias: project.vias })
      return
    }
    if (!id || !pcb) {
      scene?.setHighlightNet(null)
      return
    }
    const copper = netCopper(project, pcb, id)
    scene?.setHighlightNet(copper ? { traces: copper.traces, vias: copper.vias } : null)
  }

  const colors = boardColors(project.board)
  const nets = useMemo(
    () =>
      getConnectivity(project)
        .nets.filter((n) => n.pins.length > 1)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [project],
  )

  return (
    <div className={shell} role="region" aria-label="Exploded layer view">
      <div className="flex shrink-0 flex-col gap-1.5">
        <span className="font-[600] text-ink">Explode</span>
        <div className="flex items-center gap-2">
          <Button variant="ghost" className="shrink-0 px-2 text-[12px]" onClick={() => applyExplode(0, true, true)}>
            Collapse
          </Button>
          <Slider label="Explode amount" value={explode} onChange={(v) => applyExplode(v, false)} />
          <Button variant="ghost" className="shrink-0 px-2 text-[12px]" onClick={() => applyExplode(1, true, true)}>
            Explode
          </Button>
        </div>
      </div>

      <ul className="flex min-h-[4.5rem] flex-col gap-0.5 overflow-y-auto overscroll-contain" aria-label="Layers">
        {layers.map((layer) => {
          const isHidden = hidden.has(layer.meshName)
          const isIsolated = isolated.has(layer.meshName)
          const thickness = layer.thickness !== undefined ? `${layer.thickness.toFixed(3)} mm` : "—"
          const hint = [layer.material, layer.epsilonR !== undefined ? `εr ${layer.epsilonR}` : null, layer.lossTangent !== undefined ? `tan δ ${layer.lossTangent}` : null].filter(Boolean).join(" · ")
          return (
            <li
              key={layer.id}
              className={`flex items-center gap-2 rounded-[6px] px-1.5 py-1 ${isIsolated ? "bg-chrome" : ""}`}
            >
              <Tooltip label={`${layer.label} — ${thickness}`} hint={hint || layer.tag}>
                <span className="flex min-w-0 flex-1 items-center gap-2" tabIndex={0}>
                  <span
                    className="w-2 shrink-0 self-stretch rounded-[2px] border border-ink/10"
                    style={{ background: swatchColor(layer, colors), minHeight: swatchHeight(layer.thickness), opacity: isHidden ? 0.3 : 1 }}
                    aria-hidden
                  />
                  <span className={`min-w-0 flex-1 truncate ${isHidden ? "text-ink-3" : "text-ink"}`}>{layer.label}</span>
                </span>
              </Tooltip>
              <IconButton
                label={isIsolated ? `Stop isolating ${layer.label}` : `Isolate ${layer.label}`}
                active={isIsolated}
                onClick={() => toggleIsolate(layer.meshName)}
              >
                <Crosshair size={14} />
              </IconButton>
              <IconButton label={isHidden ? `Show ${layer.label}` : `Hide ${layer.label}`} onClick={() => toggleHidden(layer.meshName)}>
                {isHidden ? <EyeOff size={14} /> : <Eye size={14} />}
              </IconButton>
            </li>
          )
        })}
      </ul>

      <div className="flex shrink-0 flex-col gap-1">
        <span className="font-[600] text-ink">Routing</span>
        <Select
          aria-label="Highlight a net"
          value={netId}
          options={[{ value: "", label: "None" }, { value: ALL_NETS, label: "All nets" }, ...nets.map((n) => ({ value: n.id, label: n.name }))]}
          onValueChange={pickNet}
        />
      </div>
    </div>
  )
}
