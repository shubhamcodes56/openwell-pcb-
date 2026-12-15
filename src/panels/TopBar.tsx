import { Download, Eye, History, Redo2, Undo2 } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { goHome } from "../App"
import { useEditorAccount } from "../store/account"
import { isShown, useDock } from "../store/dock"
import { stopFollowing, usePresence } from "../store/presence"
import { tipsApi } from "../store/tips"
import { projectApi, projectStorage, useProjectStore } from "../store/projectStore"
import { uiApi, useUi, type View } from "../store/uiStore"
import { IconButton, Segmented } from "../ui/controls"
import { OpenwellMark } from "../ui/OpenwellBrand"
import { Tooltip } from "../ui/Tooltip"
import { AccountMenu } from "./AccountMenu"
import { Collaborators, OfflinePill } from "./Collaborators"
import { ExportDialogHost } from "./ExportDialog"
import { SettingsMenu } from "./SettingsMenu"
import { ShareButton, ShareDialog } from "./ShareDialog"
import { ToolsMenu } from "./ToolsMenu"

/** Minimal top-left Openwell home button returning to the project workbench. */
const BRAND = "flex h-8 shrink-0 items-center justify-center rounded-[8px] px-2 text-ink transition-colors hover:bg-chrome"

function BrandMark() {
  return <OpenwellMark className="h-[18px] w-[22px]" />
}

export function TopBar() {
  const name = useProjectStore((s) => s.project?.name ?? "")
  const canUndo = useProjectStore((s) => s.past.length > 0)
  const canRedo = useProjectStore((s) => s.future.length > 0)
  const view = useUi((s) => s.view)
  const setView = useUi((s) => s.setView)
  const viewer = useProjectStore((s) => s.role === "viewer")
  // Looking at an older version reads as a viewer, but the banner says so, and the project is not view only.
  const previewing = useProjectStore((s) => !!s.preview)
  const together = usePresence((s) => s.peers.length > 0)
  const [draft, setDraft] = useState(name)
  // Someone else's rename shows at once, except over a name the user is typing: theirs lands, then
  // the user's when they press Enter, as with any other value two people edit at once.
  const typing = useRef(false)
  // Whether a key was pressed in the field: a click in and out commits nothing, or the name it
  // showed when it was focused would land over someone else's rename made meanwhile.
  const typed = useRef(false)
  useEffect(() => {
    if (!typing.current) setDraft(name)
  }, [name])
  const [sharing, setSharing] = useState(false)
  const canShare = !!projectStorage()?.sharing
  const hasHistory = !!projectStorage()?.history
  const historyShown = useDock((s) => isShown(s.root, "history"))
  const [exporting, setExporting] = useState(false)
  // Someone signed out, on a project open to anyone with its link, has no projects to go back to.
  const signedOut = !!useEditorAccount()?.signIn

  return (
    <header className="flex h-12 shrink-0 items-center gap-3 border-b border-line bg-paper/95 px-3 backdrop-blur-md">
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        {signedOut ? (
          <span className={BRAND}>
            <BrandMark />
          </span>
        ) : (
          <Tooltip label="All projects">
            <button aria-label="All projects" onClick={goHome} className={BRAND}>
              <BrandMark />
            </button>
          </Tooltip>
        )}
        <span className="mx-0.5 text-ink-3" aria-hidden>/</span>
        <input
          aria-label="Project name"
          readOnly={viewer}
          className={`h-8 min-w-[6ch] max-w-[260px] truncate rounded-[7px] [field-sizing:content] border border-transparent bg-transparent px-2 text-[13.5px] font-[650] tracking-[-0.01em] text-ink outline-none transition-colors ${viewer ? "" : "hover:border-line focus:border-select focus:bg-surface"}`}
          value={draft}
          onChange={(e) => {
            typed.current = true
            setDraft(e.target.value)
          }}
          onFocus={() => {
            typing.current = true
            typed.current = false
          }}
          onBlur={() => {
            typing.current = false
            const v = draft.trim()
            if (typed.current && v && v !== name) projectApi().commit((p) => ({ ...p, name: v, updatedAt: Date.now() }))
            else setDraft(name)
          }}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        />
        {viewer && !previewing && (
          <Tooltip label="View only" hint={signedOut ? "You can look around, select, run checks and export. Sign in to do more." : "You can look around, select, run checks and export. Ask the owner for edit access to change it."}>
            <span className="flex h-6 shrink-0 items-center gap-1 rounded-full border border-line bg-chrome px-2 text-[11px] font-[600] text-ink-2">
              <Eye size={12} />
              View only
            </span>
          </Tooltip>
        )}
      </div>

      <div className="rounded-full border border-line bg-chrome p-0.5">
        <Segmented<View>
          size="sm"
          value={view}
          onChange={(v) => {
            // Taking another view is taking the view back from whoever this tab follows.
            stopFollowing()
            setView(v)
          }}
          options={[
            { value: "schematic", label: "Schematic" },
            { value: "pcb", label: "PCB" },
            { value: "3d", label: "3D" },
          ]}
        />
      </div>

      {/* Never narrower than what it holds: in a narrow window the project's name gives way, not these, which would slide over the views. */}
      <div className="flex flex-1 items-center justify-end gap-1.5">
        <OfflinePill />
        <Collaborators />
        <ToolsMenu />
        {hasHistory && (
          // A tab of the right panel, with the tools; lit while it shows.
          <IconButton label="Version history" hint="Every saved version, to look at, restore or fork" active={historyShown} onClick={() => uiApi().togglePanel("history")}>
            <History size={16} />
          </IconButton>
        )}
        {/* Relative: the line saying what was exported hangs under this button. */}
        <div className="relative shrink-0">
          <Tooltip label="Export" hint="Fabrication files, BOM, KiCad, Altium, STEP and more">
            <button
              type="button"
              aria-label="Export"
              onClick={() => setExporting(true)}
              className="inline-flex h-8 items-center gap-1.5 rounded-full bg-ink px-3.5 text-[12.5px] font-[600] text-surface transition-opacity hover:opacity-85"
            >
              <Download size={14} />
              <span className="hidden sm:inline">Export</span>
            </button>
          </Tooltip>
          <ExportDialogHost open={exporting} onClose={() => setExporting(false)} />
        </div>
        <span className="mx-0.5 hidden h-4 w-px shrink-0 bg-line sm:block" />
        <div className="hidden items-center gap-0.5 sm:flex">
          <IconButton label="Undo" shortcut="⌘Z" hint={together ? "Undoes your own changes, not other people's" : undefined} disabled={!canUndo || viewer} onClick={() => projectApi().undo()}>
            <Undo2 size={16} />
          </IconButton>
          <IconButton label="Redo" shortcut="⇧⌘Z" disabled={!canRedo || viewer} onClick={() => projectApi().redo()}>
            <Redo2 size={16} />
          </IconButton>
        </div>
        <span className="mx-0.5 hidden h-4 w-px shrink-0 bg-line sm:block" />
        {canShare && <ShareButton onClick={() => setSharing(true)} />}
        <SettingsMenu
          onShortcuts={() => uiApi().setShortcutsOpen(true)}
          // The tips are about the schematic, and a viewer can do none of it.
          onTips={
            viewer
              ? undefined
              : () => {
                  uiApi().setView("schematic")
                  tipsApi.start()
                }
          }
        />
        <AccountMenu />
      </div>
      {sharing && <ShareDialog onClose={() => setSharing(false)} />}
    </header>
  )
}
