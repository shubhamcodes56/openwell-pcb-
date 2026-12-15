import { watch, type FSWatcher } from "node:fs"
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { applyChanges } from "../../host/project-changes"
import { uid } from "../../src/lib/id"
import type {
  ChangesEvent,
  OutgoingBatch,
  ProjectRecord,
  PushOutcome,
  RemoteBatch,
  SaveOutcome,
  StoredProject,
  StoredProjectSummary,
} from "../../src/store/storage"

// The projects folder: each project is one file, `<id>.json`, the editor's own project file (what
// the Export dialog's "Project file" downloads), so a project can be backed up, synced or opened
// in the web editor as it is. The main process is the only writer: the editor windows and the
// assistants' tool calls all go through here, one change at a time, so two of them never write
// over each other. What the editor needs beside the files (each project's revision, the batches
// open windows follow) is kept in an index outside the folder, per computer.
//
// The folder is the truth: a file added, changed or deleted by another program (a sync client, a
// copy from a backup) is noticed (`rescan`) and every open window follows it, as it follows a
// collaborator's edit in the hosted app.

/** The batches kept per project for open windows to follow; one further behind loads the project again. */
const LOG_LENGTH = 200
const EXT = ".json"

interface Entry {
  id: string
  name: string
  description: string
  componentCount: number
  createdAt: number
  updatedAt: number
  revision: number
  /** The file as last written or read here, to tell another program's change from this one's. */
  seen: { size: number; mtimeMs: number }
}

export interface ProjectFolderEvents {
  /** The list of projects may have changed. */
  listChanged?(): void
  /** A project changed (or was deleted). */
  projectChanged?(id: string): void
}

export interface ProjectFolderOptions extends ProjectFolderEvents {
  /** Where the index is kept, outside the folder. */
  indexFile: string
  /** Delete a project's file: to the trash, in the app. */
  trash?(file: string): Promise<void>
}

/** A project file's format version, without reading the project: 0 for a bare project from before the envelope. */
export function fileVersion(file: unknown): number {
  const version = file && typeof file === "object" ? (file as { version?: unknown }).version : undefined
  return typeof version === "number" ? version : 0
}

/** The project inside a file, enveloped or bare. */
function projectOf(file: unknown): Record<string, unknown> | null {
  if (!file || typeof file !== "object") return null
  const inner = (file as { project?: unknown }).project
  if (inner && typeof inner === "object") return inner as Record<string, unknown>
  return Array.isArray((file as { components?: unknown }).components) ? (file as Record<string, unknown>) : null
}

/** What the projects list shows of a file, read without opening the project. */
export function summaryOf(content: string, fallbackName: string): Pick<Entry, "name" | "description" | "componentCount"> | null {
  let file: unknown
  try {
    file = JSON.parse(content)
  } catch {
    return null
  }
  const project = projectOf(file)
  if (!project) return null
  const components = Array.isArray(project.components) ? (project.components as { ref?: unknown }[]) : []
  return {
    name: typeof project.name === "string" && project.name.trim() ? project.name : fallbackName,
    description: typeof project.description === "string" ? project.description : "",
    // As `summarizeProject` counts them: power and ground symbols (`#PWR1`) aren't parts.
    componentCount: components.filter((c) => !(typeof c?.ref === "string" && c.ref.startsWith("#"))).length,
  }
}

const isProjectFile = (name: string) => name.endsWith(EXT) && !name.startsWith(".")
const idOf = (name: string) => name.slice(0, -EXT.length)

export class ProjectFolder {
  private entries = new Map<string, Entry>()
  private logs = new Map<string, RemoteBatch[]>()
  private queue: Promise<unknown> = Promise.resolve()
  private watcher: FSWatcher | null = null
  private rescanTimer: ReturnType<typeof setTimeout> | null = null

  private constructor(
    readonly dir: string,
    private readonly options: ProjectFolderOptions,
  ) {}

  /** Open the folder (made if missing) and read what is in it. */
  static async open(dir: string, options: ProjectFolderOptions): Promise<ProjectFolder> {
    const folder = new ProjectFolder(dir, options)
    await mkdir(dir, { recursive: true })
    await folder.readIndex()
    await folder.rescan()
    return folder
  }

  /** Follow changes other programs make to the folder. */
  watch() {
    if (this.watcher) return
    try {
      this.watcher = watch(this.dir, () => {
        if (this.rescanTimer) clearTimeout(this.rescanTimer)
        this.rescanTimer = setTimeout(() => void this.rescan().catch(() => {}), 150)
      })
    } catch {
      // A folder that can't be watched (a network drive): changes from elsewhere show on the next rescan.
    }
  }

  close() {
    this.watcher?.close()
    this.watcher = null
    if (this.rescanTimer) clearTimeout(this.rescanTimer)
  }

  fileOf(id: string) {
    return path.join(this.dir, `${id}${EXT}`)
  }

  async list(): Promise<StoredProjectSummary[]> {
    return [...this.entries.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ id, name, description, componentCount, createdAt, updatedAt }) => ({ id, name, description, componentCount, createdAt, updatedAt, role: "owner" }))
  }

  async load(id: string): Promise<StoredProject | null> {
    const entry = this.entries.get(id)
    if (!entry) return null
    let content: string
    try {
      content = await readFile(this.fileOf(id), "utf8")
    } catch {
      return null
    }
    let version = 0
    try {
      version = fileVersion(JSON.parse(content))
    } catch {
      // The editor says the file can't be read.
    }
    return { id, content, revision: entry.revision, formatVersion: version, role: "owner", createdAt: entry.createdAt, updatedAt: entry.updatedAt }
  }

  create(record: ProjectRecord, dates?: { createdAt?: number; updatedAt?: number }): Promise<{ id: string; revision: number }> {
    return this.serial(async () => {
      const id = uid("p")
      const now = Date.now()
      const seen = await this.write(id, record.content)
      this.entries.set(id, {
        id,
        name: record.name,
        description: record.description ?? "",
        componentCount: record.componentCount,
        createdAt: dates?.createdAt ?? now,
        updatedAt: dates?.updatedAt ?? now,
        revision: 1,
        seen,
      })
      await this.saveIndex()
      this.options.listChanged?.()
      return { id, revision: 1 }
    })
  }

  push(id: string, batch: OutgoingBatch): Promise<PushOutcome> {
    return this.serial(async (): Promise<PushOutcome> => {
      const entry = this.entries.get(id)
      if (!entry) return { ok: false, reason: "not_found" }
      const landed = this.logs.get(id)?.find((b) => b.clientId === batch.clientId && b.batch === batch.batch)
      if (landed) return { ok: true, revision: landed.revision }
      let file: unknown
      try {
        file = JSON.parse(await readFile(this.fileOf(id), "utf8"))
      } catch {
        return { ok: false, reason: "invalid" }
      }
      const version = fileVersion(file)
      if (batch.formatVersion < version) return { ok: false, reason: "outdated" }
      const project = (file as { project?: unknown }).project
      if (batch.formatVersion > version || !project || typeof project !== "object") return { ok: false, reason: "conflict" }
      let next: Record<string, unknown>
      try {
        next = applyChanges(project as Record<string, unknown>, batch.changes)
      } catch {
        return { ok: false, reason: "invalid" }
      }
      const seen = await this.write(id, JSON.stringify({ ...(file as object), project: next }))
      const revision = entry.revision + 1
      Object.assign(entry, {
        name: typeof next.name === "string" ? next.name : entry.name,
        description: typeof next.description === "string" ? next.description : entry.description,
        componentCount: batch.componentCount,
        updatedAt: Date.now(),
        revision,
        seen,
      })
      this.log(id, { revision, clientId: batch.clientId, batch: batch.batch, userId: "", changes: batch.changes })
      await this.saveIndex()
      this.options.projectChanged?.(id)
      this.options.listChanged?.()
      return { ok: true, revision }
    })
  }

  replace(id: string, baseRevision: number, record: ProjectRecord): Promise<SaveOutcome> {
    return this.serial(async (): Promise<SaveOutcome> => {
      const entry = this.entries.get(id)
      if (!entry) return { ok: false, reason: "not_found" }
      if (entry.revision !== baseRevision) return { ok: false, reason: "conflict" }
      const seen = await this.write(id, record.content)
      const revision = baseRevision + 1
      Object.assign(entry, { name: record.name, description: record.description ?? "", componentCount: record.componentCount, updatedAt: Date.now(), revision, seen })
      this.log(id, { revision, clientId: "", batch: 0, userId: "", changes: null })
      await this.saveIndex()
      this.options.projectChanged?.(id)
      this.options.listChanged?.()
      return { ok: true, revision }
    })
  }

  remove(id: string): Promise<void> {
    return this.serial(async () => {
      if (!this.entries.has(id)) return
      const file = this.fileOf(id)
      try {
        await (this.options.trash ? this.options.trash(file) : rm(file, { force: true }))
      } catch {
        await rm(file, { force: true })
      }
      this.entries.delete(id)
      this.logs.delete(id)
      await this.saveIndex()
      this.options.projectChanged?.(id)
      this.options.listChanged?.()
    })
  }

  /** What an open copy at revision `after` has still to follow; null when nothing. */
  async since(id: string, after: number): Promise<ChangesEvent | null> {
    const entry = this.entries.get(id)
    if (!entry) return { type: "gone" }
    if (entry.revision === after) return null
    const batches = (this.logs.get(id) ?? []).filter((b) => b.revision > after)
    if (entry.revision < after || !batches.length || batches[0].revision !== after + 1) return { type: "reset", role: "owner" }
    return { type: "batches", role: "owner", revision: batches[batches.length - 1].revision, batches }
  }

  /**
   * Bring the index in line with the folder: a project file added by another program is listed, one
   * it changed is followed as a whole new version (open windows load it again), one it deleted goes.
   */
  rescan(): Promise<void> {
    return this.serial(async () => {
      let names: string[]
      try {
        names = (await readdir(this.dir)).filter(isProjectFile)
      } catch {
        return
      }
      const found = new Set<string>()
      let listChanged = false
      for (const name of names) {
        const id = idOf(name)
        let info
        try {
          info = await stat(path.join(this.dir, name))
        } catch {
          continue
        }
        if (!info.isFile()) continue
        found.add(id)
        const entry = this.entries.get(id)
        const seen = { size: info.size, mtimeMs: info.mtimeMs }
        if (entry && entry.seen.size === seen.size && entry.seen.mtimeMs === seen.mtimeMs) continue
        let content: string
        try {
          content = await readFile(path.join(this.dir, name), "utf8")
        } catch {
          continue
        }
        const summary = summaryOf(content, id)
        // Not a project file (another program's JSON): left alone, and not listed.
        if (!summary) {
          found.delete(id)
          continue
        }
        if (!entry) {
          this.entries.set(id, { id, ...summary, createdAt: info.birthtimeMs || info.mtimeMs, updatedAt: info.mtimeMs, revision: 1, seen })
        } else {
          const revision = entry.revision + 1
          Object.assign(entry, { ...summary, updatedAt: info.mtimeMs, revision, seen })
          this.log(id, { revision, clientId: "", batch: 0, userId: "", changes: null })
          this.options.projectChanged?.(id)
        }
        listChanged = true
      }
      for (const id of [...this.entries.keys()]) {
        if (found.has(id)) continue
        this.entries.delete(id)
        this.logs.delete(id)
        this.options.projectChanged?.(id)
        listChanged = true
      }
      if (listChanged) {
        await this.saveIndex()
        this.options.listChanged?.()
      }
    })
  }

  /** One change to the folder at a time, in the order asked. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => {})
    return run
  }

  private log(id: string, batch: RemoteBatch) {
    const log = (this.logs.get(id) ?? []).filter((b) => b.revision < batch.revision)
    this.logs.set(id, [...log, batch].slice(-LOG_LENGTH))
  }

  /** Write a project's file whole, through a temporary file, so a crash never leaves half of one. */
  private async write(id: string, content: string): Promise<Entry["seen"]> {
    const file = this.fileOf(id)
    const temp = path.join(this.dir, `.${id}.${process.pid}.tmp`)
    await writeFile(temp, content, "utf8")
    await rename(temp, file)
    const info = await stat(file)
    return { size: info.size, mtimeMs: info.mtimeMs }
  }

  private async readIndex() {
    try {
      const raw = JSON.parse(await readFile(this.options.indexFile, "utf8")) as { dir?: unknown; projects?: unknown }
      // An index of another folder (the folder was moved in Settings) says nothing of this one.
      if (raw.dir !== this.dir || !Array.isArray(raw.projects)) return
      for (const e of raw.projects as Entry[]) {
        if (e && typeof e.id === "string" && typeof e.revision === "number" && e.seen) this.entries.set(e.id, e)
      }
    } catch {
      // No index yet, or one that can't be read: the folder's files are listed afresh.
    }
  }

  private async saveIndex() {
    const body = JSON.stringify({ dir: this.dir, projects: [...this.entries.values()] })
    await mkdir(path.dirname(this.options.indexFile), { recursive: true })
    const temp = `${this.options.indexFile}.${process.pid}.tmp`
    await writeFile(temp, body, "utf8")
    await rename(temp, this.options.indexFile)
  }
}
