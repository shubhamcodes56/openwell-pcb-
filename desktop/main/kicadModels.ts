import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { KICAD_MODEL_ID } from "../../src/model/supplier/kicadModel"
import { MAX_MODEL_FILE_BYTES } from "../../src/store/modelFiles"

// KiCad's 3D models, which the built-in parts and imported KiCad boards are drawn with in 3D, in the
// STEP export and in `look`: STEP files of KiCad's 3D library, fetched from its repository at a
// release tag, as the hosted app's server fetches them, and kept in the app's data folder, so a
// model drawn once is drawn again offline.

const RAW = "https://gitlab.com/kicad/libraries/kicad-packages3D/-/raw"
const TIMEOUT_MS = 60_000
const STEP_MAGIC = "ISO-10303-21"
const tooLarge = `The model is over ${MAX_MODEL_FILE_BYTES / 1024 / 1024} MB.`

/** A model's bytes, or why there are none, as a sentence for the user (an Error doesn't cross IPC as it is). */
export type ModelOutcome = { bytes: Uint8Array } | { error: string }

export interface KicadModelsOptions {
  /** Where fetched files are kept: `<dir>/<release>/<Library.3dshapes>/<name>.step`. */
  cacheDir: string
  fetch?: (url: string, init: { signal: AbortSignal }) => Promise<Response>
}

/** The model with the parts index's id `<release>/<Library.3dshapes>/<name>.step`, from the copy kept here or from KiCad. */
export function kicadModels({ cacheDir, fetch: fetchImpl = fetch }: KicadModelsOptions): (id: string) => Promise<ModelOutcome> {
  // One fetch per file however many windows and parts ask for it at once.
  const pending = new Map<string, Promise<ModelOutcome>>()

  async function get(id: string): Promise<ModelOutcome> {
    // The id is checked here too: it names a file on disk and a URL, and only a page asked for it.
    if (typeof id !== "string" || !KICAD_MODEL_ID.test(id)) return { error: "That isn't a model of KiCad's 3D library." }
    const segments = id.split("/")
    const file = path.join(cacheDir, ...segments)
    try {
      return { bytes: await readFile(file) }
    } catch {
      // Not kept yet.
    }
    let response: Response
    try {
      response = await fetchImpl(`${RAW}/${segments.map(encodeURIComponent).join("/")}`, { signal: AbortSignal.timeout(TIMEOUT_MS) })
    } catch {
      return { error: "KiCad's 3D library couldn't be reached. A model is kept once it has been drawn; connect to the internet to draw this one." }
    }
    if (response.status === 404) return { error: "KiCad's 3D library has no such model." }
    if (!response.ok) return { error: `KiCad's 3D library answered with an error (${response.status}). Try again later.` }
    if (Number(response.headers.get("content-length")) > MAX_MODEL_FILE_BYTES) return { error: tooLarge }
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > MAX_MODEL_FILE_BYTES) return { error: tooLarge }
    if (new TextDecoder().decode(bytes.subarray(0, 64)).trimStart().slice(0, STEP_MAGIC.length) !== STEP_MAGIC) {
      return { error: "KiCad's 3D library sent something that isn't a STEP file." }
    }
    try {
      await mkdir(path.dirname(file), { recursive: true })
      const partial = `${file}.${process.pid}.partial`
      await writeFile(partial, bytes)
      await rename(partial, file)
    } catch {
      // Drawn this time anyway; fetched again next time.
    }
    return { bytes }
  }

  return (id) => {
    let outcome = pending.get(id)
    if (!outcome) {
      outcome = get(id).finally(() => pending.delete(id))
      pending.set(id, outcome)
    }
    return outcome
  }
}
