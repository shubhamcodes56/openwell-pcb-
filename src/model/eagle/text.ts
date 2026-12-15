import { normDeg } from "./geometry"
import type { Rot } from "./read"

// Text as EAGLE draws it, in KiCad's terms. EAGLE keeps text readable: unless a text has the spin flag,
// one that would read upside down (turned past a quarter turn) is drawn half a turn back with its anchor
// at the opposite corner. A mirrored text reads from the other side of the board. The rule below is that
// behaviour written out; KiCad then draws the text with "keep upright" off, since it is already upright.

export interface TextPose {
  /** KiCad's angle, in degrees counterclockwise. */
  angle: number
  h: "left" | "center" | "right"
  v: "top" | "center" | "bottom"
  mirror: boolean
}

const H: Record<string, TextPose["h"]> = { left: "left", center: "center", right: "right" }
const V: Record<string, TextPose["v"]> = { top: "top", center: "center", bottom: "bottom" }

/** EAGLE's `align` (`bottom-left`, `center`, `top-right`...) as KiCad's two justifications. */
function alignOf(align: string): { h: TextPose["h"]; v: TextPose["v"] } {
  if (align === "center") return { h: "center", v: "center" }
  const [v, h] = align.split("-")
  return { h: H[h] ?? "left", v: V[v] ?? "bottom" }
}

/**
 * How a text of a package or symbol (or the board's own, with no parent) is drawn: its own `rot` within its
 * parent, placed with the parent's `parent` rotation.
 */
export function textPose(align: string, rot: Rot, parent: Rot): TextPose {
  const spin = rot.spin !== parent.spin
  const mirror = rot.mirror !== parent.mirror
  let deg = normDeg((rot.mirror ? -1 : 1) * rot.angle + parent.angle)
  let { h, v } = alignOf(align)
  if (!spin && ((!rot.mirror && deg > 90 && deg <= 270) || (rot.mirror && deg >= 90 && deg < 270))) {
    deg -= 180
    h = h === "left" ? "right" : h === "right" ? "left" : h
    v = v === "top" ? "bottom" : v === "bottom" ? "top" : v
  }
  if (parent.mirror) deg = -deg
  return { angle: normDeg(deg), h, v, mirror }
}

/**
 * EAGLE's text markup in KiCad's: `!RESET!` (an overbar from one `!` to the next, a comma or the end) is `~{RESET}`, and `\!` is a plain `!`. A `!`
 * before a space, a closing bracket or a quote, or at the end, is a plain `!` too ("Hello!", "WARNING! 230V"), as EAGLE draws it and KiCad's own
 * importer reads it. An overbar over nothing is dropped.
 */
export const eagleText = (s: string): string => textMarkup(s).replace(/~\{\}/g, "")

/** A `!` that would open an overbar is a plain `!` when one of these follows it. */
const PLAIN_AFTER = " )]}'\""

function textMarkup(s: string): string {
  if (!s.includes("!")) return s
  let out = ""
  let open = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === "\\" && s[i + 1] === "!") {
      out += "!"
      i++
    } else if (c === "!") {
      if (open) {
        out += "}"
        open = false
      } else if (i + 1 < s.length && !PLAIN_AFTER.includes(s[i + 1])) {
        out += "~{"
        open = true
      } else out += "!"
    } else if (c === "," && open) {
      out += "},"
      open = false
    } else out += c
  }
  return open ? `${out}}` : out
}

function markup(s: string): string {
  if (!s.includes("!")) return s
  let out = ""
  let open = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === "\\" && s[i + 1] === "!") {
      out += "!"
      i++
    } else if (c === "!") {
      out += open ? "}" : "~{"
      open = !open
    } else out += c
  }
  return open ? `${out}}` : out
}

/**
 * A net's name as KiCad has it: EAGLE's overbar markup in KiCad's, as for any text, so a board and its schematic name the net alike. An overbar over
 * nothing is kept (`CLK_!` is `CLK_~{}`), as KiCad keeps it: dropped, it would make the net one with `CLK_`, which EAGLE keeps apart.
 */
export const netName = (eagle: string) => markup(eagle)
