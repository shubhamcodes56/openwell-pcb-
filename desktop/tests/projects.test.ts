import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { createProject } from "../../src/model/ops"
import { projectChanges } from "../../src/store/changes"
import { projectRecord } from "../../src/store/storage"
import { PROJECT_FILE_VERSION } from "../../src/model/projectFile"
import { ProjectFolder } from "../main/projects"

let root: string
let dir: string
let folder: ProjectFolder
const events: string[] = []

const open = () =>
  ProjectFolder.open(dir, {
    indexFile: path.join(root, "user", "index.json"),
    listChanged: () => events.push("list"),
    projectChanged: (id) => events.push(`changed:${id}`),
  })

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "cb-projects-"))
  dir = path.join(root, "Projects")
  events.length = 0
  folder = await open()
})

afterEach(async () => {
  folder.close()
  await rm(root, { recursive: true, force: true })
})

describe("the projects folder", () => {
  test("keeps each project as the editor's own project file", async () => {
    const { id, revision } = await folder.create(projectRecord(createProject("Blinky", "An LED")))
    expect(revision).toBe(1)
    const file = JSON.parse(await readFile(path.join(dir, `${id}.json`), "utf8"))
    expect(file.version).toBe(PROJECT_FILE_VERSION)
    expect(file.project.name).toBe("Blinky")
    expect(await folder.list()).toMatchObject([{ id, name: "Blinky", description: "An LED", componentCount: 0, role: "owner" }])
    expect(await folder.load(id)).toMatchObject({ id, revision: 1, formatVersion: PROJECT_FILE_VERSION, role: "owner" })
  })

  test("applies a batch, numbers it, and tells open copies", async () => {
    const before = createProject("Blinky")
    const { id } = await folder.create(projectRecord(before))
    const changes = projectChanges(before, { ...before, name: "Blinky 2" })
    const batch = { clientId: "a", batch: 1, changes, formatVersion: PROJECT_FILE_VERSION, componentCount: 0 }
    expect(await folder.push(id, batch)).toEqual({ ok: true, revision: 2 })
    // The same batch sent again (its answer was lost) lands once.
    expect(await folder.push(id, batch)).toEqual({ ok: true, revision: 2 })
    expect(events).toContain(`changed:${id}`)
    expect((await folder.list())[0].name).toBe("Blinky 2")
    expect(JSON.parse((await folder.load(id))!.content).project.name).toBe("Blinky 2")
    expect(await folder.since(id, 2)).toBeNull()
    expect(await folder.since(id, 1)).toMatchObject({ type: "batches", revision: 2, batches: [{ revision: 2, clientId: "a", batch: 1, changes }] })
  })

  test("refuses batches for another format, and whole writes over an edit they didn't see", async () => {
    const before = createProject("Blinky")
    const { id } = await folder.create(projectRecord(before))
    const changes = projectChanges(before, { ...before, name: "X" })
    expect(await folder.push(id, { clientId: "a", batch: 1, changes, formatVersion: PROJECT_FILE_VERSION - 1, componentCount: 0 })).toEqual({ ok: false, reason: "outdated" })
    expect(await folder.push(id, { clientId: "a", batch: 2, changes, formatVersion: PROJECT_FILE_VERSION + 1, componentCount: 0 })).toEqual({ ok: false, reason: "conflict" })
    expect(await folder.push("nope", { clientId: "a", batch: 3, changes, formatVersion: PROJECT_FILE_VERSION, componentCount: 0 })).toEqual({ ok: false, reason: "not_found" })
    expect(await folder.replace(id, 0, projectRecord(before))).toEqual({ ok: false, reason: "conflict" })
    expect(await folder.replace(id, 1, projectRecord({ ...before, name: "Whole" }))).toEqual({ ok: true, revision: 2 })
    expect(await folder.since(id, 1)).toMatchObject({ type: "batches", batches: [{ revision: 2, changes: null }] })
    // A copy further behind than the log reaches loads the project again.
    expect(await folder.since(id, -5)).toEqual({ type: "reset", role: "owner" })
  })

  test("follows files another program adds, changes and deletes", async () => {
    const { id } = await folder.create(projectRecord(createProject("Mine")))
    events.length = 0
    // Added: a project file copied in from elsewhere.
    await writeFile(path.join(dir, "copied.json"), JSON.stringify({ version: PROJECT_FILE_VERSION, project: { ...JSON.parse(projectRecord(createProject("Copied")).content).project } }))
    // Not a project: left alone.
    await writeFile(path.join(dir, "notes.json"), JSON.stringify({ hello: "world" }))
    await folder.rescan()
    expect((await folder.list()).map((p) => p.name).sort()).toEqual(["Copied", "Mine"])
    // Changed: a sync client brought another version.
    const file = path.join(dir, `${id}.json`)
    const stored = JSON.parse(await readFile(file, "utf8"))
    await writeFile(file, JSON.stringify({ ...stored, project: { ...stored.project, name: "Synced" } }))
    await utimes(file, new Date(), new Date(Date.now() + 5000))
    await folder.rescan()
    expect(events).toContain(`changed:${id}`)
    expect((await folder.since(id, 1))).toMatchObject({ type: "batches", revision: 2, batches: [{ changes: null }] })
    expect((await folder.list()).find((p) => p.id === id)?.name).toBe("Synced")
    // Deleted.
    await rm(file)
    await folder.rescan()
    expect(await folder.since(id, 2)).toEqual({ type: "gone" })
    expect((await folder.list()).map((p) => p.name)).toEqual(["Copied"])
  })

  test("keeps revisions across restarts", async () => {
    const before = createProject("Blinky")
    const { id } = await folder.create(projectRecord(before))
    await folder.push(id, { clientId: "a", batch: 1, changes: projectChanges(before, { ...before, name: "B" }), formatVersion: PROJECT_FILE_VERSION, componentCount: 0 })
    folder.close()
    folder = await open()
    expect(await folder.load(id)).toMatchObject({ revision: 2 })
    // The batches themselves aren't kept: a copy open before the restart loads the project again.
    expect(await folder.since(id, 1)).toEqual({ type: "reset", role: "owner" })
  })

  test("deletes a project", async () => {
    const { id } = await folder.create(projectRecord(createProject("Gone")))
    await folder.remove(id)
    expect(await folder.list()).toEqual([])
    expect(await folder.load(id)).toBeNull()
  })
})
