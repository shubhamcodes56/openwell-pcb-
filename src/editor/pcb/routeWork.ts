import { autoroute, type AutorouteResult } from "../../model/autoroute"
import { parseProjectFile, serializeProject } from "../../model/projectFile"
import { routeAroundStitching } from "../../model/stitch"

// What the toolbar's Autoroute runs in its worker (`route.worker.ts`), and what the page and the worker say to each other. Model code
// only: a worker that imports the page's stores fails as it loads (they read `window`), and says nothing.

/** What a routing did, for the toolbar's line: connections routed and still open, the copper added, the nets left open. */
export interface RouteSummary {
  routed: number
  remaining: number
  addedTraces: number
  addedVias: number
  openNets: string[]
}

export const routeSummary = (r: AutorouteResult): RouteSummary => ({
  routed: r.routed,
  remaining: r.remaining,
  addedTraces: r.addedTraces,
  addedVias: r.addedVias,
  openNets: [...new Set(r.open.map((o) => o.net))],
})

/** What the page sends the route worker. */
export interface RouteRequest {
  file: string
  timeLimitMs: number
}

/** A better routing on the way, as the router finds it: its summary and the board as a file, what the toolbar's Stop keeps. */
export type RouteProgress = RouteSummary & { progress: true; file: string }

/**
 * What the route worker sends: that it has loaded (once, first), then for each request each better routing on the way, and last the
 * summary, with the routed project as a file when copper was added, or what went wrong.
 */
export type RouteReply = { ready: true } | RouteProgress | (RouteSummary & { file: string | null }) | { error: string }

/**
 * Route a project file for up to `timeLimitMs`, as the worker does with each request. `onProgress` hears each routing on the way that
 * leaves fewer connections open.
 */
export function routeFile({ file, timeLimitMs }: RouteRequest, onProgress?: (p: RouteProgress) => void): RouteReply {
  try {
    const project = parseProjectFile(file, { id: "route", createdAt: 0, updatedAt: 0 })
    const heard = onProgress && ((r: AutorouteResult) => r.addedTraces + r.addedVias > 0 && onProgress({ progress: true, ...routeSummary(r), file: serializeProject(r.project) }))
    const res = routeAroundStitching(project, (p, progress) => autoroute(p, { timeLimitMs, onProgress: progress }), heard || undefined)
    return { ...routeSummary(res), file: res.addedTraces || res.addedVias ? serializeProject(res.project) : null }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}
