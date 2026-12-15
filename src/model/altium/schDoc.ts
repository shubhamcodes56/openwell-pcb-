import { AltiumFormatError, Cursor, parseProps, Props } from "./records"
import { overbar } from "./text"

// A `.SchDoc` read into plain data: its `FileHeader` stream is a header record (`HEADER=Protel for Windows - Schematic Capture Binary File
// Version 5.0`) and then one property list per object, `RECORD=n` saying what it is. An object a part owns follows the part and names it by its
// index (`OWNERINDEX`, counted from the first record after the header), with the part's unit (`OWNERPARTID`) and display mode. Coordinates are in
// Altium's schematic unit, 10 mils, with a fraction (`X_FRAC`) in hundred-thousandths of it, y up from the sheet's bottom-left corner. KiCad's
// importer reads them so (`eeschema/sch_io_altium/altium_parser_sch.cpp`), and the export writes them so (`export/altium/schDoc.ts`).

export const SCH = {
  component: 1,
  pin: 2,
  ieee: 3,
  label: 4,
  bezier: 5,
  polyline: 6,
  polygon: 7,
  ellipse: 8,
  pieChart: 9,
  roundRect: 10,
  ellipticalArc: 11,
  arc: 12,
  line: 13,
  rectangle: 14,
  sheetSymbol: 15,
  sheetEntry: 16,
  powerPort: 17,
  port: 18,
  noErc: 22,
  netLabel: 25,
  bus: 26,
  wire: 27,
  textFrame: 28,
  junction: 29,
  image: 30,
  sheet: 31,
  sheetName: 32,
  fileName: 33,
  designator: 34,
  busEntry: 37,
  template: 39,
  parameter: 41,
  implementationList: 44,
  implementation: 45,
  note: 209,
  compileMask: 211,
  harnessConnector: 215,
  harnessEntry: 216,
  harnessType: 217,
  signalHarness: 218,
  blanket: 225,
  hyperlink: 226,
} as const

export interface SchRecord {
  /** Its place after the header, which `OWNERINDEX` counts. */
  index: number
  /** `RECORD`, or -1 for a binary record. */
  type: number
  props: Props
  /** The part that owns it, or -1. */
  owner: number
  ownerPart: number
  displayMode: number
}

export interface AltiumSheet {
  path: string
  /** The file's name with no folder or extension. */
  name: string
  records: SchRecord[]
  /** The sheet's own record (page size, fonts), when it has one. */
  sheet: Props | null
}

const NAMED_KEYS = new Set(["DESIGNATOR", "NAME", "TEXT"])

/** A schematic coordinate in millimetres: whole units of 10 mils and the fraction. */
export function coord(p: Props, key: string): number {
  const mils = p.int(key) * 10 + p.int(`${key}_FRAC`) / 10000
  return Math.round(mils * 0.0254 * 1e5) / 1e5
}

/** A length of a property list in schematic units (`PINLENGTH`, `RADIUS`) in millimetres. */
export const schLength = coord

/** The records of a binary schematic's streams (`readCfb`). */
export function readSchDoc(streams: Map<string, Uint8Array>, path: string): AltiumSheet {
  const data = streams.get("FileHeader")
  if (!data) throw new AltiumFormatError("it has no FileHeader stream, so it is not an Altium schematic")
  const c = new Cursor(data, "FileHeader")
  if (c.left < 4) throw new AltiumFormatError("its FileHeader is empty")
  const header = c.props()
  const lists: (Props | null)[] = []
  while (c.left >= 4) {
    const raw = c.u32()
    const bytes = c.take(raw & 0xffffff)
    // A binary record (a type in the length's top byte) takes its place in the count and holds nothing the converter reads.
    lists.push(raw >>> 24 !== 0 ? null : parseProps(bytes))
  }
  return sheetOf(header, lists, path, /Schematic Capture Binary File/i)
}

/** The records of a schematic saved as text (`Schematic Capture Ascii File`): the same property lists, one a line. */
export function readSchDocAscii(bytes: Uint8Array, path: string): AltiumSheet {
  const lines: Uint8Array[] = []
  let start = 0
  for (let i = 0; i <= bytes.length; i++) {
    if (i === bytes.length || bytes[i] === 0x0a || bytes[i] === 0x0d) {
      if (i > start) lines.push(bytes.subarray(start, i))
      start = i + 1
    }
  }
  if (!lines.length) throw new AltiumFormatError("it is empty")
  return sheetOf(parseProps(lines[0]), lines.slice(1).map((l) => parseProps(l)), path, /Schematic Capture Ascii File/i)
}

function sheetOf(header: Props, lists: (Props | null)[], path: string, expect: RegExp): AltiumSheet {
  const kind = header.str("HEADER")
  if (!expect.test(kind)) throw new AltiumFormatError(kind ? `its header says "${kind}", not a schematic` : "it has no schematic header")
  const records: SchRecord[] = []
  let sheet: Props | null = null
  lists.forEach((props, index) => {
    if (!props) {
      records.push({ index, type: -1, props: new Props(new Map()), owner: -1, ownerPart: -1, displayMode: 0 })
      return
    }
    const type = props.int("RECORD", -1)
    const p = PLAIN_TEXT.has(type) ? props : withOverbars(props)
    records.push({ index, type, props: p, owner: p.int("OWNERINDEX", -1), ownerPart: p.int("OWNERPARTID", -1), displayMode: p.int("OWNERPARTDISPLAYMODE", 0) })
    if (type === SCH.sheet) sheet = p
  })
  const name = (path.split("/").pop() ?? path).replace(/\.[^.]*$/, "")
  return { path, name, records, sheet }
}

/**
 * The records whose text is the user's own words or a file's name, where a backslash is a backslash (`Sheets\Power.SchDoc`, a datasheet's path):
 * a free text, a text frame, a note, a sheet symbol's file name and a parameter's value.
 */
const PLAIN_TEXT = new Set<number>([SCH.label, SCH.textFrame, SCH.note, SCH.fileName, SCH.parameter])

/** KiCad reads Altium's overbar in a record's designator, name and text, except in the records of `PLAIN_TEXT`. */
function withOverbars(p: Props): Props {
  let changed = false
  const map = new Map<string, string>()
  for (const k of p.keys()) {
    const v = p.str(k)
    const next = NAMED_KEYS.has(k) ? overbar(v) : v
    if (next !== v) changed = true
    map.set(k, next)
  }
  return changed ? new Props(map) : p
}
