import { autoroute } from "../../model/autoroute"
import { parseProjectFile, serializeProject } from "../../model/projectFile"
import { routeAroundStitching } from "../../model/stitch"
import type { Project } from "../../model/types"
import { projectApi } from "../../store/projectStore"
import { routeSummary, type RouteReply, type RouteRequest, type RouteSummary } from "./routeWork"

// The toolbar's Autoroute, off the page's thread where it can be: a routing of up to 30 s would freeze the page for all of it. The board
// is sent to a worker as a project file, routed there, and its traces and vias taken back as one undo step, unless the board changed
// meanwhile. Each better routing on the way comes back too: the toolbar counts it,
// and its Stop keeps the last one. Where there are no workers (the tests), or the worker fails, it runs here, as it always did.

export type { RouteSummary } from "./routeWork"

/**
 * The toolbar's Autoroute's ceiling: a board ends sooner when every connection is routed. Longer buys nothing: on open-source boards of 2
 * to 8 layers (November 2026), 60 s routed the same share as 30 s on three and one point more on the fourth, 13 to 31 s later, as 120 and
 * 300 s did before. Stopping once a few routings in a row did no better was tried and dropped: on 14 boards it changed neither the share
 * nor the time, as the first passes take the whole limit.
 */
export const AUTOROUTE_LIMIT_MS = 30_000

/** How a routing from the toolbar ended. */
export type RouteOutcome =
  | ({ kind: "routed" } & RouteSummary)
  /** The board was edited while it was routed: nothing was changed. */
  | { kind: "stale" }
  /** Stopped from the toolbar: the best routing so far kept (`kept`, one undo step), or nothing changed when there was none yet. */
  | { kind: "stopped"; kept: RouteSummary | null }
  | { kind: "failed"; message: string }

/** Where a routing in progress stands: connections routed so far, and still open. */
export interface RouteProgressNote {
  routed: number
  remaining: number
}

/** How much longer than its own limit a routing in the worker may take before it is stopped: reading and checking a big board takes seconds. */
const ROUTE_GRACE_MS = 60_000
/**
 * How long a new worker has to say it loaded before the page routes itself. A worker whose code throws as it loads can say nothing at
 * all (a page module in its imports, which read `window`, did: the routing waited out its whole limit). The development server builds
 * the worker the first time it is asked for, which takes seconds; a built site's loads at once.
 */
export const WORKER_READY_MS = 30_000

let worker: Worker | null = null
/** Whether the worker said it loaded. */
let ready = false
let pending: {
  resolve: (o: RouteOutcome) => void
  timers: ReturnType<typeof setTimeout>[]
  timeLimitMs: number
  before: Project
  /** The best routing the worker has sent so far, as a file: what Stop keeps. */
  best: { file: string; summary: RouteSummary } | null
} | null = null
/** A worker that failed (it could not load, or died): from then on the page routes here, as it did before workers. */
let workerFailed = false

function routeWorker(): Worker | null {
  if (worker || workerFailed || typeof Worker !== "function") return worker
  try {
    worker = new Worker(new URL("./route.worker.ts", import.meta.url), { type: "module" })
    ready = false
  } catch {
    worker = null
  }
  return worker
}

function dropWorker() {
  if (worker) {
    // A reply already on its way from the worker stopped is never heard.
    worker.onmessage = null
    worker.onerror = null
    worker.terminate()
  }
  worker = null
  ready = false
}

/** End the routing in progress with `outcome`: its timers cleared, its promise answered. */
function settle(outcome: RouteOutcome | Promise<RouteOutcome>) {
  if (!pending) return
  for (const t of pending.timers) clearTimeout(t)
  const { resolve } = pending
  pending = null
  void Promise.resolve(outcome).then(resolve)
}

/** The worker can't be used (it failed to load, or died): this routing, and the next ones, run here instead. */
function workerGaveUp() {
  dropWorker()
  workerFailed = true
  if (pending) settle(routeHere(pending.timeLimitMs))
}

/** Route on the page's thread, after the spinner is drawn: where there are no workers, or the worker failed. */
function routeHere(timeLimitMs: number): Promise<RouteOutcome> {
  return new Promise((resolve) =>
    setTimeout(() => {
      try {
        const res = routeAroundStitching(projectApi().project!, (p) => autoroute(p, { timeLimitMs }))
        const summary = routeSummary(res)
        if (res.addedTraces || res.addedVias) projectApi().commit(() => res.project)
        resolve({ kind: "routed", ...summary })
      } catch (err) {
        resolve({ kind: "failed", message: err instanceof Error ? err.message : String(err) })
      }
    }, 30),
  )
}

/** Take a routed board's copper (a project file from the worker) into the project as one undo step, when it is still the board that was routed. */
function take(before: Project, file: string, summary: RouteSummary): RouteOutcome {
  if (projectApi().project !== before) return { kind: "stale" }
  const routed = parseProjectFile(file, { id: before.id, createdAt: before.createdAt, updatedAt: before.updatedAt })
  projectApi().commit((x) => ({ ...x, traces: routed.traces, vias: routed.vias }))
  return { kind: "routed", ...summary }
}

/** The best routing the worker sent, taken as `take` does; nothing when it sent none or it can't be read. */
function takeBest(p: NonNullable<typeof pending>): RouteOutcome | null {
  if (!p.best) return null
  try {
    return take(p.before, p.best.file, p.best.summary)
  } catch {
    return null
  }
}

/** Stop the routing in progress, as the toolbar's button does while it spins, keeping the best routing it sent so far. */
export function stopRoute(): void {
  if (!pending) return
  const kept = takeBest(pending)
  dropWorker()
  if (kept?.kind === "routed") {
    const { kind: _, ...summary } = kept
    settle({ kind: "stopped", kept: summary })
  } else settle(kept ?? { kind: "stopped", kept: null })
}

/**
 * Route the open connections of the project shown, off the page's thread where it can be, for `timeLimitMs` at most. `onProgress` hears
 * each better routing on the way. The caller holds the board lease meanwhile.
 */
export function routeBoard(
  timeLimitMs: number = AUTOROUTE_LIMIT_MS,
  { readyMs = WORKER_READY_MS, onProgress }: { readyMs?: number; onProgress?: (p: RouteProgressNote) => void } = {},
): Promise<RouteOutcome> {
  const before = projectApi().project
  if (!before) return Promise.resolve({ kind: "failed", message: "No project is open" })
  if (pending) return Promise.resolve({ kind: "failed", message: "A routing is already running" })
  const w = routeWorker()
  if (!w) return routeHere(timeLimitMs)
  return new Promise((resolve) => {
    const timers = [
      setTimeout(() => {
        const kept = pending && takeBest(pending)
        dropWorker()
        settle(kept ?? { kind: "failed", message: "Routing took too long and was stopped; nothing was changed" })
      }, timeLimitMs + readyMs + ROUTE_GRACE_MS),
    ]
    if (!ready) timers.push(setTimeout(() => !ready && workerGaveUp(), readyMs))
    const mine = { resolve, timers, timeLimitMs, before, best: null as { file: string; summary: RouteSummary } | null }
    pending = mine
    w.onmessage = (e: MessageEvent<RouteReply>) => {
      const reply = e.data
      if ("ready" in reply) {
        ready = true
        return
      }
      if ("error" in reply) {
        settle({ kind: "failed", message: `Routing couldn't finish (${reply.error}); nothing was changed` })
        return
      }
      if ("progress" in reply) {
        const { progress: _, file, ...summary } = reply
        mine.best = { file, summary }
        onProgress?.({ routed: summary.routed, remaining: summary.remaining })
        return
      }
      const { file, ...summary } = reply
      if (!file) {
        settle({ kind: "routed", ...summary })
        return
      }
      try {
        settle(take(before, file, summary))
      } catch (err) {
        settle({ kind: "failed", message: `Routing couldn't finish (${err instanceof Error ? err.message : String(err)}); nothing was changed` })
      }
    }
    w.onerror = (e) => {
      e.preventDefault?.()
      workerGaveUp()
    }
    w.postMessage({ file: serializeProject(before), timeLimitMs } satisfies RouteRequest)
  })
}
