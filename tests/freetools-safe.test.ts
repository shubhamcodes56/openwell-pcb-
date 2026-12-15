import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, relative, resolve, sep } from "node:path"
import { describe, expect, it } from "vitest"

/**
 * `@cherryblossom/editor/freetools` is the import/check/route/export engine behind the website's
 * public, no-login tool pages: a plain set of functions over a `Project`, never coupled to a live
 * editor session. It runs in a browser (a Worker, in practice), so unlike the hosted app's MCP
 * server (which runs on a server and forbids React and the DOM outright) nothing here is forbidden for
 * *functional* reasons — every browser API genuinely works. The store modules the export functions
 * reach (`store/imageFiles.ts`, `store/projectStore.ts`, `store/themeStore.ts`) are inert until
 * something calls their `create(...)`-made hooks or constructs their classes, which nothing here
 * does, and the same coupling already ships in production through the hosted app's MCP server
 * (which calls these same export functions on a server), so the shape of this file matches
 * a proven path rather than inventing a stricter rule the architecture doesn't need.
 *
 * What is still worth guarding: the AI tool graph (`ai/tools.ts`, which expects an MCP `ToolContext`
 * and a project id, not a one-shot upload) and the live editor's own application shell (`index.ts`,
 * `App.tsx`, `pages/`), since pulling either in in means this file stopped being a plain function
 * library and started being the live app, which a free tool page must never need to boot.
 */

const root = resolve(__dirname, "..")
const rel = (file: string) => relative(root, file).split(sep).join("/")
const EXTENSIONS = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]
const FORBIDDEN = /^src\/(ai\/tools\.ts|index\.ts|App\.tsx|pages\/)/

function importGraph(entry: string) {
  const files = new Set<string>()
  const forbidden: string[] = []
  const walk = (file: string) => {
    if (files.has(file)) return
    files.add(file)
    const src = readFileSync(file, "utf8")
    const specs = [
      ...[...src.matchAll(/^\s*(?:import|export)\s+(type\s+)?(?:[^"';]*?from\s+)?["']([^"']+)["']/gm)].filter((m) => !m[1]).map((m) => m[2]),
      ...[...src.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]),
    ]
    for (const spec of specs) {
      if (!spec.startsWith(".")) continue
      const base = resolve(dirname(file), spec)
      const hit = EXTENSIONS.map((e) => base + e).find((p) => existsSync(p) && statSync(p).isFile())
      if (!hit) continue
      const hitRel = rel(hit)
      if (FORBIDDEN.test(hitRel)) forbidden.push(`${rel(file)} imports ${hitRel}`)
      if (/\.tsx?$/.test(hit)) walk(hit)
    }
  }
  walk(resolve(root, entry))
  return { files: [...files].map(rel), forbidden }
}

describe("the freetools module", () => {
  it("imports nothing from the AI tool graph or the live editor's application shell", () => {
    const { forbidden } = importGraph("src/freetools.ts")
    expect(forbidden).toEqual([])
  })

  it("exports the pure functions a free tool page needs", async () => {
    const mod = await import("../src/freetools")
    expect(typeof mod.importKicadProject).toBe("function")
    expect(typeof mod.convertAltium).toBe("function")
    expect(typeof mod.convertEagle).toBe("function")
    expect(typeof mod.projectFromCircuitJson).toBe("function")
    expect(typeof mod.computeConnectivity).toBe("function")
    expect(typeof mod.analyzePcb).toBe("function")
    expect(typeof mod.runErc).toBe("function")
    expect(typeof mod.partFindings).toBe("function")
    expect(typeof mod.autoroute).toBe("function")
    expect(typeof mod.kicadFiles).toBe("function")
    expect(typeof mod.altiumFiles).toBe("function")
    expect(typeof mod.circuitJsonFile).toBe("function")
    expect(typeof mod.bomCsv).toBe("function")
    expect(typeof mod.gerberLayers).toBe("function")
    expect(typeof mod.buildFabricationFiles).toBe("function")
  })
})
