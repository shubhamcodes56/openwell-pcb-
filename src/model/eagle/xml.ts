// A small XML reader for EAGLE's files: elements, attributes, text, the five named entities and numeric
// character references, CDATA, comments, processing instructions and a `<!DOCTYPE>` with or without an
// internal subset. The converter runs in a web worker, which has no `DOMParser`, and in Node for the tests,
// so it reads the text itself rather than lean on either. It is not a validating parser: it reads what is
// well formed and says where it stops when something is not.

export interface XmlElement {
  name: string
  attrs: Record<string, string>
  children: XmlElement[]
  /** The element's own text, entities decoded, its pieces joined (EAGLE keeps text only in leaf elements such as `<text>` and `<description>`). */
  text: string
}

/** The text is not well formed XML: `message` says what and where. */
export class XmlError extends Error {}

const NAMED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" }

/** The text with its entity and character references replaced. An unknown named entity (HTML's `&nbsp;` in a description) is kept as written. */
export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z][\w.-]*);/g, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return NAMED[body] ?? whole
  })
}

const NAME_END = /[\s/>]/

/** Line and column of an offset, for an error message. */
function where(text: string, at: number): string {
  let line = 1
  let last = -1
  for (let i = text.indexOf("\n"); i !== -1 && i < at; i = text.indexOf("\n", i + 1)) {
    line++
    last = i
  }
  return `line ${line}, column ${at - last}`
}

function parseAttrs(text: string, from: number, to: number, attrs: Record<string, string>) {
  let i = from
  while (i < to) {
    const c = text.charCodeAt(i)
    // whitespace
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      i++
      continue
    }
    const eq = text.indexOf("=", i)
    if (eq === -1 || eq >= to) throw new XmlError(`An attribute has no value (${where(text, i)}).`)
    const name = text.slice(i, eq).trim()
    let j = eq + 1
    while (j < to && /\s/.test(text[j])) j++
    const quote = text[j]
    if (quote !== '"' && quote !== "'") throw new XmlError(`An attribute value is not quoted (${where(text, j)}).`)
    const end = text.indexOf(quote, j + 1)
    if (end === -1 || end > to) throw new XmlError(`An attribute value is not closed (${where(text, j)}).`)
    attrs[name] = decodeEntities(text.slice(j + 1, end))
    i = end + 1
  }
}

/** Reads the document and returns its root element. Throws `XmlError` for text that is not well formed. */
export function parseXml(text: string): XmlElement {
  const stack: XmlElement[] = []
  let root: XmlElement | null = null
  let i = 0
  const n = text.length
  if (text.charCodeAt(0) === 0xfeff) i = 1
  while (i < n) {
    const lt = text.indexOf("<", i)
    const textEnd = lt === -1 ? n : lt
    if (textEnd > i) {
      const top = stack[stack.length - 1]
      const piece = text.slice(i, textEnd)
      if (top) top.text += decodeEntities(piece)
      else if (piece.trim()) throw new XmlError(`There is text outside the document's root element (${where(text, i)}).`)
    }
    if (lt === -1) break
    i = lt
    const next = text[i + 1]
    if (next === "!") {
      if (text.startsWith("<!--", i)) {
        const end = text.indexOf("-->", i + 4)
        if (end === -1) throw new XmlError(`A comment is not closed (${where(text, i)}).`)
        i = end + 3
      } else if (text.startsWith("<![CDATA[", i)) {
        const end = text.indexOf("]]>", i + 9)
        if (end === -1) throw new XmlError(`A CDATA section is not closed (${where(text, i)}).`)
        const top = stack[stack.length - 1]
        if (top) top.text += text.slice(i + 9, end)
        i = end + 3
      } else {
        // <!DOCTYPE ...> with an optional internal subset in brackets, which may hold `>` of its own.
        let j = i + 2
        let depth = 0
        while (j < n) {
          const c = text[j]
          if (c === "[") depth++
          else if (c === "]") depth--
          else if (c === ">" && depth <= 0) break
          else if (c === '"' || c === "'") {
            const close = text.indexOf(c, j + 1)
            if (close === -1) break
            j = close
          }
          j++
        }
        if (j >= n) throw new XmlError(`A declaration is not closed (${where(text, i)}).`)
        i = j + 1
      }
      continue
    }
    if (next === "?") {
      const end = text.indexOf("?>", i + 2)
      if (end === -1) throw new XmlError(`A processing instruction is not closed (${where(text, i)}).`)
      i = end + 2
      continue
    }
    const gt = findTagEnd(text, i + 1)
    if (gt === -1) throw new XmlError(`A tag is not closed (${where(text, i)}).`)
    if (next === "/") {
      const name = text.slice(i + 2, gt).trim()
      const top = stack.pop()
      if (!top || top.name !== name) throw new XmlError(`The closing tag </${name}> does not match ${top ? `<${top.name}>` : "any open tag"} (${where(text, i)}).`)
      i = gt + 1
      continue
    }
    const selfClosing = text[gt - 1] === "/"
    const bodyEnd = selfClosing ? gt - 1 : gt
    let nameEnd = i + 1
    while (nameEnd < bodyEnd && !NAME_END.test(text[nameEnd])) nameEnd++
    const name = text.slice(i + 1, nameEnd)
    if (!name) throw new XmlError(`A tag has no name (${where(text, i)}).`)
    const el: XmlElement = { name, attrs: {}, children: [], text: "" }
    parseAttrs(text, nameEnd, bodyEnd, el.attrs)
    const parent = stack[stack.length - 1]
    if (parent) parent.children.push(el)
    else if (root) throw new XmlError(`The document has more than one root element (${where(text, i)}).`)
    else root = el
    if (!selfClosing) stack.push(el)
    i = gt + 1
  }
  if (stack.length) throw new XmlError(`The file ends before <${stack[stack.length - 1].name}> is closed; it may be cut short.`)
  if (!root) throw new XmlError("The file has no XML element in it.")
  return root
}

/** The `>` that ends a tag opened before `from`, skipping quoted attribute values (which may hold `>`). */
function findTagEnd(text: string, from: number): number {
  let i = from
  const n = text.length
  while (i < n) {
    const c = text.charCodeAt(i)
    if (c === 62) return i
    if (c === 34 || c === 39) {
      const close = text.indexOf(text[i], i + 1)
      if (close === -1) return -1
      i = close + 1
      continue
    }
    if (c === 60) return -1
    i++
  }
  return -1
}

/** The first child of that name. */
export const child = (el: XmlElement | undefined, name: string): XmlElement | undefined => el?.children.find((c) => c.name === name)

/** Every child of that name. */
export const childrenOf = (el: XmlElement | undefined, name: string): XmlElement[] => (el ? el.children.filter((c) => c.name === name) : [])
