import { readFile, stat } from "node:fs/promises"
import path from "node:path"

// The app's pages, served from its own build under `app://cherryblossom`: a file when the path
// names one, and the editor's page for any other path without an extension (`/p/<id>`), as a web
// server serves a single-page app.

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
}

const notFound = () => new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } })

/** Where a request's path is in the build, or null when it is outside it. */
export function fileFor(root: string, pathname: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  const file = path.resolve(root, `.${path.posix.normalize(`/${decoded}`)}`)
  return file === root || file.startsWith(root + path.sep) ? file : null
}

export async function serveRenderer(request: Request, root: string): Promise<Response> {
  const url = new URL(request.url)
  if (url.host !== "cherryblossom") return notFound()
  let file = fileFor(root, url.pathname)
  if (!file) return notFound()
  const isFile = await stat(file).then(
    (s) => s.isFile(),
    () => false,
  )
  if (!isFile) {
    if (path.extname(url.pathname)) return notFound()
    file = path.join(root, "index.html")
  }
  const body = await readFile(file)
  return new Response(body, {
    headers: {
      "content-type": TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
      // The build's assets are named by their content; a page is read again on each start.
      "cache-control": url.pathname.startsWith("/assets/") ? "max-age=31536000, immutable" : "no-cache",
    },
  })
}
