// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import type { RouteReply, RouteRequest } from "../src/editor/pcb/routeWork"
import type { Project } from "../src/model/types"

// The toolbar's Autoroute when its worker can't be used: it routes on the page, this time and from then on. Each test loads the modules
// afresh, since a page that gave up on its worker never asks for one again.

/** A worker that loads and answers, or crashes, or never says a word, as a test tells it to. */
class FakeWorker {
  static made = 0
  static last: FakeWorker | null = null
  static says: "nothing" | "crash" = "nothing"
  onmessage: ((e: MessageEvent<RouteReply>) => void) | null = null
  onerror: ((e: ErrorEvent) => void) | null = null
  terminated = false
  constructor() {
    FakeWorker.made++
    FakeWorker.last = this
    if (FakeWorker.says === "crash") setTimeout(() => this.onerror?.({ message: "failed to load", preventDefault: () => {} } as unknown as ErrorEvent), 0)
  }
  postMessage(_req: RouteRequest) {}
  terminate() {
    this.terminated = true
  }
}

async function fresh() {
  vi.resetModules()
  vi.stubGlobal("Worker", FakeWorker)
  FakeWorker.made = 0
  const { routeBoard } = await import("../src/editor/pcb/routeAction")
  const { projectApi, useProjectStore } = await import("../src/store/projectStore")
  const { EXAMPLES } = await import("../src/model/examples")
  const blinker = EXAMPLES.find((e) => e.id === "blinker")!.project
  const open = () => useProjectStore.getState().open({ ...blinker, traces: [] } satisfies Project)
  return { routeBoard, projectApi, open }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("a worker that can't be used", () => {
  it("routes on the page when the worker fails to load, and from then on", async () => {
    FakeWorker.says = "crash"
    const { routeBoard, projectApi, open } = await fresh()
    open()
    expect(await routeBoard(10_000)).toMatchObject({ kind: "routed" })
    expect(FakeWorker.last!.terminated).toBe(true)
    expect(projectApi().project!.traces.length).toBeGreaterThan(0)
    open()
    expect(await routeBoard(10_000)).toMatchObject({ kind: "routed" })
    expect(FakeWorker.made).toBe(1)
  })

  it("routes on the page when the worker never says it loaded (its code threw as it loaded)", async () => {
    FakeWorker.says = "nothing"
    const { routeBoard, projectApi, open } = await fresh()
    open()
    expect(await routeBoard(10_000, { readyMs: 50 })).toMatchObject({ kind: "routed" })
    expect(FakeWorker.last!.terminated).toBe(true)
    expect(projectApi().project!.traces.length).toBeGreaterThan(0)
  })
})
