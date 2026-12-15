import { describe, expect, it } from "vitest"
import type { RouteReply } from "../src/editor/pcb/routeWork"
import { EXAMPLES } from "../src/model/examples"
import { parseProjectFile, serializeProject } from "../src/model/projectFile"

// The route worker (`route.worker.ts`) as the page talks to it: a project file in, the summary and the routed file out (none when
// nothing was added), or what went wrong.

const scope = globalThis as unknown as { onmessage: ((e: { data: unknown }) => void) | null; postMessage: (r: RouteReply) => void }

const loaded: RouteReply[] = []

async function worker() {
  const replies: RouteReply[] = []
  scope.postMessage = (r) => replies.push(r)
  await import("../src/editor/pcb/route.worker")
  if (replies.length) loaded.push(...replies.splice(0))
  const ask = (data: unknown) => {
    scope.onmessage!({ data })
    return replies.pop()!
  }
  /** Everything the worker sends for one request: each better routing on the way, then the answer. */
  const all = (data: unknown) => {
    scope.onmessage!({ data })
    return replies.splice(0)
  }
  return Object.assign(ask, { all })
}

describe("the route worker", () => {
  it("says it is ready as it loads, routes the board it is sent and sends it back", async () => {
    const ask = await worker()
    // The page hears this before anything else: a worker that throws as it loads says nothing, and the page routes itself.
    expect(loaded).toEqual([{ ready: true }])
    const blinker = EXAMPLES.find((e) => e.id === "blinker")!.project
    const reply = ask({ file: serializeProject({ ...blinker, traces: [] }), timeLimitMs: 10_000 })
    if ("error" in reply) throw new Error(reply.error)
    if ("ready" in reply) throw new Error("only the first message says ready")
    expect(reply.routed).toBeGreaterThan(0)
    expect(reply.addedTraces).toBeGreaterThan(0)
    const routed = parseProjectFile(reply.file!, { id: "x", createdAt: 0, updatedAt: 0 })
    expect(routed.traces.length).toBe(reply.addedTraces)
    expect(routed.components.length).toBe(blinker.components.length)
  })

  it("sends each better routing on the way, as a board Stop can keep, before its answer", async () => {
    const ask = await worker()
    const blinker = EXAMPLES.find((e) => e.id === "blinker")!.project
    const sent = ask.all({ file: serializeProject({ ...blinker, traces: [] }), timeLimitMs: 10_000 })
    const last = sent.at(-1)!
    const on = sent.slice(0, -1)
    expect(on.length).toBeGreaterThan(0)
    for (const r of on) {
      expect(r).toHaveProperty("progress", true)
      if (!("progress" in r)) continue
      expect(parseProjectFile(r.file, { id: "x", createdAt: 0, updatedAt: 0 }).traces.length).toBe(r.addedTraces)
    }
    // Each fewer open than the one before, the last as good as the answer.
    const open = on.map((r) => ("progress" in r ? r.remaining : -1))
    expect(open).toEqual([...open].sort((a, b) => b - a))
    expect(last).not.toHaveProperty("progress")
    expect(open.at(-1)).toBe("remaining" in last ? last.remaining : -1)
  })

  it("sends no file when there was nothing to route, and the error when the file can't be read", async () => {
    const ask = await worker()
    const blinker = EXAMPLES.find((e) => e.id === "blinker")!.project
    const reply = ask({ file: serializeProject(blinker), timeLimitMs: 10_000 })
    expect(reply).toMatchObject({ file: null, addedTraces: 0, addedVias: 0, remaining: 0 })
    expect(ask({ file: "not a project", timeLimitMs: 10_000 })).toHaveProperty("error")
  })
})
