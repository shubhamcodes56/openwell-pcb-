// A Compound File Binary reader (MS-CFB, versions 3 and 4), the container every binary Altium document is in: a `.PcbDoc` and a `.SchDoc` are a tree
// of storages (folders) and streams (files) in one file, much as a zip is. The writer beside the export (`export/altium/cfb.ts`) makes the same
// structure. It runs in the import's worker, so it is plain code over a byte array: no Node buffers, no dependency.
//
// The layout: a 512-byte header, then sectors of 512 (version 3) or 4096 bytes (version 4). The file allocation table (FAT) chains the sectors of
// each stream; the header lists the first 109 FAT sectors and the DIFAT sectors list the rest. The directory is a stream of 128-byte entries, each
// storage's children a red-black tree of siblings. A stream under the cutoff (4096 bytes) is in the mini stream, 64-byte sectors chained by the
// mini FAT, itself kept in the root entry's sectors.

const SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]
const END_OF_CHAIN = 0xfffffffe
const FREE = 0xffffffff
const NO_STREAM = 0xffffffff

/** The file is not a compound file, or one whose structure is broken. */
export class CfbError extends Error {}

/** Whether `bytes` start with the compound file signature. */
export const isCfb = (bytes: Uint8Array) => bytes.length >= 8 && SIGNATURE.every((b, i) => bytes[i] === b)

/** Every stream of a compound file, by its path below the root with `/` between names (`Board6/Data`, `FileHeader`). */
export function readCfb(bytes: Uint8Array): Map<string, Uint8Array> {
  if (!isCfb(bytes)) throw new CfbError("not a compound file")
  if (bytes.length < 512) throw new CfbError("the header is cut short")
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const u32 = (o: number) => view.getUint32(o, true)
  const major = view.getUint16(0x1a, true)
  const sectorShift = view.getUint16(0x1e, true)
  const miniShift = view.getUint16(0x20, true)
  if ((major !== 3 && major !== 4) || (sectorShift !== 9 && sectorShift !== 12) || miniShift !== 6) throw new CfbError("an unknown compound file version")
  const sectorSize = 1 << sectorShift
  const miniSize = 1 << miniShift
  const sectorCount = Math.max(0, Math.floor((bytes.length - sectorSize) / sectorSize) + (bytes.length % sectorSize ? 1 : 0))
  // No table can have more sectors than the file has: a damaged header that says so would otherwise read on without end.
  const fatSectors = Math.min(u32(0x2c), sectorCount)
  const firstDir = u32(0x30)
  const cutoff = u32(0x38)
  const firstMiniFat = u32(0x3c)
  const miniFatSectors = u32(0x40)
  let difatSector = u32(0x44)
  const difatCount = u32(0x48)

  const sectorAt = (n: number) => {
    const start = (n + 1) * sectorSize
    if (n >= sectorCount + 1 || start >= bytes.length) throw new CfbError("a sector past the end of the file")
    return start
  }

  // The FAT's own sectors: 109 in the header, the rest listed by the DIFAT chain.
  const fatList: number[] = []
  for (let i = 0; i < 109 && fatList.length < fatSectors; i++) fatList.push(u32(0x4c + i * 4))
  const perDifat = sectorSize / 4 - 1
  const difatSeen = new Set<number>()
  for (let d = 0; d < difatCount && fatList.length < fatSectors; d++) {
    if (difatSector === END_OF_CHAIN || difatSector === FREE) break
    if (difatSeen.has(difatSector)) throw new CfbError("a broken sector chain")
    difatSeen.add(difatSector)
    const base = sectorAt(difatSector)
    for (let i = 0; i < perDifat && fatList.length < fatSectors; i++) fatList.push(u32(base + i * 4))
    difatSector = u32(base + perDifat * 4)
  }
  const perSector = sectorSize / 4
  const fat = new Uint32Array(fatList.length * perSector)
  fatList.forEach((s, i) => {
    const base = sectorAt(s)
    for (let k = 0; k < perSector; k++) fat[i * perSector + k] = base + k * 4 + 4 <= bytes.length ? u32(base + k * 4) : FREE
  })

  /** The sectors of a chain from `first`, refusing a loop. */
  const chainOf = (table: Uint32Array, first: number, limit: number): number[] => {
    const out: number[] = []
    const seen = new Set<number>()
    for (let s = first; s !== END_OF_CHAIN && s !== FREE; s = table[s]) {
      if (s >= table.length || s >= limit || seen.has(s)) throw new CfbError("a broken sector chain")
      seen.add(s)
      out.push(s)
    }
    return out
  }
  const readChain = (first: number, size: number): Uint8Array => {
    // A stream is never larger than the file that holds it: a size past that is damage, said before it is made room for.
    if (size > bytes.length) throw new CfbError("a stream is larger than the file")
    const out = new Uint8Array(size)
    let at = 0
    for (const s of chainOf(fat, first, sectorCount)) {
      if (at >= size) break
      const start = sectorAt(s)
      const n = Math.min(sectorSize, size - at, bytes.length - start)
      out.set(bytes.subarray(start, start + n), at)
      at += n
    }
    if (at < size) throw new CfbError("a stream is cut short")
    return out
  }

  // The directory, read whole: its chain gives its length.
  const dirChain = chainOf(fat, firstDir, sectorCount)
  const dir = readChain(firstDir, dirChain.length * sectorSize)
  const dirView = new DataView(dir.buffer, dir.byteOffset, dir.byteLength)
  interface Entry {
    name: string
    type: number
    left: number
    right: number
    child: number
    start: number
    size: number
  }
  const entries: Entry[] = []
  for (let o = 0; o + 128 <= dir.length; o += 128) {
    const nameBytes = Math.min(64, dirView.getUint16(o + 64, true))
    let name = ""
    for (let k = 0; k + 2 <= nameBytes - 2; k += 2) name += String.fromCharCode(dirView.getUint16(o + k, true))
    // Version 3 files may leave garbage in the high half of the size: only the low 32 bits count there.
    const low = dirView.getUint32(o + 120, true)
    const high = major === 4 ? dirView.getUint32(o + 124, true) : 0
    entries.push({
      name,
      type: dir[o + 66],
      left: dirView.getUint32(o + 68, true),
      right: dirView.getUint32(o + 72, true),
      child: dirView.getUint32(o + 76, true),
      start: dirView.getUint32(o + 116, true),
      size: high * 2 ** 32 + low,
    })
  }
  const root = entries[0]
  if (!root || root.type !== 5) throw new CfbError("no root entry")

  // The mini stream (in the root entry's sectors) and its FAT.
  const miniStream = root.size > 0 && root.start !== END_OF_CHAIN ? readChain(root.start, root.size) : new Uint8Array(0)
  const miniFatBytes = miniFatSectors && firstMiniFat !== END_OF_CHAIN ? readChain(firstMiniFat, chainOf(fat, firstMiniFat, sectorCount).length * sectorSize) : new Uint8Array(0)
  const miniFatView = new DataView(miniFatBytes.buffer, miniFatBytes.byteOffset, miniFatBytes.byteLength)
  const miniFat = new Uint32Array(miniFatBytes.length / 4)
  for (let i = 0; i < miniFat.length; i++) miniFat[i] = miniFatView.getUint32(i * 4, true)
  const readMini = (first: number, size: number): Uint8Array => {
    if (size > miniStream.length) throw new CfbError("a short stream is larger than the mini stream")
    const out = new Uint8Array(size)
    let at = 0
    for (const s of chainOf(miniFat, first, Math.ceil(miniStream.length / miniSize))) {
      if (at >= size) break
      const start = s * miniSize
      const n = Math.min(miniSize, size - at, miniStream.length - start)
      if (n <= 0) break
      out.set(miniStream.subarray(start, start + n), at)
      at += n
    }
    if (at < size) throw new CfbError("a short stream is cut short")
    return out
  }

  // Walk each storage's tree of children, refusing an entry seen twice (a loop in a damaged file).
  const out = new Map<string, Uint8Array>()
  const seen = new Set<number>()
  const walk = (index: number, prefix: string) => {
    const stack = [index]
    while (stack.length) {
      const i = stack.pop()!
      if (i === NO_STREAM) continue
      if (i >= entries.length || seen.has(i)) throw new CfbError("a broken directory")
      seen.add(i)
      const e = entries[i]
      stack.push(e.left, e.right)
      const path = prefix ? `${prefix}/${e.name}` : e.name
      if (e.type === 1) walk(e.child, path)
      else if (e.type === 2) out.set(path, e.size === 0 ? new Uint8Array(0) : e.size < cutoff ? readMini(e.start, e.size) : readChain(e.start, e.size))
    }
  }
  walk(root.child, "")
  return out
}
