import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, expect, test } from "vitest"
import { kicadModels } from "../main/kicadModels"

const ID = "10.0.7/Resistor_SMD.3dshapes/R_0603_1608Metric.step"
const STEP = "ISO-10303-21;\nHEADER;\nENDSEC;\nEND-ISO-10303-21;\n"

let root: string
let asked: string[]

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "cb-models-"))
  asked = []
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const answering = (respond: (url: string) => Response | Promise<Response>) => async (url: string) => {
  asked.push(url)
  return respond(url)
}

test("a model is fetched from KiCad's repository at its release once, then read from the copy kept", async () => {
  const get = kicadModels({ cacheDir: root, fetch: answering(() => new Response(STEP)) })
  const first = await get(ID)
  expect("bytes" in first && new TextDecoder().decode(first.bytes)).toBe(STEP)
  expect(asked).toEqual(["https://gitlab.com/kicad/libraries/kicad-packages3D/-/raw/10.0.7/Resistor_SMD.3dshapes/R_0603_1608Metric.step"])
  expect(await readFile(path.join(root, ...ID.split("/")), "utf8")).toBe(STEP)

  // Offline now: the kept copy still draws it.
  const offline = kicadModels({ cacheDir: root, fetch: answering(() => Promise.reject(new TypeError("fetch failed"))) })
  const again = await offline(ID)
  expect("bytes" in again && again.bytes.byteLength).toBe(STEP.length)
  expect(asked).toHaveLength(1)
})

test("names with commas and parentheses are sent encoded", async () => {
  const get = kicadModels({ cacheDir: root, fetch: answering(() => new Response(STEP)) })
  await get("10.0.7/TerminalBlock_Phoenix.3dshapes/TerminalBlock_Phoenix_MKDS-1,5-2-5.08_1x02_P5.08mm_Horizontal.step")
  expect(asked[0]).toMatch(/TerminalBlock_Phoenix_MKDS-1%2C5-2-5\.08_1x02_P5\.08mm_Horizontal\.step$/)
})

test("callers asking at once share one fetch", async () => {
  const get = kicadModels({ cacheDir: root, fetch: answering(() => new Response(STEP)) })
  const outcomes = await Promise.all([get(ID), get(ID), get(ID)])
  expect(outcomes.every((o) => "bytes" in o)).toBe(true)
  expect(asked).toHaveLength(1)
})

test("an id that isn't a model of the library is refused without a fetch, or a file outside the folder", async () => {
  const get = kicadModels({ cacheDir: root, fetch: answering(() => new Response(STEP)) })
  for (const id of ["../../etc/passwd", "10.0.7/../secret.step", "10.0.7/Resistor_SMD.3dshapes/x.wrl", "main/Resistor_SMD.3dshapes/R.step", "10.0.7/a/b.step"]) {
    expect(await get(id)).toEqual({ error: "That isn't a model of KiCad's 3D library." })
  }
  expect(asked).toEqual([])
})

test("what can't be drawn says why, and isn't kept", async () => {
  const cases: [Response | Error, RegExp][] = [
    [new TypeError("fetch failed"), /couldn't be reached/],
    [new Response("Not found", { status: 404 }), /has no such model/],
    [new Response("Busy", { status: 503 }), /\(503\)/],
    [new Response("<html>sign in</html>"), /isn't a STEP file/],
    [new Response(STEP, { headers: { "content-length": String(41 * 1024 * 1024) } }), /over 40 MB/],
  ]
  for (const [answer, why] of cases) {
    const get = kicadModels({ cacheDir: root, fetch: answering(() => (answer instanceof Error ? Promise.reject(answer) : answer)) })
    const outcome = await get(ID)
    expect("error" in outcome && outcome.error).toMatch(why)
  }
  await expect(readFile(path.join(root, ...ID.split("/")))).rejects.toThrow()
})
