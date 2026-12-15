// What every part of the Altium reader shares: Altium's text (Windows-1252, with a `%UTF8%` copy of a value it could not hold), its property lists
// (`|KEY=VALUE|...`), a cursor over its little-endian binary records, and its units. The layouts are those KiCad's Altium importer reads
// (`common/io/altium/altium_binary_parser.h`) and the export writes (`export/altium/records.ts`).

/** A record could not be read: cut short, or not what its stream holds. The converter turns it into a sentence for the user. */
export class AltiumFormatError extends Error {}

// Windows-1252's characters 0x80 to 0x9f; every other byte is the Latin-1 character of its number.
const CP1252_HIGH = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ"

/** Bytes of Windows-1252 as text. */
export function cp1252Text(bytes: Uint8Array): string {
  let s = ""
  for (const b of bytes) s += b >= 0x80 && b < 0xa0 ? CP1252_HIGH[b - 0x80] : String.fromCharCode(b)
  return s
}

const utf8 = new TextDecoder("utf-8")

/** A property list: keys in upper case, values as Altium wrote them (a `%UTF8%` value in place of its Windows-1252 copy). */
export class Props {
  constructor(private readonly map: Map<string, string>) {}
  get size() {
    return this.map.size
  }
  has(key: string) {
    return this.map.has(key)
  }
  str(key: string, fallback = ""): string {
    return this.map.get(key) ?? fallback
  }
  int(key: string, fallback = 0): number {
    const v = this.map.get(key)
    if (v === undefined) return fallback
    const n = parseInt(v.trim(), 10)
    return Number.isFinite(n) ? n : fallback
  }
  num(key: string, fallback = 0): number {
    const v = this.map.get(key)
    if (v === undefined) return fallback
    const n = Number(v.trim())
    return Number.isFinite(n) ? n : fallback
  }
  bool(key: string, fallback = false): boolean {
    const v = this.map.get(key)
    if (v === undefined) return fallback
    const u = v.trim().toUpperCase()
    return u === "T" || u === "TRUE"
  }
  /** A length (`12.5mil`) in millimetres. */
  mm(key: string, fallback = 0): number {
    const v = this.map.get(key)
    if (v === undefined) return fallback
    const m = /^\s*\+?(-?[0-9.]+(?:[eE][-+]?\d+)?)\s*mil\s*$/i.exec(v)
    if (!m) return fallback
    const n = Number(m[1])
    return Number.isFinite(n) ? mils(n) : fallback
  }
  keys(): IterableIterator<string> {
    return this.map.keys()
  }
}

/**
 * One property list as bytes: `|KEY=VALUE` pairs, a leading `|` that old schematics leave out, an optional closing null. The first value of a key
 * wins, as KiCad's reader keeps it, except that a `%UTF8%KEY` stands for `KEY`.
 */
export function parseProps(bytes: Uint8Array): Props {
  let end = bytes.length
  while (end > 0 && bytes[end - 1] === 0) end--
  const map = new Map<string, string>()
  const utf: [string, string][] = []
  let i = 0
  while (i < end) {
    // A pair runs to the next `|`.
    let j = i
    while (j < end && bytes[j] !== 0x7c) j++
    const part = bytes.subarray(i, j)
    i = j + 1
    const eq = part.indexOf(0x3d)
    if (eq <= 0) continue
    const key = cp1252Text(part.subarray(0, eq)).trim().toUpperCase()
    const raw = part.subarray(eq + 1)
    if (key.startsWith("%UTF8%")) utf.push([key.slice(6), utf8.decode(raw).replace(/\s+$/, "")])
    else if (!map.has(key)) map.set(key, cp1252Text(raw).replace(/\s+$/, ""))
  }
  for (const [k, v] of utf) map.set(k, v)
  return new Props(map)
}

/** A cursor over little-endian bytes that throws `AltiumFormatError` instead of reading past the end. */
export class Cursor {
  private readonly view: DataView
  pos = 0
  constructor(
    readonly bytes: Uint8Array,
    readonly what: string,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  get left() {
    return this.bytes.length - this.pos
  }
  private need(n: number) {
    if (this.pos + n > this.bytes.length) throw new AltiumFormatError(`${this.what} is cut short`)
  }
  u8() {
    this.need(1)
    return this.bytes[this.pos++]
  }
  u16() {
    this.need(2)
    const v = this.view.getUint16(this.pos, true)
    this.pos += 2
    return v
  }
  u32() {
    this.need(4)
    const v = this.view.getUint32(this.pos, true)
    this.pos += 4
    return v
  }
  i32() {
    this.need(4)
    const v = this.view.getInt32(this.pos, true)
    this.pos += 4
    return v
  }
  f64() {
    this.need(8)
    const v = this.view.getFloat64(this.pos, true)
    this.pos += 8
    return v
  }
  skip(n: number) {
    this.need(n)
    this.pos += n
  }
  take(n: number): Uint8Array {
    this.need(n)
    const out = this.bytes.subarray(this.pos, this.pos + n)
    this.pos += n
    return out
  }
  /** A length-prefixed block (a u32, the top byte flags), as a cursor of its own. */
  block(what = this.what): Cursor {
    const len = this.u32() & 0xffffff
    return new Cursor(this.take(len), what)
  }
  /** A property record: its u32 length (a type in the top byte), the list. */
  props(): Props {
    const len = this.u32() & 0xffffff
    return parseProps(this.take(len))
  }
  /** A Pascal string: a u8 length, then Windows-1252. */
  pascal(): string {
    return cp1252Text(this.take(this.u8()))
  }
}

/** The property records of a stream, one after another until it ends. */
export function propRecords(data: Uint8Array, what: string): Props[] {
  const c = new Cursor(data, what)
  const out: Props[] = []
  while (c.left >= 4) out.push(c.props())
  return out
}

/**
 * Whether a component's kind (`COMPONENTKIND`, on its schematic part and its board component alike) keeps it out of the bill of materials:
 * graphical (2), net tie not in the BOM (4) and standard not in the BOM (5). Standard (0), mechanical (1) and a net tie in the BOM (3) are in it.
 */
export const outOfBom = (p: Props) => [2, 4, 5].includes(p.int("COMPONENTKIND", 0))

/**
 * A text Altium keeps as its characters' codes, comma-separated (a polygon's `NAME`: `71,78,68` is `GND`), as the text; anything else as it is.
 */
export function charCodeText(s: string): string {
  if (!/^\d+(,\d+)*$/.test(s)) return s
  const codes = s.split(",").map(Number)
  return codes.every((c) => c >= 32 && c <= 0x10ffff) ? String.fromCodePoint(...codes) : s
}

/** Rounding half away from zero, as KiCad's `KiROUND`. */
const kiround = (x: number) => (x < 0 ? -Math.round(-x) : Math.round(x))

/**
 * Altium's PCB unit (a ten-thousandth of a mil, 2.54 nm) in millimetres, rounded to 10 nm as KiCad's importer rounds it, which takes the
 * rounding errors out of lengths in whole hundredths of a mil and of a micron: 0.3 mm stored as 118110 units reads 0.3, not 0.2999994.
 */
export const units = (n: number) => (kiround(kiround(n * 2.54) / 10) * 10) / 1e6

/** Mils in millimetres, rounded as `units` rounds. */
export const mils = (n: number) => units(n * 10000)

/** A UTF-16 string table (`WideStrings6`): index, byte length, the text with its closing null. */
export function wideStrings(data: Uint8Array | undefined): Map<number, string> {
  const out = new Map<number, string>()
  if (!data) return out
  const c = new Cursor(data, "WideStrings6")
  const dec = new TextDecoder("utf-16le")
  while (c.left >= 8) {
    const index = c.u32()
    const len = c.u32()
    // An empty string has no bytes at all, not even its closing null, whatever its length says.
    if (len <= 2) {
      out.set(index, "")
      continue
    }
    if (len > c.left) break
    out.set(index, dec.decode(c.take(len).subarray(0, len - 2)))
  }
  return out
}
