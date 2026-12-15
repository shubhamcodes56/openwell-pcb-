import type { ForeignInput } from "../model/foreign/types"
import { isEagleXml, isOldEagle, type DesignFormat } from "./formats"
import { baseName, dirName, junkReason, kindOf, MAX_FILE_BYTES, type BoardChoice, type IgnoredFile, type InputFile } from "./pick"

// Which tool made the files a user gave, and, for Altium and EAGLE, which of them are the design: the board, its schematic and (Altium's) project
// file. KiCad's files go on to `pick.ts`, which knows KiCad's folders. Pure apart from reading the files, like `pick.ts`, so it runs in the
// import's worker and in the tests.

/** A file read at most once: telling EAGLE's `.brd` from KiCad's old one reads it, and the import reads it again. */
export function readOnce(f: InputFile): InputFile {
  let bytes: Promise<Uint8Array> | null = null
  return { ...f, read: () => (bytes ??= f.read()) }
}

export interface Detected {
  format: DesignFormat
  /** EAGLE's XML boards and schematics among the files. */
  eagle: InputFile[]
  /** EAGLE 5's binary files among them, which are not read. */
  oldEagle: InputFile[]
}

/** KiCad's own design files, by kind; `.brd` and `.sch` are counted only once they are known not to be EAGLE's. */
const KICAD_KINDS = new Set(["board", "schematic", "project"])
const SHARED_KINDS = new Set(["legacy-board", "legacy-schematic"])

/**
 * The tool the files are from. The menu's choice (`hint`) wins when the files have that tool's design in them; otherwise KiCad's files win over
 * Altium's, and Altium's over EAGLE's, since a repository that keeps one design in two tools most often keeps the old tool's files beside the
 * new. Files of none of them are KiCad's to refuse, with its words.
 */
export async function detectFormat(files: InputFile[], hint?: DesignFormat): Promise<Detected> {
  const usable = files.filter((f) => !junkReason(f.path))
  const eagle: InputFile[] = []
  const oldEagle: InputFile[] = []
  for (const f of usable) {
    if (!SHARED_KINDS.has(kindOf(f.path)) || (f.size !== null && f.size > MAX_FILE_BYTES)) continue
    let head: Uint8Array
    try {
      head = await f.read()
    } catch {
      continue
    }
    if (isEagleXml(head)) eagle.push(f)
    else if (isOldEagle(head)) oldEagle.push(f)
  }
  const has: Record<DesignFormat, boolean> = {
    kicad: usable.some((f) => KICAD_KINDS.has(kindOf(f.path))),
    altium: usable.some((f) => kindOf(f.path).startsWith("altium-")),
    eagle: eagle.length > 0 || oldEagle.length > 0,
  }
  const order: DesignFormat[] = ["kicad", "altium", "eagle"]
  const format = hint && has[hint] ? hint : (order.find((f) => has[f]) ?? "kicad")
  return { format, eagle, oldEagle }
}

export type ForeignPick =
  | { kind: "ready"; files: { board: InputFile | null; schematics: InputFile[]; project: InputFile | null }; name: string; ignored: IgnoredFile[] }
  | { kind: "choose"; boards: BoardChoice[]; ignored: IgnoredFile[] }
  | { kind: "none"; why: string; ignored: IgnoredFile[] }

const stemOf = (path: string) => baseName(path).replace(/\.[^.]+$/, "")
const sameStem = (a: string, b: string) => stemOf(a).toLowerCase() === stemOf(b).toLowerCase()
const within = (dir: string, path: string) => dir === "" || path.startsWith(`${dir}/`)
const byPath = (a: InputFile, b: InputFile) => a.path.localeCompare(b.path)
const choiceOf = (f: InputFile, schematic = false): BoardChoice => ({ id: f.path, path: f.path, size: f.size, legacy: false, ...(schematic ? { schematic: true as const } : {}) })

/** A path with its `.` and `..` worked out. */
function resolvePath(path: string): string {
  const out: string[] = []
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue
    if (part === ".." && out.length && out[out.length - 1] !== "..") out.pop()
    else out.push(part)
  }
  return out.join("/")
}

/** The files given that were not taken, each with the reason. */
function setAside(usable: InputFile[], taken: Set<InputFile>, ignored: IgnoredFile[], why: (f: InputFile) => string): IgnoredFile[] {
  return [...ignored, ...usable.filter((f) => !taken.has(f)).map((f) => ({ path: f.path, why: why(f) }))]
}

/** Among several, the one the user chose; null to ask. */
const chosen = (list: InputFile[], choice?: string) => (list.length === 1 ? list[0] : (list.find((f) => f.path === choice) ?? null))

/** The folders that hold a design of their own: a folder below another that has one holds that design's sheets. */
function topFolders(files: InputFile[]): string[] {
  const dirs = [...new Set(files.map((f) => dirName(f.path)))].sort()
  return dirs.filter((d) => !dirs.some((o) => o !== d && (o === "" || d.startsWith(`${o}/`))))
}

/** The ignored files, with junk said as junk: what `expand` set aside and the files no tool wants. */
function startIgnored(files: InputFile[], ignored: IgnoredFile[]) {
  const out = [...ignored]
  const usable: InputFile[] = []
  for (const f of files) {
    const junk = junkReason(f.path)
    if (junk) out.push({ path: f.path, why: junk })
    else usable.push(f)
  }
  return { usable, ignored: out }
}

/**
 * The documents an Altium project file lists (`DocumentPath=` under each `[DocumentN]`), among the files given: by their path from the project's
 * folder (Windows separators, `..` allowed), else by name in or below that folder, which finds a document whose project names it by a path on
 * the author's own drive.
 */
export function listedDocuments(text: string, projectPath: string, files: InputFile[]): InputFile[] {
  const dir = dirName(projectPath)
  const out: InputFile[] = []
  for (const m of text.matchAll(/^\s*DocumentPath\s*=\s*(.+?)\s*$/gim)) {
    const raw = m[1].replace(/\\/g, "/")
    const absolute = /^[a-z]:\//i.test(raw) || raw.startsWith("/")
    const want = absolute ? null : resolvePath(dir ? `${dir}/${raw}` : raw).toLowerCase()
    const name = baseName(raw).toLowerCase()
    const found = (want !== null ? files.find((f) => f.path.toLowerCase() === want) : undefined) ?? files.find((f) => within(dir, f.path) && baseName(f.path).toLowerCase() === name)
    if (found && !out.includes(found)) out.push(found)
  }
  return out
}

const decode = (bytes: Uint8Array) => new TextDecoder("utf-8").decode(bytes)

/** Altium: a board (`.PcbDoc`) with the project file beside it and the schematics it lists, or a project's schematics when there is no board. */
export async function pickAltium(files: InputFile[], expandIgnored: IgnoredFile[], choice?: string): Promise<ForeignPick> {
  const { usable, ignored } = startIgnored(files, expandIgnored)
  const of = (kind: string) => usable.filter((f) => kindOf(f.path) === kind).sort(byPath)
  const boards = of("altium-board")
  const projects = of("altium-project")
  const sheets = of("altium-schematic")
  const listed = new Map<InputFile, InputFile[]>()
  for (const p of projects) listed.set(p, listedDocuments(decode(await p.read()), p.path, usable))

  let board: InputFile | null = null
  let project: InputFile | null = null
  if (boards.length) {
    // One project file that lists one of the boards (the others are copies or panels) settles it.
    const only = projects.length === 1 ? listed.get(projects[0])!.filter((f) => boards.includes(f)) : []
    board = only.length === 1 && boards.length > 1 ? only[0] : chosen(boards, choice)
    if (!board) return { kind: "choose", boards: boards.map((b) => choiceOf(b)), ignored }
    const b = board
    const here = projects.filter((p) => dirName(p.path) === dirName(b.path))
    project = projects.find((p) => listed.get(p)!.includes(b)) ?? here.find((p) => sameStem(p.path, b.path)) ?? (here.length === 1 ? here[0] : null)
  } else if (projects.length) {
    project = chosen(projects, choice)
    if (!project) return { kind: "choose", boards: projects.map((p) => choiceOf(p, true)), ignored }
  } else if (sheets.length) {
    const tops = topFolders(sheets)
    const firsts = tops.map((d) => sheets.find((s) => dirName(s.path) === d)!)
    const first = chosen(firsts, choice)
    if (!first) return { kind: "choose", boards: firsts.map((f) => choiceOf(f, true)), ignored }
    const top = dirName(first.path)
    const schematics = sheets.filter((s) => within(top, s.path))
    const taken = new Set(schematics)
    return { kind: "ready", files: { board: null, schematics, project: null }, name: stemOf(first.path), ignored: setAside(usable, taken, ignored, (f) => (within(top, f.path) ? "not an Altium design file" : "outside the chosen schematic's folder")) }
  } else {
    return { kind: "none", why: "There is no Altium board or schematic in these files. Pick the project's .PrjPcb with its .PcbDoc and .SchDoc files, or a zip of the project folder.", ignored: setAside(usable, new Set(), ignored, () => "not an Altium design file") }
  }

  const root = dirName((board ?? project)!.path)
  const fromProject = project ? listed.get(project)!.filter((f) => kindOf(f.path) === "altium-schematic") : []
  const schematics = fromProject.length ? fromProject : sheets.filter((s) => within(root, s.path))
  const taken = new Set<InputFile>([...(board ? [board] : []), ...(project ? [project] : []), ...schematics])
  const why = (f: InputFile) => {
    const kind = kindOf(f.path)
    if (kind === "altium-board") return "another board, not the one chosen"
    if (kind === "altium-project") return "another Altium project"
    if (kind === "altium-schematic") return project && fromProject.length ? "a schematic the project file does not list" : "outside the chosen board's folder"
    return "not an Altium design file"
  }
  return { kind: "ready", files: { board, schematics, project }, name: stemOf((project ?? board)!.path), ignored: setAside(usable, taken, ignored, why) }
}

/** EAGLE: a board (`.brd`) and the schematic of its name beside it, or a schematic alone. EAGLE keeps the two in step by their names. */
export function pickEagle(files: InputFile[], detected: Detected, expandIgnored: IgnoredFile[], choice?: string): ForeignPick {
  const { usable, ignored } = startIgnored(files, expandIgnored)
  const boards = detected.eagle.filter((f) => kindOf(f.path) === "legacy-board").sort(byPath)
  const sheets = detected.eagle.filter((f) => kindOf(f.path) === "legacy-schematic").sort(byPath)
  if (!boards.length && !sheets.length) {
    const old = detected.oldEagle[0]
    const why = old
      ? `${baseName(old.path)} is an EAGLE 5 file, which is not read. Open it in EAGLE 6 or later (or Fusion Electronics) and save it, which writes the XML files Cherry Blossom reads.`
      : "There is no EAGLE board or schematic in these files. Pick a .brd file with its .sch, or a zip of the folder."
    return { kind: "none", why, ignored: setAside(usable, new Set(), ignored, (f) => (detected.oldEagle.includes(f) ? "an EAGLE 5 file, which is not read" : "not an EAGLE design file")) }
  }
  let board: InputFile | null = null
  let schematic: InputFile | null = null
  if (boards.length) {
    board = chosen(boards, choice)
    if (!board) return { kind: "choose", boards: boards.map((b) => choiceOf(b)), ignored }
    const b = board
    const here = sheets.filter((s) => dirName(s.path) === dirName(b.path))
    schematic = here.find((s) => sameStem(s.path, b.path)) ?? (here.length === 1 ? here[0] : null)
  } else {
    schematic = chosen(sheets, choice)
    if (!schematic) return { kind: "choose", boards: sheets.map((s) => choiceOf(s, true)), ignored }
  }
  const taken = new Set<InputFile>([...(board ? [board] : []), ...(schematic ? [schematic] : [])])
  const why = (f: InputFile) => {
    if (boards.includes(f)) return "another board, not the one chosen"
    if (sheets.includes(f)) return board ? "a schematic of another name than the board's" : "another schematic, not the one chosen"
    if (detected.oldEagle.includes(f)) return "an EAGLE 5 file, which is not read"
    return "not an EAGLE design file"
  }
  return { kind: "ready", files: { board, schematics: schematic ? [schematic] : [], project: null }, name: stemOf((board ?? schematic)!.path), ignored: setAside(usable, taken, ignored, why) }
}

/** The picked files, read, as the converters take them. */
export async function readInput(files: { board: InputFile | null; schematics: InputFile[]; project: InputFile | null }): Promise<ForeignInput> {
  const read = async (f: InputFile) => ({ path: f.path, bytes: await f.read() })
  return {
    board: files.board ? await read(files.board) : null,
    schematics: await Promise.all(files.schematics.map(read)),
    project: files.project ? await read(files.project) : null,
  }
}
