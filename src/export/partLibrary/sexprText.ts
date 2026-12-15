// Cutting KiCad files apart as text: a library is written from pieces of other files (a symbol out of a schematic's `lib_symbols`, a
// footprint out of a board), and a piece kept as text is kept exactly, numbers, order and formatting included. Only brackets outside
// quoted strings count.

export interface Block {
  /** The index of its `(`. */
  start: number
  /** The index just past its `)`. */
  end: number
  /** Its first word: `symbol`, `footprint`, `property`. */
  head: string
}

/** The index just past the `)` that closes the `(` at `open`. */
export function closeOf(text: string, open: number): number {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 34) {
      // A quoted string: skip to its closing quote, past escaped characters.
      for (i++; i < text.length && text.charCodeAt(i) !== 34; i++) if (text.charCodeAt(i) === 92) i++
    } else if (c === 40) depth++
    else if (c === 41) {
      depth--
      if (depth === 0) return i + 1
    }
  }
  throw new Error("The file's brackets don't close.")
}

/** The blocks directly inside the block at `parent` (or at the top of the text when null). */
export function childBlocks(text: string, parent: Block | null = null): Block[] {
  const out: Block[] = []
  let i = parent ? parent.start + 1 : 0
  const stop = parent ? parent.end - 1 : text.length
  while (i < stop) {
    const c = text.charCodeAt(i)
    if (c === 34) {
      for (i++; i < stop && text.charCodeAt(i) !== 34; i++) if (text.charCodeAt(i) === 92) i++
      i++
    } else if (c === 40) {
      const end = closeOf(text, i)
      const head = /^\(\s*([^\s()"]+)/.exec(text.slice(i, Math.min(end, i + 80)))?.[1] ?? ""
      out.push({ start: i, end, head })
      i = end
    } else i++
  }
  return out
}

/** The first block named `head` directly inside `parent`. */
export const childBlock = (text: string, parent: Block | null, head: string) => childBlocks(text, parent).find((b) => b.head === head)

/** A block's first quoted string (a symbol's or footprint's name, a property's name). */
export function blockName(text: string, b: Block): string | null {
  const m = /^\(\s*[^\s()"]+\s+"((?:[^"\\]|\\.)*)"/.exec(text.slice(b.start, Math.min(b.end, b.start + 400)))
  return m ? m[1].replace(/\\(.)/g, "$1") : null
}

/** A string as KiCad quotes one. */
export const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`

/** The text with each block replaced by what `edit` makes of its text (blocks must not overlap). */
export function replaceBlocks(text: string, blocks: Block[], edit: (body: string, b: Block) => string): string {
  let out = ""
  let at = 0
  for (const b of [...blocks].sort((x, y) => x.start - y.start)) {
    out += text.slice(at, b.start) + edit(text.slice(b.start, b.end), b)
    at = b.end
  }
  return out + text.slice(at)
}
