import { ChevronDown, LayoutTemplate } from "lucide-react"
import { useRef, useState } from "react"
import { defaultLayout, dockApi } from "../store/dock"
import { uiApi, useUi, type ToolPanel } from "../store/uiStore"
import { useDismiss } from "../ui/controls"
import { Tooltip } from "../ui/Tooltip"
import { MENU_ROW, MenuCheckRow, TAB_INFO } from "./Dock"

/** A tool panel's name, as its tab and the Tools menu show it. */
export const toolTitle = (panel: ToolPanel) => TAB_INFO[panel].title

/** The key that shows or hides a tool panel. */
export const toolShortcut = (panel: ToolPanel) => TAB_INFO[panel].shortcut

/** The tool panel a key (lowercased, pressed alone) shows or hides: I for Inspect, P for Parts. */
export const panelForKey = (key: string) => (Object.keys(TAB_INFO) as ToolPanel[]).find((p) => TAB_INFO[p].shortcut?.toLowerCase() === key)

/** The menu's order, the tools used most first. Version history is a button of its own beside Export (`TopBar`). */
const MENU: ToolPanel[] = ["inspect", "parts", "checks"]

/**
 * The top bar's Tools menu, on the right before Version history and Export: Inspect, the parts library and Rule checks,
 * each a tab of the right panel that the menu shows or hides, and Reset layout, which puts the right
 * panel back as it first opens.
 */
export function ToolsMenu() {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useDismiss(ref, open, () => setOpen(false))
  const panels = useUi((s) => s.panels)
  return (
    <div ref={ref} className="relative shrink-0">
      <Tooltip label="Tools" hint="Inspect, Parts and Rule checks">
        <button
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className={`flex h-8 items-center gap-1 whitespace-nowrap rounded-[var(--radius-ctl)] pl-2.5 pr-1.5 text-[12.5px] font-[650] text-ink transition-colors ${open ? "bg-chrome-2" : "hover:bg-chrome-2"}`}
        >
          Tools
          <ChevronDown size={14} className={`text-ink-3 transition-transform ${open ? "rotate-180" : ""}`} />
        </button>
      </Tooltip>
      {open && (
        <div role="menu" aria-label="Tools" className="absolute right-0 top-10 z-30 w-[220px] origin-top-right animate-pop-in rounded-[10px] border border-line bg-surface p-1 shadow-menu">
          {MENU.map((p) => (
            <MenuCheckRow
              key={p}
              {...TAB_INFO[p]}
              checked={panels.includes(p)}
              onClick={() => {
                uiApi().togglePanel(p)
                setOpen(false)
              }}
            />
          ))}
          <div role="separator" className="mx-1 my-1 h-px bg-line" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              dockApi().setLayout(defaultLayout())
              setOpen(false)
            }}
            className={MENU_ROW}
          >
            <span className="text-ink-2">
              <LayoutTemplate size={13} />
            </span>
            <span className="flex-1">Reset layout</span>
          </button>
        </div>
      )}
    </div>
  )
}
