// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AUTOROUTE_LIMIT_MS, routeBoard, stopRoute } from "../src/editor/pcb/routeAction"
import { routeFile, type RouteReply, type RouteRequest } from "../src/editor/pcb/routeWork"
import { EXAMPLES } from "../src/model/examples"
import type { Project } from "../src/model/types"
import { PcbToolbar } from "../src/panels/CanvasToolbar"
import { projectApi, useProjectStore } from "../src/store/projectStore"
import { DEFAULT_SETTINGS } from "../src/store/settings"
import { useUi } from "../src/store/uiStore"

// The PCB toolbar's Autoroute: one button. It runs in a worker, so the page goes on meanwhile, counts as it goes, and its button
// stops it, keeping the best routing so far.

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement

beforeEach(() => {
  host = document.createElement("div")
  document.body.appendChild(host)
  root = createRoot(host)
  useUi.setState({ settings: { ...DEFAULT_SETTINGS } })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  stopRoute()
  vi.unstubAllGlobals()
})

const example = (id: string) => EXAMPLES.find((e) => e.id === id)!.project
/** An example with its routing taken up, so there is something to route. */
const unrouted = (id: string): Project => ({ ...example(id), traces: [], vias: example(id).vias.filter((v) => v.net) })
const open = (project: Project) => {
  useProjectStore.getState().open(project)
  return project
}
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === label) as HTMLButtonElement | undefined
const click = (label: string) => act(() => button(label)!.click())

describe("Autoroute", () => {
  it("is one button, with no time to pick, and says what it routed", async () => {
    open(unrouted("blinker"))
    act(() => root.render(<PcbToolbar />))
    expect(button("Autoroute options")).toBeUndefined()
    click("Autoroute")
    // No workers here (jsdom): it routes on the page, as it always did.
    await vi.waitFor(() => expect(projectApi().project!.traces.length).toBeGreaterThan(0), { timeout: 30_000 })
    await vi.waitFor(() => expect(button("Autoroute")!.disabled).toBe(false))
    expect(host.textContent).toMatch(/Routed \d+ connections/)
  }, 60_000)
})

// ---------- The worker ----------

/** A stand-in for the route worker: it routes as the worker does, or answers what a test tells it to. */
class FakeWorker {
  static last: FakeWorker | null = null
  static reply: ((req: RouteRequest) => RouteReply) | null = null
  onmessage: ((e: MessageEvent<RouteReply>) => void) | null = null
  onerror: ((e: ErrorEvent) => void) | null = null
  sent: RouteRequest[] = []
  terminated = false
  constructor() {
    FakeWorker.last = this
    // As the worker says once it has loaded.
    setTimeout(() => this.onmessage?.({ data: { ready: true } } as MessageEvent<RouteReply>), 0)
  }
  postMessage(req: RouteRequest) {
    this.sent.push(req)
    const answer = FakeWorker.reply
    if (answer) setTimeout(() => this.onmessage?.({ data: answer(req) } as MessageEvent<RouteReply>), 0)
  }
  terminate() {
    this.terminated = true
  }
}

/** What the worker answers: the board routed as `route.worker.ts` routes it. */
const routeAsWorker = (req: RouteRequest): RouteReply => routeFile(req)

describe("routing in a worker", () => {
  beforeEach(() => {
    vi.stubGlobal("Worker", FakeWorker)
    FakeWorker.reply = null
  })

  it("takes the routed traces and vias back as one undo step", async () => {
    const project = open(unrouted("blinker"))
    FakeWorker.reply = routeAsWorker
    const out = await routeBoard(10_000)
    expect(out.kind).toBe("routed")
    expect(FakeWorker.last!.sent[0].timeLimitMs).toBe(10_000)
    const now = projectApi().project!
    expect(now.traces.length).toBeGreaterThan(0)
    // Only the copper came back: the project is still the one open, with its id and parts.
    expect(now.id).toBe(project.id)
    expect(now.components).toBe(project.components)
    act(() => projectApi().undo())
    expect(projectApi().project!.traces).toEqual([])
  })

  it("changes nothing when the board was edited while it was routed", async () => {
    open(unrouted("blinker"))
    let edit: (() => void) | null = null
    FakeWorker.reply = (req) => {
      edit?.()
      return routeAsWorker(req)
    }
    edit = () => projectApi().commit((p) => ({ ...p, name: "Edited meanwhile" }))
    const out = await routeBoard(10_000)
    expect(out).toEqual({ kind: "stale" })
    expect(projectApi().project!.traces).toEqual([])
    expect(projectApi().project!.name).toBe("Edited meanwhile")
  })

  it("stops when asked, shutting the worker down, and changes nothing", async () => {
    open(unrouted("blinker"))
    const running = routeBoard(30_000)
    const w = FakeWorker.last!
    stopRoute()
    expect(await running).toEqual({ kind: "stopped", kept: null })
    expect(w.terminated).toBe(true)
    expect(projectApi().project!.traces).toEqual([])
  })

  it("keeps the best routing sent so far when stopped, as one undo step", async () => {
    open(unrouted("blinker"))
    // The worker sends its routings on the way and has not answered yet.
    FakeWorker.reply = null
    const heard: { routed: number; remaining: number }[] = []
    const running = routeBoard(AUTOROUTE_LIMIT_MS, { onProgress: (p) => heard.push(p) })
    const w = FakeWorker.last!
    await vi.waitFor(() => expect(w.sent.length).toBe(1))
    const on: RouteReply[] = []
    routeFile(w.sent[0], (p) => on.push(p))
    act(() => w.onmessage!({ data: on.at(-1)! } as MessageEvent<RouteReply>))
    expect(heard.length).toBe(1)
    stopRoute()
    const out = await running
    expect(out.kind).toBe("stopped")
    if (out.kind !== "stopped") return
    expect(out.kept?.routed).toBe(heard[0].routed)
    expect(projectApi().project!.traces.length).toBeGreaterThan(0)
    act(() => projectApi().undo())
    expect(projectApi().project!.traces).toEqual([])
  })

  it("says what went wrong in the worker, and changes nothing", async () => {
    open(unrouted("blinker"))
    FakeWorker.reply = () => ({ error: "out of memory" })
    const out = await routeBoard(10_000)
    expect(out).toEqual({ kind: "failed", message: "Routing couldn't finish (out of memory); nothing was changed" })
    expect(projectApi().project!.traces).toEqual([])
  })

  it("turns the toolbar's button into a stop while it runs", async () => {
    open(unrouted("blinker"))
    act(() => root.render(<PcbToolbar />))
    click("Autoroute")
    await vi.waitFor(() => expect(button("Stop routing")).toBeDefined())
    // The toolbar's routing: 30 s at most, ending sooner once every connection is routed.
    expect(FakeWorker.last!.sent.at(-1)!.timeLimitMs).toBe(AUTOROUTE_LIMIT_MS)
    click("Stop routing")
    await vi.waitFor(() => expect(button("Autoroute")).toBeDefined())
    expect(host.textContent).toContain("Routing stopped; nothing was changed")
  })
})
