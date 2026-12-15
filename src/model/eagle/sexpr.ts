// Writing KiCad's S-expression text. A node is a list whose items are bare words (`smd`, `F.Cu`), quoted
// strings (`q("R1")`), numbers or other nodes; `null`, `undefined` and `false` items are left out, so an
// optional part of a node can be written inline. The text is indented with tabs as KiCad writes it, with a
// list of plain words and numbers kept on one line.

export interface Quoted {
  q: string
}

export type Atom = string | number | Quoted
export type Item = Atom | Node | null | undefined | false
export type Node = Item[]

/** A quoted string. */
export const q = (s: string): Quoted => ({ q: s })

const isQuoted = (x: unknown): x is Quoted => typeof x === "object" && x !== null && !Array.isArray(x) && "q" in x

/** A number as KiCad writes one: no exponent, no trailing zeros, no negative zero, to a ten-thousandth of a micrometre at most. */
export function num(n: number): string {
  if (!Number.isFinite(n)) return "0"
  const r = Math.round(n * 1e7) / 1e7
  if (r === 0) return "0"
  let s = r.toFixed(7)
  s = s.replace(/\.?0+$/, "")
  return s === "-0" ? "0" : s
}

function quote(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "")}"`
}

function atom(a: Atom): string {
  if (typeof a === "number") return num(a)
  if (isQuoted(a)) return quote(a.q)
  return a
}

/** The node and everything under it as text, starting at `depth` tabs. */
export function write(node: Node, depth = 0): string {
  const out: string[] = []
  emit(node, depth, out)
  return out.join("")
}

function emit(node: Node, depth: number, out: string[]) {
  const items = node.filter((x): x is Atom | Node => x !== null && x !== undefined && x !== false)
  const pad = "\t".repeat(depth)
  const nested = items.some((x) => Array.isArray(x) && x.some((y) => Array.isArray(y)))
  const lists = items.filter((x) => Array.isArray(x)).length
  // A short list of atoms and flat lists stays on one line: `(at 1 2 90)`, `(size 1 1)`, `(pts (xy 0 0) (xy 1 1))`.
  if (!nested && lists <= 4) {
    out.push(pad, flat(items), "\n")
    return
  }
  out.push(pad, "(")
  let i = 0
  for (; i < items.length && !Array.isArray(items[i]); i++) out.push(i ? " " : "", atom(items[i] as Atom))
  out.push("\n")
  for (; i < items.length; i++) {
    const x = items[i]
    if (Array.isArray(x)) emit(x, depth + 1, out)
    else out.push("\t".repeat(depth + 1), atom(x), "\n")
  }
  out.push(pad, ")\n")
}

function flat(items: (Atom | Node)[]): string {
  return `(${items.map((x) => (Array.isArray(x) ? flat(x.filter((y): y is Atom | Node => y !== null && y !== undefined && y !== false)) : atom(x))).join(" ")})`
}
