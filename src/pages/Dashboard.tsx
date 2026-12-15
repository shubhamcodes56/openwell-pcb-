import {
  ArrowRight,
  ArrowUpRight,
  ChevronDown,
  CircuitBoard,
  Cloud,
  Copy,
  Download,
  Ellipsis,
  FileUp,
  Folder,
  FolderOpen,
  HardDrive,
  Layers,
  LayoutGrid,
  List,
  Loader2,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react"
import { openProjectRoute } from "../App"
import { EXAMPLES, type Example } from "../model/examples"
import { createProject } from "../model/ops"
import type { Project } from "../model/types"
import { entriesFromDrop, entriesFromFiles, isProjectFileDrop } from "../kicadImport/dropped"
import { KicadImportDialog } from "../kicadImport/KicadImportDialog"
import { ACCEPTED_EXTENSIONS, IMPORT_FORMATS, type DesignFormat } from "../kicadImport/formats"
import { useKicadImport } from "../kicadImport/useKicadImport"
import { SettingsMenu } from "../panels/SettingsMenu"
import { OpenwellMark, OpenwellWordmark } from "../ui/OpenwellBrand"
import {
  actionFailure,
  createStoredProject,
  downloadStoredProject,
  duplicateStoredProject,
  examplePreview,
  importProjectFile,
  projectPicture,
  removeStoredProject,
  renameStoredProject,
} from "../store/projectActions"
import type { ProjectStorage, StoredProjectSummary } from "../store/storage"
import { useUi } from "../store/uiStore"
import { Button, IconButton, Kbd, Segmented, useDismiss } from "../ui/controls"
import { LazyPreview } from "./BoardPreview"

type NavFilter = "overview" | "boards" | "templates"
type SortBy = "recent" | "name" | "parts"

/**
 * The Import trigger keeps exact label "Import" so menu discovery and shortcuts stay consistent.
 */
function ImportMenu({
  onProjectFile,
  onDesign,
  fullWidth = false,
  align = "left",
}: {
  onProjectFile: () => void
  onDesign: (format: DesignFormat) => void
  fullWidth?: boolean
  align?: "left" | "right"
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useDismiss(ref, open, () => setOpen(false))
  const run = (fn: () => void) => () => {
    setOpen(false)
    fn()
  }
  const item = (key: string, label: string, files: string, onClick: () => void) => (
    <button
      key={key}
      type="button"
      role="menuitem"
      onClick={run(onClick)}
      className="flex w-full items-start gap-2.5 rounded-[7px] px-2.5 py-2 text-left transition-colors duration-150 hover:bg-chrome"
    >
      <span className="mt-0.5 text-ink-2">{key === "project" ? <FileUp size={15} /> : <CircuitBoard size={15} />}</span>
      <span className="min-w-0">
        <span className="block text-[13px] font-medium text-ink">{label}</span>
        <span className="block text-[11.5px] leading-snug text-ink-3">{files}</span>
      </span>
    </button>
  )
  return (
    <div ref={ref} className={`relative ${fullWidth ? "w-full" : ""}`}>
      <Button
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={fullWidth ? "h-9 w-full justify-between" : ""}
      >
        <span className="inline-flex items-center gap-1.5">
          <Upload size={14} />
          Import
        </span>
        <ChevronDown size={14} className="text-ink-3" />
      </Button>
      {open && (
        <div
          role="menu"
          aria-label="Import from"
          className={`absolute top-11 z-30 w-[300px] animate-pop-in rounded-[10px] border border-line bg-surface p-1 shadow-menu ${
            align === "right" ? "right-0 origin-top-right" : "left-0 origin-top-left"
          }`}
        >
          {item("project", "Openwell Labs project", "A project file (.json) downloaded from Openwell Labs", onProjectFile)}
          <div className="mx-1 my-1 h-px bg-line" />
          {IMPORT_FORMATS.map((f) => item(f.id, f.label, f.files, () => onDesign(f.id)))}
        </div>
      )}
    </div>
  )
}

function relativeTime(ts: number) {
  const s = Math.round((Date.now() - ts) / 1000)
  if (s < 60) return "just now"
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h} h ago`
  const d = Math.round(h / 24)
  if (d < 30) return `${d} d ago`
  return new Date(ts).toLocaleDateString()
}

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`
const partCount = (p: Project) => p.components.filter((c) => !c.ref.startsWith("#")).length
const boardSize = (p: Project) => `${Number(p.board.width.toFixed(1))} × ${Number(p.board.height.toFixed(1))} mm`

function ProjectPreview({ meta, storage }: { meta: StoredProjectSummary; storage: ProjectStorage }) {
  return (
    <LazyPreview
      id={`${meta.id}@${meta.updatedAt}@${meta.thumbnail?.madeAt ?? 0}`}
      load={() => projectPicture(storage, meta)}
      className="h-full w-full animate-fade-in"
    />
  )
}

interface ProjectActions {
  open: () => void
  rename: () => void
  duplicate: () => void
  download: () => void
  remove: () => void
}

function MenuItem({ icon, danger = false, onClick, children }: { icon: ReactNode; danger?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      role="menuitem"
      onClick={onClick}
      className={`flex h-8 w-full items-center gap-2.5 rounded-[7px] px-2.5 text-left text-[13px] transition-colors duration-150 ${
        danger ? "text-danger hover:bg-danger-soft" : "text-ink hover:bg-chrome"
      }`}
    >
      <span className={danger ? "" : "text-ink-2"}>{icon}</span>
      {children}
    </button>
  )
}

function ProjectMenu({ name, actions }: { name: string; actions: ProjectActions }) {
  const [open, setOpen] = useState(false)
  const [up, setUp] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useDismiss(ref, open, () => setOpen(false))
  const run = (fn: () => void) => () => {
    setOpen(false)
    fn()
  }
  return (
    <div ref={ref} className="relative shrink-0">
      <IconButton
        label={`More actions for ${name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          setUp(e.currentTarget.getBoundingClientRect().bottom + 240 > window.innerHeight)
          setOpen(!open)
        }}
        className={`!h-7 !w-7 ${open ? "bg-chrome-2 !text-ink" : "!text-ink-3"}`}
      >
        <Ellipsis size={16} />
      </IconButton>
      {open && (
        <div
          role="menu"
          className={`absolute right-0 z-30 w-[208px] animate-pop-in rounded-[10px] border border-line bg-surface p-1 shadow-menu ${
            up ? "bottom-8 origin-bottom-right" : "top-8 origin-top-right"
          }`}
        >
          <MenuItem icon={<FolderOpen size={15} />} onClick={run(actions.open)}>
            Open
          </MenuItem>
          <MenuItem icon={<Pencil size={15} />} onClick={run(actions.rename)}>
            Rename
          </MenuItem>
          <MenuItem icon={<Copy size={15} />} onClick={run(actions.duplicate)}>
            Duplicate
          </MenuItem>
          <MenuItem icon={<Download size={15} />} onClick={run(actions.download)}>
            Download project file
          </MenuItem>
          <div className="mx-1 my-1 h-px bg-line" />
          <MenuItem icon={<Trash2 size={15} />} danger onClick={run(actions.remove)}>
            Delete…
          </MenuItem>
        </div>
      )}
    </div>
  )
}

/** In-place rename; Enter or leaving the field keeps the name, Escape drops it. */
function RenameField({ name, onDone }: { name: string; onDone: (name: string | null) => void }) {
  const [draft, setDraft] = useState(name)
  const cancelled = useRef(false)
  return (
    <input
      autoFocus
      aria-label="Rename project"
      className="field h-[24px] px-1.5 py-0 text-[13px] font-[650]"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onFocus={(e) => e.target.select()}
      onBlur={() => onDone(cancelled.current ? null : draft.trim() || null)}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur()
        if (e.key === "Escape") {
          cancelled.current = true
          e.currentTarget.blur()
        }
      }}
    />
  )
}

interface ItemProps {
  meta: StoredProjectSummary
  storage: ProjectStorage
  renaming: boolean
  onRenamed: (name: string | null) => void
  actions: ProjectActions
}

/** Architectural precision board card with studio blueprint grid, telemetry footer, and hover launch hint. */
function ProjectCard({ meta, storage, renaming, onRenamed, actions }: ItemProps) {
  return (
    <li className="group flex flex-col overflow-hidden rounded-[14px] border border-line bg-surface p-1.5 transition-[border-color,box-shadow,transform] duration-150 ease-out hover:-translate-y-0.5 hover:border-ink-3/70 hover:shadow-float">
      <button
        onClick={actions.open}
        aria-label={`Open ${meta.name}`}
        className="studio relative flex aspect-[16/10] w-full items-center justify-center overflow-hidden rounded-[10px] p-4 ring-1 ring-inset ring-white/[0.08]"
      >
        <div className="h-full w-full transition-transform duration-300 ease-out group-hover:scale-[1.03]">
          <ProjectPreview meta={meta} storage={storage} />
        </div>
        <span className="pointer-events-none absolute bottom-2 right-2 inline-flex items-center gap-1 rounded-full bg-surface/90 px-2.5 py-1 text-[11px] font-medium text-ink opacity-0 shadow-chip backdrop-blur transition-opacity duration-150 group-hover:opacity-100">
          Open <ArrowUpRight size={12} />
        </span>
      </button>
      <div className="flex items-start gap-2 px-2 pb-1.5 pt-2.5">
        <div className="min-w-0 flex-1">
          {renaming ? (
            <RenameField name={meta.name} onDone={onRenamed} />
          ) : (
            <button onClick={actions.open} className="block max-w-full truncate text-left text-[13.5px] font-[650] tracking-[-0.01em] text-ink">
              {meta.name}
            </button>
          )}
          <div className="mt-1 flex items-center gap-2 text-[11.5px] tabular-nums text-ink-3">
            <span>{plural(meta.componentCount, "part")}</span>
            <span aria-hidden>·</span>
            <span className="truncate">Edited {relativeTime(meta.updatedAt)}</span>
          </div>
        </div>
        <ProjectMenu name={meta.name} actions={actions} />
      </div>
    </li>
  )
}

function ProjectRow({ meta, storage, renaming, onRenamed, actions }: ItemProps) {
  return (
    <li className="group flex items-center gap-4 px-3.5 py-2.5 transition-colors duration-150 hover:bg-hover">
      <button
        onClick={actions.open}
        aria-label={`Open ${meta.name}`}
        className="studio flex h-11 w-[72px] shrink-0 items-center justify-center overflow-hidden rounded-[7px] p-1.5 ring-1 ring-inset ring-white/[0.06]"
      >
        <ProjectPreview meta={meta} storage={storage} />
      </button>
      <div className="min-w-0 flex-1">
        {renaming ? (
          <RenameField name={meta.name} onDone={onRenamed} />
        ) : (
          <button onClick={actions.open} className="block max-w-full truncate text-left text-[13.5px] font-[650] text-ink">
            {meta.name}
          </button>
        )}
        <div className="truncate text-[12px] text-ink-2">{meta.description || "Schematic & 2-layer PCB"}</div>
      </div>
      <div className="mono hidden w-20 shrink-0 text-right text-[12px] tabular-nums text-ink-2 sm:block">{plural(meta.componentCount, "part")}</div>
      <div className="hidden w-28 shrink-0 text-right text-[12px] tabular-nums text-ink-3 md:block">{relativeTime(meta.updatedAt)}</div>
      <ProjectMenu name={meta.name} actions={actions} />
    </li>
  )
}

function ExampleTemplateCard({ example, onOpen }: { example: Example; onOpen: () => void }) {
  const p = example.project
  return (
    <button
      onClick={onOpen}
      className="group flex flex-col overflow-hidden rounded-[14px] border border-line bg-surface p-1.5 text-left transition-[border-color,box-shadow,transform] duration-150 ease-out hover:-translate-y-0.5 hover:border-ink-3/70 hover:shadow-float"
    >
      <div className="studio relative flex aspect-[4/3] items-center justify-center overflow-hidden rounded-[10px] p-3 ring-1 ring-inset ring-white/[0.08]">
        <div className="h-full w-full transition-transform duration-300 ease-out group-hover:scale-[1.04]">
          <LazyPreview id={example.id} load={() => examplePreview(example)} />
        </div>
        <span className="pointer-events-none absolute bottom-2 right-2 inline-flex items-center gap-1 rounded-full bg-surface/90 px-2 py-0.5 text-[10.5px] font-medium text-ink opacity-0 shadow-chip backdrop-blur transition-opacity duration-150 group-hover:opacity-100">
          Use template <ArrowUpRight size={11} />
        </span>
      </div>
      <div className="px-2 pb-1.5 pt-2.5">
        <div className="truncate text-[13px] font-[650] text-ink">{example.name}</div>
        <div className="mt-0.5 line-clamp-2 text-[12px] leading-[1.4] text-ink-2 [text-wrap:pretty]">{example.description}</div>
        <div className="mono mt-2 flex items-center gap-1.5 text-[11px] tabular-nums text-ink-3">
          <span>{plural(partCount(p), "part")}</span>
          <span aria-hidden>·</span>
          <span>{boardSize(p)}</span>
        </div>
      </div>
    </button>
  )
}

function ConfirmDelete({
  meta,
  location,
  onCancel,
  onConfirm,
}: {
  meta: StoredProjectSummary
  location: ProjectStorage["location"]
  onCancel: () => void
  onConfirm: () => void
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel()
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onCancel])
  return (
    <div
      className="fixed inset-0 z-50 flex animate-fade-in items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel()
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="delete-title"
        aria-describedby="delete-detail"
        className="w-full max-w-[400px] animate-pop-in rounded-[var(--radius-panel)] border border-line bg-surface p-5 shadow-dialog"
      >
        <h2 id="delete-title" className="text-[15px] font-[650] text-ink">
          Delete “{meta.name}”?
        </h2>
        <p id="delete-detail" className="mt-1.5 text-[13px] text-ink-2">
          {location === "folder"
            ? "Its file is moved from your projects folder to the trash."
            : `${location === "account" ? "It is deleted from your account and can't be brought back." : "It is only saved in this browser, so it can't be brought back."} Download the project file first to keep a copy.`}
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <Button onClick={onCancel}>Cancel</Button>
          <Button autoFocus variant="danger" onClick={onConfirm}>
            <Trash2 size={15} /> Delete project
          </Button>
        </div>
      </div>
    </div>
  )
}

export function Dashboard({ storage }: { storage: ProjectStorage }) {
  const [projects, setProjects] = useState<StoredProjectSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  const [nav, setNav] = useState<NavFilter>("overview")
  const [sortBy, setSortBy] = useState<SortBy>("recent")
  const [activeExampleId, setActiveExampleId] = useState<string>(EXAMPLES[0]?.id ?? "")
  const [renaming, setRenaming] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<StoredProjectSummary | null>(null)
  const [dropping, setDropping] = useState(false)
  const view = useUi((s) => s.settings.projectsView)
  const fileRef = useRef<HTMLInputElement>(null)
  const kicadRef = useRef<HTMLInputElement>(null)
  const kicad = useKicadImport(storage)
  const designFormat = useRef<DesignFormat | undefined>(undefined)
  const pickDesign = (format: DesignFormat) => {
    const input = kicadRef.current
    if (!input) return
    designFormat.current = format
    input.accept = (IMPORT_FORMATS.find((f) => f.id === format)?.extensions ?? ACCEPTED_EXTENSIONS).join(",")
    input.click()
  }
  const searchRef = useRef<HTMLInputElement>(null)
  const dragDepth = useRef(0)

  useEffect(
    () =>
      storage.watchList(
        (list) => setProjects(list),
        () =>
          setError(
            storage.location === "folder"
              ? "Couldn't read your projects folder. Check that it is still there."
              : "Couldn't load your projects. Check your connection and reload the page.",
          ),
      ),
    [storage],
  )

  const sortedProjects = useMemo(() => {
    const all = [...(projects ?? [])]
    if (sortBy === "name") all.sort((a, b) => a.name.localeCompare(b.name))
    else if (sortBy === "parts") all.sort((a, b) => b.componentCount - a.componentCount || b.updatedAt - a.updatedAt)
    else all.sort((a, b) => b.updatedAt - a.updatedAt)
    return all
  }, [projects, sortBy])

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return q ? sortedProjects.filter((m) => `${m.name}\n${m.description}`.toLowerCase().includes(q)) : sortedProjects
  }, [sortedProjects, query])

  const featuredProject = useMemo(() => {
    if (!projects?.length) return null
    return [...projects].sort((a, b) => b.updatedAt - a.updatedAt)[0]
  }, [projects])

  const activeExample = useMemo(() => EXAMPLES.find((e) => e.id === activeExampleId) ?? EXAMPLES[0], [activeExampleId])

  const totalParts = useMemo(() => (projects ?? []).reduce((sum, p) => sum + p.componentCount, 0), [projects])

  // "/" jumps to search from anywhere.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey) return
      if (e.target instanceof Element && e.target.closest("input, textarea, [contenteditable]")) return
      e.preventDefault()
      searchRef.current?.focus()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  const attempt = (doing: string, action: () => Promise<unknown>) => {
    setError(null)
    action().catch((e: unknown) => setError(actionFailure(e, doing, storage.location)))
  }

  const importFile = (file: File) => attempt("import the project", async () => openProjectRoute(await importProjectFile(storage, file)))
  const createAndOpen = async (project: Project) => openProjectRoute(await createStoredProject(storage, project))
  const newProject = () => attempt("create the project", () => createAndOpen(createProject()))
  const openExample = (e: Example) => attempt("open the example", () => createAndOpen(e.project))

  const actionsFor = (m: StoredProjectSummary): ProjectActions => ({
    open: () => openProjectRoute(m.id),
    rename: () => setRenaming(m.id),
    duplicate: () => attempt("duplicate the project", () => duplicateStoredProject(storage, m)),
    download: () => attempt("download the project", () => downloadStoredProject(storage, m)),
    remove: () => setDeleting(m),
  })

  const renamed = (m: StoredProjectSummary) => (name: string | null) => {
    setRenaming(null)
    if (!name || name === m.name) return
    attempt("rename the project", () => renameStoredProject(storage, m, name))
  }

  const cancelDelete = useCallback(() => setDeleting(null), [])
  const confirmDelete = () => {
    if (!deleting) return
    const { id } = deleting
    setDeleting(null)
    attempt("delete the project", () => removeStoredProject(storage, id))
  }

  const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes("Files")

  const storagePill =
    storage.location === "account"
      ? "Cloud sync active"
      : storage.location === "folder"
        ? "Saved on your computer"
        : "Saved locally"

  const navItems: { id: NavFilter; label: string; count?: number; icon: ReactNode }[] = [
    { id: "overview", label: "Studio Overview", icon: <Sparkles size={14} /> },
    { id: "boards", label: "Your Boards", count: projects?.length ?? 0, icon: <Layers size={14} /> },
    { id: "templates", label: "Reference Boards", count: EXAMPLES.length, icon: <CircuitBoard size={14} /> },
  ]

  const isSearching = query.trim().length > 0

  return (
    <div
      data-scroll-root
      className="flex h-full flex-col overflow-hidden bg-paper lg:flex-row"
      onDragEnter={(e) => {
        if (!hasFiles(e)) return
        dragDepth.current++
        setDropping(true)
      }}
      onDragLeave={(e) => {
        if (hasFiles(e) && --dragDepth.current <= 0) setDropping(false)
      }}
      onDragOver={(e) => hasFiles(e) && e.preventDefault()}
      onDrop={(e) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        dragDepth.current = 0
        setDropping(false)
        const dropped = e.dataTransfer.files
        if (isProjectFileDrop(dropped)) return importFile(dropped[0])
        kicad.controller.startFromDrop(entriesFromDrop(e.dataTransfer))
      }}
    >
      {/* Hidden file inputs shared across sidebar and mobile action controls */}
      <input
        ref={fileRef}
        type="file"
        accept=".json,application/json"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0]
          if (f) importFile(f)
          e.target.value = ""
        }}
      />
      <input
        ref={kicadRef}
        type="file"
        multiple
        accept={ACCEPTED_EXTENSIONS.join(",")}
        className="hidden"
        aria-label="Design files"
        onChange={(e) => {
          if (e.target.files?.length) kicad.controller.start(entriesFromFiles(e.target.files), designFormat.current)
          e.target.value = ""
        }}
      />

      {/* Left Workbench Sidebar (Desktop) */}
      <aside className="hidden w-[256px] shrink-0 flex-col border-r border-line bg-chrome lg:flex">
        <div className="flex h-14 items-center justify-between border-b border-line px-4">
          <a href="/" className="flex items-center gap-2.5 text-[15px] font-[750] tracking-[-0.01em] text-ink hover:opacity-90">
            <OpenwellMark className="h-[20px] w-[24px]" />
            <OpenwellWordmark />
          </a>
          <SettingsMenu />
        </div>

        <div className="flex flex-col gap-2 border-b border-line p-3.5">
          <Button variant="primary" onClick={newProject} className="h-9 w-full justify-between px-3">
            <span className="inline-flex items-center gap-2">
              <Plus size={15} />
              New blank board
            </span>
            <ArrowRight size={14} className="opacity-70" />
          </Button>
          <ImportMenu fullWidth onProjectFile={() => fileRef.current?.click()} onDesign={pickDesign} />
        </div>

        <nav aria-label="Workspace sections" className="flex-1 space-y-1 p-3">
          <div className="px-2 pb-1 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-ink-3">Workspace</div>
          {navItems.map((item) => {
            const active = nav === item.id && !isSearching
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setQuery("")
                  setNav(item.id)
                }}
                className={`flex w-full items-center justify-between rounded-[8px] px-2.5 py-2 text-[13px] font-medium transition-colors duration-150 ${
                  active ? "bg-surface text-ink shadow-chip ring-1 ring-line" : "text-ink-2 hover:bg-chrome-2/60 hover:text-ink"
                }`}
              >
                <span className="flex items-center gap-2">
                  {item.icon}
                  {item.label}
                </span>
                {item.count !== undefined && (
                  <span className="mono rounded-[5px] bg-chrome-2 px-1.5 py-0.5 text-[10.5px] tabular-nums text-ink-2">{item.count}</span>
                )}
              </button>
            )
          })}

          <div className="pt-5">
            <div className="px-2 pb-1.5 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-ink-3">Telemetry</div>
            <div className="grid grid-cols-2 gap-1.5">
              <div className="rounded-[9px] border border-line bg-surface px-2.5 py-2">
                <div className="text-[10.5px] text-ink-3">Boards</div>
                <div className="mono mt-0.5 text-[16px] font-[700] tabular-nums text-ink">{projects?.length ?? "—"}</div>
              </div>
              <div className="rounded-[9px] border border-line bg-surface px-2.5 py-2">
                <div className="text-[10.5px] text-ink-3">Parts</div>
                <div className="mono mt-0.5 text-[16px] font-[700] tabular-nums text-ink">{projects ? totalParts : "—"}</div>
              </div>
            </div>
          </div>
        </nav>

        <div className="border-t border-line p-3.5 text-[11.5px] leading-relaxed text-ink-3">
          <div className="flex items-center gap-2 font-medium text-ink-2">
            {storage.location === "account" ? (
              <Cloud size={13} className="shrink-0" />
            ) : storage.location === "folder" ? (
              <Folder size={13} className="shrink-0" />
            ) : (
              <HardDrive size={13} className="shrink-0" />
            )}
            <span>{storagePill}</span>
          </div>
          <p className="mt-1 [text-wrap:pretty]">
            {storage.location === "account"
              ? "Projects are saved to your account as you work, and open on any computer you sign in on."
              : storage.location === "folder"
                ? "Projects are saved as you work, each a file in your projects folder on this computer. Copy a file to back a project up or move it to another computer."
                : "Projects are saved in this browser. Download a project file to back one up or move it to another device."}
          </p>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Top Command Strip */}
        <header className="flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-line bg-paper px-4 py-2 sm:px-6">
          <div className="flex items-center gap-2.5 lg:hidden">
            <a href="/" className="flex items-center gap-2 text-[14px] font-[750] text-ink">
              <OpenwellMark className="h-[18px] w-[22px]" />
              <OpenwellWordmark compact />
            </a>
          </div>

          <label className="relative flex min-w-0 flex-1 items-center sm:max-w-[380px]">
            <Search size={14} className="pointer-events-none absolute left-3 text-ink-3" />
            <input
              ref={searchRef}
              type="search"
              aria-label="Search projects"
              placeholder="Search boards and designs…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Escape") return
                setQuery("")
                e.currentTarget.blur()
              }}
              className="field peer h-9 w-full rounded-[9px] pl-8 pr-9 text-[13px]"
            />
            <span className="pointer-events-none absolute right-2.5 peer-focus:hidden">
              <Kbd>/</Kbd>
            </span>
          </label>

          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1.5 lg:hidden">
              <SettingsMenu />
              <ImportMenu align="right" onProjectFile={() => fileRef.current?.click()} onDesign={pickDesign} />
              <Button variant="primary" onClick={newProject}>
                <Plus size={14} /> New
              </Button>
            </div>
            <div className="hidden items-center gap-2 sm:flex">
              <label className="flex items-center gap-1.5 text-[12px] text-ink-3">
                <span>Sort</span>
                <select
                  aria-label="Sort projects"
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as SortBy)}
                  className="h-8 rounded-[7px] border border-line bg-surface px-2 text-[12.5px] font-medium text-ink outline-none focus:border-select"
                >
                  <option value="recent">Recent</option>
                  <option value="name">Name</option>
                  <option value="parts">Part count</option>
                </select>
              </label>
              <Segmented<"grid" | "list">
                value={view}
                onChange={(projectsView) => useUi.getState().updateSettings({ projectsView })}
                options={[
                  { value: "grid", label: <LayoutGrid size={15} aria-label="Grid" />, title: "Grid view" },
                  { value: "list", label: <List size={15} aria-label="List" />, title: "List view" },
                ]}
              />
            </div>
          </div>
        </header>

        {/* Scrollable Workbench Canvas */}
        <main className="scroll-thin flex-1 overflow-y-auto px-4 py-6 sm:px-7">
          <div className="mx-auto max-w-[1260px]">
            {/* Mobile compact nav & scope line */}
            <div className="mb-5 flex flex-wrap items-center justify-between gap-2 lg:hidden">
              <div className="flex gap-1.5">
                {navItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setQuery("")
                      setNav(item.id)
                    }}
                    className={`rounded-full border px-3 py-1 text-[12px] font-medium transition-colors ${
                      nav === item.id && !isSearching ? "border-ink bg-ink text-surface" : "border-line bg-surface text-ink-2"
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <p className="text-[12px] text-ink-3">
                Draw schematics, route PCBs, and export Gerbers, all {storage.location === "folder" ? "on your computer" : "in the browser"}.
              </p>
            </div>

            {error && (
              <div role="alert" className="mb-5 flex items-center gap-3 rounded-[10px] border border-danger/25 bg-danger-soft py-2 pl-3.5 pr-1.5 text-[13px] text-danger">
                <span className="flex-1">{error}</span>
                <IconButton label="Dismiss" onClick={() => setError(null)} className="!h-7 !w-7 !text-danger hover:!bg-danger/10">
                  <X size={15} />
                </IconButton>
              </div>
            )}

            {/* OVERVIEW BENTO SPLIT: Featured Workspace + Interactive Starter Switcher */}
            {nav === "overview" && !isSearching && (
              <section aria-labelledby="workbench-heading" className="mb-8">
                <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
                  <div>
                    <div className="mono text-[10.5px] font-semibold uppercase tracking-[0.16em] text-ink-3">Openwell PCB Workbench</div>
                    <h1 id="workbench-heading" className="mt-1 text-[24px] font-[720] tracking-[-0.025em] text-ink [text-wrap:balance]">
                      Schematic, layout & AI routing studio
                    </h1>
                  </div>
                  <p className="hidden text-[12.5px] text-ink-2 lg:block">
                    Draw the schematic, lay out and route the board, and export Gerbers, all {storage.location === "folder" ? "on your computer" : "in the browser"}.
                  </p>
                </div>

                <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
                  {/* Left 7 cols: Resume Last Board Spotlight OR Quick Launch Canvas */}
                  <div className="flex flex-col overflow-hidden rounded-[16px] border border-line bg-surface p-2 xl:col-span-7">
                    {featuredProject ? (
                      <>
                        <button
                          onClick={() => openProjectRoute(featuredProject.id)}
                          aria-label={`Resume ${featuredProject.name}`}
                          className="studio group relative flex min-h-[230px] flex-1 items-center justify-center overflow-hidden rounded-[10px] p-5 ring-1 ring-inset ring-white/[0.08]"
                        >
                          <div className="h-full max-h-[250px] w-full transition-transform duration-300 ease-out group-hover:scale-[1.03]">
                            <ProjectPreview meta={featuredProject} storage={storage} />
                          </div>
                          <span className="pointer-events-none absolute left-3 top-3 rounded-full border border-white/15 bg-black/70 px-2.5 py-0.5 text-[10.5px] font-medium uppercase tracking-[0.08em] text-white/90 backdrop-blur">
                            Last edited
                          </span>
                        </button>
                        <div className="flex flex-wrap items-center justify-between gap-3 px-2.5 pb-2 pt-3">
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-[15px] font-[700] tracking-[-0.015em] text-ink">{featuredProject.name}</div>
                            <div className="mt-0.5 text-[12px] tabular-nums text-ink-2">
                              Edited {relativeTime(featuredProject.updatedAt)} · {plural(featuredProject.componentCount, "part")}
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <Button onClick={() => openExample(activeExample)} className="hidden sm:inline-flex">
                              Clone template
                            </Button>
                            <Button variant="primary" onClick={() => openProjectRoute(featuredProject.id)}>
                              Resume board <ArrowRight size={14} />
                            </Button>
                          </div>
                        </div>
                      </>
                    ) : (
                      <>
                        <button
                          onClick={newProject}
                          className="studio group relative flex min-h-[230px] flex-1 flex-col items-center justify-center overflow-hidden rounded-[10px] p-6 text-center ring-1 ring-inset ring-white/[0.08]"
                        >
                          <span className="flex size-12 items-center justify-center rounded-full border border-white/20 bg-white/10 text-white transition-transform duration-200 group-hover:scale-105">
                            <Plus size={22} />
                          </span>
                          <div className="mt-3 text-[15px] font-[650] text-white">Start a blank two-layer board</div>
                          <div className="mt-1 max-w-[38ch] text-[12.5px] text-white/70">
                            Open an empty schematic + PCB canvas or drag and drop a KiCad, Altium, or EAGLE archive anywhere here.
                          </div>
                        </button>
                        <div className="flex items-center justify-between px-2.5 pb-2 pt-3 text-[12px] text-ink-2">
                          <span>Includes Chat with Openwell AI + live LCSC parts</span>
                          <Button variant="primary" onClick={newProject}>
                            New project <ArrowRight size={14} />
                          </Button>
                        </div>
                      </>
                    )}
                  </div>

                  {/* Right 5 cols: Interactive Starter Reference Selector */}
                  <div className="flex flex-col overflow-hidden rounded-[16px] border border-line bg-surface xl:col-span-5">
                    <div className="flex items-center justify-between border-b border-line px-4 py-3">
                      <div>
                        <h2 className="text-[13.5px] font-[650] text-ink">Reference Starter Designs</h2>
                        <p className="text-[11.5px] text-ink-3">Select a routed & poured circuit to preview and clone</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setNav("templates")}
                        className="text-[12px] font-medium text-ink-2 hover:text-ink"
                      >
                        View all →
                      </button>
                    </div>

                    {activeExample && (
                      <div className="border-b border-line bg-chrome/60 p-2">
                        <div className="studio flex h-[128px] items-center justify-center overflow-hidden rounded-[8px] p-2.5 ring-1 ring-inset ring-white/[0.06]">
                          <LazyPreview id={`spotlight-${activeExample.id}`} load={() => examplePreview(activeExample)} />
                        </div>
                      </div>
                    )}

                    <ul className="divide-y divide-line overflow-y-auto">
                      {EXAMPLES.map((e) => {
                        const selected = activeExample?.id === e.id
                        const p = e.project
                        return (
                          <li key={e.id}>
                            <div
                              onMouseEnter={() => setActiveExampleId(e.id)}
                              className={`flex items-center justify-between gap-2 px-3.5 py-2.5 transition-colors duration-150 ${
                                selected ? "bg-chrome" : "hover:bg-hover"
                              }`}
                            >
                              <button
                                type="button"
                                onClick={() => setActiveExampleId(e.id)}
                                className="min-w-0 flex-1 text-left"
                              >
                                <div className="truncate text-[13px] font-[600] text-ink">{e.name}</div>
                                <div className="mono truncate text-[11px] tabular-nums text-ink-3">
                                  {plural(partCount(p), "part")} · {boardSize(p)}
                                </div>
                              </button>
                              <button
                                type="button"
                                onClick={() => openExample(e)}
                                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[6px] border border-line bg-surface px-2.5 text-[11.5px] font-medium text-ink transition-colors hover:border-ink-3 hover:bg-chrome-2"
                              >
                                Clone <ArrowUpRight size={12} />
                              </button>
                            </div>
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                </div>
              </section>
            )}

            {/* REFERENCE BOARDS GALLERY TAB */}
            {nav === "templates" && !isSearching && (
              <section aria-labelledby="templates-heading" className="mb-8">
                <div className="mb-4 flex items-end justify-between gap-3">
                  <div>
                    <h2 id="templates-heading" className="text-[18px] font-[700] tracking-[-0.015em] text-ink">
                      Reference Starter Boards
                    </h2>
                    <p className="mt-0.5 text-[12.5px] text-ink-2">
                      Pre-routed, poured PCB examples — each click clones an editable copy into your workspace.
                    </p>
                  </div>
                  <Button variant="primary" onClick={newProject}>
                    <Plus size={14} /> Start blank
                  </Button>
                </div>
                <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
                  {EXAMPLES.map((e) => (
                    <ExampleTemplateCard key={e.id} example={e} onOpen={() => openExample(e)} />
                  ))}
                </div>
              </section>
            )}

            {/* USER PROJECTS LISTING (Shown on Overview, Boards tab, or active Search) */}
            {(nav !== "templates" || isSearching) && (
              <section aria-labelledby="projects-title">
                <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
                  <h2 id="projects-title" className="flex items-center gap-2 text-[15px] font-[680] tracking-[-0.01em] text-ink">
                    {isSearching ? `Search results for “${query.trim()}”` : "Your Boards"}
                    {!!projects?.length && (
                      <span className="mono rounded-full bg-chrome-2 px-2 py-0.5 text-[11px] font-[600] tabular-nums text-ink-2">
                        {shown.length}
                      </span>
                    )}
                  </h2>
                  {isSearching && (
                    <button type="button" onClick={() => setQuery("")} className="text-[12px] font-medium text-ink-2 hover:text-ink">
                      Clear search
                    </button>
                  )}
                </div>

                {projects === null ? (
                  <div className="flex items-center justify-center gap-2 rounded-[14px] border border-line bg-surface px-6 py-12 text-[13px] text-ink-3">
                    <Loader2 size={15} className="animate-spin" /> Loading your projects
                  </div>
                ) : projects.length === 0 ? (
                  <div className="flex flex-col items-center rounded-[14px] border border-dashed border-line bg-surface px-6 py-12 text-center">
                    <span className="flex size-11 items-center justify-center rounded-full bg-chrome text-ink-2">
                      <CircuitBoard size={20} />
                    </span>
                    <p className="mt-3 font-[650] text-ink">No projects yet</p>
                    <p className="mt-1 max-w-[46ch] text-[13px] text-ink-2">
                      Create a blank board, clone a reference design above, or drop a KiCad, Altium, or EAGLE archive here.
                    </p>
                  </div>
                ) : shown.length === 0 ? (
                  <p className="rounded-[14px] border border-line bg-surface px-5 py-10 text-center text-ink-2">
                    No projects match “{query.trim()}”.
                  </p>
                ) : view === "grid" ? (
                  <ul className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
                    {shown.map((m) => (
                      <ProjectCard key={m.id} meta={m} storage={storage} renaming={renaming === m.id} onRenamed={renamed(m)} actions={actionsFor(m)} />
                    ))}
                  </ul>
                ) : (
                  <div className="overflow-hidden rounded-[14px] border border-line bg-surface">
                    <div className="flex items-center gap-4 border-b border-line bg-chrome/50 px-3.5 py-2 text-[11px] font-[600] uppercase tracking-[0.06em] text-ink-3">
                      <span className="w-[72px] shrink-0" />
                      <span className="flex-1">Board</span>
                      <span className="hidden w-20 shrink-0 text-right sm:block">Parts</span>
                      <span className="hidden w-28 shrink-0 text-right md:block">Modified</span>
                      <span className="w-7 shrink-0" />
                    </div>
                    <ul className="divide-y divide-line">
                      {shown.map((m) => (
                        <ProjectRow key={m.id} meta={m} storage={storage} renaming={renaming === m.id} onRenamed={renamed(m)} actions={actionsFor(m)} />
                      ))}
                    </ul>
                  </div>
                )}
              </section>
            )}
          </div>
        </main>
      </div>

      {dropping && (
        <div className="pointer-events-none fixed inset-0 z-40 flex animate-fade-in items-center justify-center bg-paper/85 p-6 backdrop-blur-sm">
          <div className="flex flex-col items-center rounded-[16px] border-2 border-dashed border-ink-3 bg-surface px-12 py-10 text-center shadow-dialog">
            <FileUp size={26} className="text-ink" />
            <p className="mt-3 text-[15px] font-[650] text-ink">Drop to import</p>
            <p className="mt-1 text-[13px] text-ink-2">An Openwell Labs project file (.json), or a KiCad, Altium or EAGLE design, its files or its folder</p>
          </div>
        </div>
      )}

      <KicadImportDialog
        state={kicad.state}
        controller={kicad.controller}
        onOpen={(id) => {
          kicad.controller.close()
          openProjectRoute(id)
        }}
      />
      {deleting && <ConfirmDelete meta={deleting} location={storage.location} onCancel={cancelDelete} onConfirm={confirmDelete} />}
    </div>
  )
}
