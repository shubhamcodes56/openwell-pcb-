import JSZip from "jszip"
import { ensureTextFont } from "../model/textFont"
import type { Project } from "../model/types"
import { buildFabricationFiles, slugify } from "./bundle"

// Sending a board to OSH Park to order, the way its docs offer every design tool (docs.oshpark.com/tips+tricks/api, "Ordering via file
// upload request"): the Gerbers and drill files as a zip in the `file` field of a POST to `import.json`, which answers the upload's
// token, and the page `https://oshpark.com/uploads/<token>` is where the user checks the board, sees OSH Park's price and orders on
// their own account. Nothing about the user is sent, and the request goes from the browser straight to OSH Park (it allows any
// origin), on the user's click.
//
// The docs say `import.json` answers `{"token": …, "url": …}`; it answers the bare token instead, as plain text under a JSON content
// type (checked November 23, 2026, and the same from `import` without `.json`). Both are read, and a bare URL too.

export const OSH_PARK_IMPORT_URL = "https://oshpark.com/import.json"
const OSH_PARK_UPLOADS = "https://oshpark.com/uploads/"
const TOKEN = /^[A-Za-z0-9_-]{4,64}$/

/** The upload page in OSH Park's answer: a bare token, a URL, or the documented `{ token, url }`; null when there is none. */
export function oshParkPage(answer: string): string | null {
  let value: unknown = answer.trim()
  // JSON only when it is an object or a string: a token of digits alone would otherwise read as a number.
  if (/^[{"]/.test(value as string)) {
    try {
      value = JSON.parse(value as string)
    } catch {
      // not JSON after all
    }
  }
  if (value && typeof value === "object") {
    const { url, token } = value as { url?: unknown; token?: unknown }
    value = typeof url === "string" ? url : token
  }
  if (typeof value !== "string") return null
  const text = value.trim()
  if (TOKEN.test(text)) return OSH_PARK_UPLOADS + text
  return /^https:\/\/oshpark\.com\//.test(text) ? text : null
}

/** Only what OSH Park makes the board from: the Gerbers (with their X2 file functions, which it reads) and the drill files. */
export function oshParkFiles(project: Project): Record<string, string> {
  const files = buildFabricationFiles(project)
  return Object.fromEntries(Object.entries(files).filter(([name]) => !/\.(csv|txt)$/i.test(name)))
}

export async function oshParkZip(project: Project): Promise<Blob> {
  await ensureTextFont(project)
  const zip = new JSZip()
  for (const [name, content] of Object.entries(oshParkFiles(project))) zip.file(name, content)
  return zip.generateAsync({ type: "blob", compression: "DEFLATE" })
}

/** Upload the board's files to OSH Park; resolves to the page to open, where the user orders it. */
export async function sendToOshPark(project: Project, { fetch: doFetch = fetch, signal }: { fetch?: typeof fetch; signal?: AbortSignal } = {}): Promise<string> {
  const blob = await oshParkZip(project)
  const form = new FormData()
  form.set("file", blob, `${slugify(project.name)}-gerbers.zip`)
  let res: Response
  try {
    res = await doFetch(OSH_PARK_IMPORT_URL, { method: "POST", body: form, signal })
  } catch (e) {
    if (signal?.aborted) throw e
    throw new Error("OSH Park couldn't be reached. Check your connection and try again.")
  }
  if (!res.ok) throw new Error(`OSH Park didn't take the files (${res.status}). Try again in a moment.`)
  let answer: string
  try {
    answer = await res.text()
  } catch (e) {
    if (signal?.aborted) throw e
    throw new Error("OSH Park's answer couldn't be read.")
  }
  const url = oshParkPage(answer)
  if (!url) throw new Error("OSH Park answered without a page to open.")
  return url
}
