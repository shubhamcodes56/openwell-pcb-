import {
  Bookmark,
  Boxes,
  BroomSparkles,
  Cable,
  ChevronRight,
  Cpu,
  Eye,
  FileText,
  Globe,
  ListChecks,
  Move,
  Route,
  Search,
  Undo2,
  Wrench,
  type LucideIcon,
} from "lucide-react"
import { useState, type ReactNode } from "react"
import type { Entry } from "../store/copilotStore"
import { stepPhases, stepsSummary } from "./chatRows"

const PHASE_ICONS: Record<string, LucideIcon> = {
  Reading: FileText,
  Looking: Eye,
  "Searching the web": Globe,
  "Finding parts": Search,
  "Editing parts": Cpu,
  Wiring: Cable,
  Grouping: Boxes,
  Tidying: BroomSparkles,
  Checking: ListChecks,
  "Placing parts": Move,
  Routing: Route,
  "Saving a version": Bookmark,
  "Going back": Undo2,
}

/** A finished turn's tools and the messages between them, as one line that opens to show them. */
export function ToolSteps({ entries, children }: { entries: Entry[]; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="flex flex-col gap-2.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="group -mx-1 flex min-w-0 items-center gap-1.5 self-start rounded-[6px] px-1 py-0.5 text-[12px] leading-[1.35] text-ink-2 transition-colors hover:bg-chrome hover:text-ink"
      >
        <ChevronRight size={13} aria-hidden className={`shrink-0 text-ink-3 transition-transform group-hover:text-ink-2 ${open ? "rotate-90" : ""}`} />
        <span className="truncate">{stepsSummary(entries)}</span>
        <span className="ml-1 flex shrink-0 items-center gap-1.5 text-ink-3 group-hover:text-ink-2" aria-hidden>
          {stepPhases(entries).map((phase) => {
            const Icon = PHASE_ICONS[phase] ?? Wrench
            return (
              <span key={phase} title={phase} className="flex">
                <Icon size={12} />
              </span>
            )
          })}
        </span>
      </button>
      {open && <div className="ml-[7px] flex flex-col gap-2.5 border-l border-line pl-3">{children}</div>}
    </div>
  )
}
