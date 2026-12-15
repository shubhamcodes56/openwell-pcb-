import { BroomSparkles, CircleAlert, ImageUp, LayoutGrid, Lightbulb, MessageSquare, Plug, Route, ShieldCheck, Thermometer, TriangleAlert, type LucideIcon } from "lucide-react"
import { useMemo } from "react"
import { onBoard } from "../model/partFlags"
import { unplacedParts } from "../model/autoplace"
import { resolvedComponents } from "../model/ruleAreas"
import { useConnectivity, usePcbAnalysis } from "../store/analysis"
import { useProjectStore } from "../store/projectStore"
import { useChecks } from "./ChecksPanel"
import { boardSuggestions, type BoardState, type Suggestion, type SuggestionIcon } from "./suggestions"

const LOOK: Record<SuggestionIcon, { icon: LucideIcon; tile: string }> = {
  power: { icon: Plug, tile: "bg-warn/15 text-warn" },
  led: { icon: Lightbulb, tile: "bg-brand-soft text-brand" },
  sensor: { icon: Thermometer, tile: "bg-select-soft text-select" },
  sketch: { icon: ImageUp, tile: "bg-ok/15 text-ok" },
  layout: { icon: LayoutGrid, tile: "bg-select-soft text-select" },
  route: { icon: Route, tile: "bg-brand-soft text-brand" },
  error: { icon: CircleAlert, tile: "bg-danger-soft text-danger" },
  warning: { icon: TriangleAlert, tile: "bg-warn/15 text-warn" },
  tidy: { icon: BroomSparkles, tile: "bg-chrome-2 text-ink-2" },
  review: { icon: ShieldCheck, tile: "bg-ok/15 text-ok" },
  explain: { icon: MessageSquare, tile: "bg-select-soft text-select" },
}

/** The cards come in one after another. */
const DELAY = ["", "[animation-delay:45ms]", "[animation-delay:90ms]", "[animation-delay:135ms]"]

/** Rule check rows that aren't findings to fix: the unrouted count (a card of its own) and "still checking" notes. */
const NOT_FINDINGS = new Set(["unrouted", "checks-opening", "checks-pending", "pours-pending", "connections-pending"])

function useBoardState(): BoardState | null {
  const project = useProjectStore((s) => s.project)
  const conn = useConnectivity()
  const pcb = usePcbAnalysis()
  const checks = useChecks()
  return useMemo(() => {
    if (!project || !conn || !pcb) return null
    const name = new Map(conn.nets.map((n) => [n.id, n.name]))
    return {
      parts: resolvedComponents(project).filter((c) => onBoard(c) && !!c.footprint).length,
      unplaced: unplacedParts(project).map((c) => c.ref),
      open: pcb.violations.filter((v) => v.kind === "unrouted").length,
      openNets: pcb.ratsnest.map((r) => name.get(r.netId) ?? r.netId),
      blocks: project.blocks?.length ?? 0,
      findings: checks.filter((c) => !NOT_FINDINGS.has(c.id)),
    }
  }, [project, conn, pcb, checks])
}

/**
 * A new chat's suggestions, from the board as it is (`boardSuggestions`): a click sends one,
 * and "Build it from a sketch" (`attach`) is the panel's to handle: its prompt in the composer and the file picker open.
 */
export function SuggestionCards({ onPick, onAttach }: { onPick: (s: Suggestion) => void; onAttach: (s: Suggestion) => void }) {
  const board = useBoardState()
  if (!board) return null
  const list = boardSuggestions(board)
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[12px] text-ink-3">{board.parts ? "Suggested for this board" : "Start with"}</span>
      {list.map((s, i) => {
        const { icon: Icon, tile } = LOOK[s.icon]
        return (
          <button
            key={s.id}
            type="button"
            onClick={() => (s.attach ? onAttach(s) : onPick(s))}
            className={`group flex w-full animate-rise items-center gap-3 rounded-[10px] border border-line bg-surface px-3 py-2.5 text-left transition-[border-color,background-color,box-shadow,translate,scale] duration-150 hover:-translate-y-px hover:border-brand/35 hover:bg-hover hover:shadow-chip active:translate-y-0 active:scale-[0.99] motion-reduce:animate-none motion-reduce:hover:translate-y-0 ${DELAY[i] ?? ""}`}
          >
            <span className={`grid size-9 shrink-0 place-items-center rounded-[9px] transition-transform duration-200 group-hover:scale-110 motion-reduce:group-hover:scale-100 ${tile}`}>
              <Icon size={17} strokeWidth={1.9} aria-hidden />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium leading-tight text-ink">{s.title}</span>
              <span className="mt-0.5 block truncate text-[11.5px] leading-tight text-ink-2" title={s.detail}>
                {s.detail}
              </span>
            </span>
          </button>
        )
      })}
    </div>
  )
}
