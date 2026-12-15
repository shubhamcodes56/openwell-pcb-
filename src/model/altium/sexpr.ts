// A small writer of KiCad's s-expressions, for the files the converter hands the KiCad importer. A node is a list of atoms and nodes: a bare word
// is a string, a quoted string is `q(...)`, a number is written as KiCad writes one (no exponent, at most six decimals, no trailing zeros). A list
// of atoms only goes on one line; one with lists in it puts each on a line of its own, a tab deeper.

export class Quoted {
  constructor(readonly text: string) {}
}

export type Sx = string | number | Quoted | Sx[]

/** A string KiCad quotes: names, text, layers. */
export const q = (text: string) => new Quoted(text)

/** A number as KiCad writes one. */
export function num(n: number): string {
  if (!Number.isFinite(n)) return "0"
  const s = (Math.round(n * 1e6) / 1e6).toFixed(6).replace(/\.?0+$/, "")
  return s === "-0" || s === "" ? "0" : s
}

const escape = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n")

const atom = (a: string | number | Quoted) => (typeof a === "number" ? num(a) : a instanceof Quoted ? `"${escape(a.text)}"` : a)

/** The text of a node and everything in it, appended to `out` line by line. */
function write(node: Sx[], depth: number, out: string[]) {
  const pad = "\t".repeat(depth)
  if (node.every((c) => !Array.isArray(c))) {
    out.push(`${pad}(${node.map((c) => atom(c as string | number | Quoted)).join(" ")})`)
    return
  }
  const head: string[] = []
  let i = 0
  for (; i < node.length && !Array.isArray(node[i]); i++) head.push(atom(node[i] as string | number | Quoted))
  out.push(`${pad}(${head.join(" ")}`)
  for (; i < node.length; i++) {
    const c = node[i]
    if (Array.isArray(c)) write(c, depth + 1, out)
    else out.push(`${pad}\t${atom(c)}`)
  }
  out.push(`${pad})`)
}

/** A whole file: the root node, ending with a newline. */
export function render(root: Sx[]): string {
  const out: string[] = []
  write(root, 0, out)
  return `${out.join("\n")}\n`
}
