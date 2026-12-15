import { describe, expect, it, vi } from "vitest"
import { createProject } from "../src/model/ops"
import { serializeProject } from "../src/model/projectFile"
import { copyProjectFile } from "../src/store/projectActions"
import type { ProjectStorage } from "../src/store/storage"

/** Storage that keeps what it is asked to create. */
function fakeStorage() {
  const create = vi.fn(async (_record: { name: string; description: string; content: string }) => ({ id: "copied" }))
  return { storage: { create } as unknown as ProjectStorage, create }
}

describe("copyProjectFile", () => {
  it("stores a board's project file as a new project under the name and credit given", async () => {
    const board = { ...createProject(), name: "main_board", description: "" }
    const { storage, create } = fakeStorage()
    const credit = "A copy of Mi logo by someone (https://github.com/someone/mi-logo). Its licence: MIT."
    // As text, and as the JSON the website's route hands over already parsed.
    for (const file of [serializeProject(board), JSON.parse(serializeProject(board))]) {
      expect(await copyProjectFile(storage, file, { name: "Mi logo", description: credit })).toBe("copied")
    }
    expect(create).toHaveBeenCalledTimes(2)
    const record = create.mock.calls[0]![0]
    expect(record).toMatchObject({ name: "Mi logo", description: credit })
    expect(JSON.parse(record.content).project).toMatchObject({ name: "Mi logo", description: credit })
  })

  it("says which board when the file isn't a project, and stores nothing", async () => {
    const { storage, create } = fakeStorage()
    await expect(copyProjectFile(storage, { hello: "world" }, { name: "Mi logo", description: "" })).rejects.toThrow(
      "Couldn't open a copy of Mi logo: its file isn't a Cherry Blossom project.",
    )
    expect(create).not.toHaveBeenCalled()
  })
})
