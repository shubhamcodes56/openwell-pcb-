import { routeFile, type RouteReply, type RouteRequest } from "./routeWork"

// The toolbar's Autoroute off the page's thread: the project comes as a project file, which reading registers its own parts and
// land patterns here as it does on the page, and the routed one goes back the same way, only when the router added copper. It says
// it is ready as it loads, so the page knows a worker that failed to load (and routes on the page instead). Each better routing on the
// way goes back too, for the toolbar's count and for its Stop to keep.

const scope = globalThis as unknown as { onmessage: ((e: MessageEvent<RouteRequest>) => void) | null; postMessage: (reply: RouteReply) => void }

scope.onmessage = (e) => scope.postMessage(routeFile(e.data, (p) => scope.postMessage(p)))
scope.postMessage({ ready: true })
