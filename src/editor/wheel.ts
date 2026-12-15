/**
 * What a wheel event over the canvas does: zoom by a factor, or pan by pixels. A pure function of the event's fields, which the `Viewport` reads off
 * the event, so it can be tested with what real devices send.
 *
 * A plain scroll zooms for a mouse wheel and pans for a trackpad, and no field says which sent it. What tells them apart:
 * - Line or page deltas (`deltaMode` 1 or 2) come only from a wheel: Firefox's mice. A notch is whole lines; a high-resolution wheel's step (Firefox on
 *   Windows and Linux) is a fraction of a line, with a `wheelDeltaY` of its ticks × 120, so it zooms that fraction of a notch rather than a whole one.
 *   Firefox on a Mac gives whole lines, and a `wheelDeltaY` of its pixels × 3.
 * - `wheelDeltaY` (outside the standard, in Chrome, Edge, Safari and Firefox) is 120 for each notch of a wheel, whatever pixels the system makes of
 *   a notch: Chrome on Windows sends its lines-per-notch × 33⅓ as `deltaY` (100 at 3 lines, 166.67 at 5, 66.67 at 2), and about 4 on a Mac. A
 *   trackpad's is -3 × `deltaY` on a Mac (Chrome and Safari count it in ticks of 40 px), and a fraction of 120 on most events elsewhere.
 * - With no `wheelDeltaY`, a vertical delta of a line (33⅓ px) or more is taken for a notch.
 *
 * Until November 2026 a wheel was a whole-number `deltaY` of 40 or more, which is Chrome's notch at 3 lines (100) and not at 5 (166.67): such a wheel
 * panned, and with Ctrl held zoomed 5.3× a notch, by the pinch's rate below.
 *
 * Ctrl is a pinch as well as Ctrl over a wheel: Chrome and Firefox send a trackpad's pinch as a Ctrl+wheel event whose `deltaY` is 100·ln(1/scale)
 * (Chrome with a `wheelDeltaY` of ±120 too, as for a notch). Each such event zooms by the pinch's scale, but by no more than the notches it is, so a
 * pinch keeps its own scale and a wheel's 166.67 px stays one notch.
 */

/** The fields of a `WheelEvent` the classification reads. */
export interface WheelInput {
  deltaMode: number
  deltaX: number
  deltaY: number
  ctrlKey: boolean
  metaKey: boolean
  /** Outside the standard: 120 a notch, positive away from the user. Absent, or 0, where the browser has none. */
  wheelDeltaY?: number
}

export type WheelAction = { kind: "zoom"; factor: number } | { kind: "pan"; dx: number; dy: number }

/** The zoom of one notch of a wheel, with or without Ctrl. */
export const ZOOM_PER_NOTCH = 1.2
/** The most one event zooms, in or out, so no device or setting can jump the view. */
export const MAX_ZOOM_PER_EVENT = 1.25

const NOTCH = Math.log(ZOOM_PER_NOTCH)
const MAX = Math.log(MAX_ZOOM_PER_EVENT)
/** `wheelDeltaY` for one notch. */
const WHEEL_DELTA_PER_NOTCH = 120
/** A pinch's `deltaY` is this × ln(1/scale) (Chrome's, which Firefox follows). */
const PINCH_PX = 100
/** Without `wheelDeltaY`: the least `deltaY` taken for a notch, a little under one of Chrome's lines on Windows (33⅓ px). */
const FALLBACK_NOTCH_PX = 32
/** ⌘ over a trackpad: the zoom per pixel scrolled (ln). */
const META_ZOOM_PER_PX = 0.0018
/** A Firefox line or page sideways, in pixels. */
const LINE_PX = 40
const PAGE_PX = 800

const zoom = (ln: number): WheelAction => ({ kind: "zoom", factor: Math.exp(Math.min(MAX, Math.max(-MAX, ln))) })

/**
 * The notches of a wheel a pixel-mode event is, signed (positive zooms in) and possibly a fraction (a high-resolution wheel, or a trackpad on Windows,
 * which can't be told apart); null when it is not a wheel's: a trackpad on a Mac, a sideways scroll, or a small delta with no `wheelDeltaY`.
 */
export function wheelNotches(e: WheelInput): number | null {
  if (e.deltaY === 0 || e.deltaX !== 0) return null
  const dir = -Math.sign(e.deltaY)
  const wd = e.wheelDeltaY
  if (wd && Number.isFinite(wd)) {
    // A Mac's trackpad or Magic Mouse: 3 × its pixels, to the rounding of a whole number.
    if (Math.abs(wd + 3 * e.deltaY) < 1) return null
    return (dir * Math.abs(wd)) / WHEEL_DELTA_PER_NOTCH
  }
  return Math.abs(e.deltaY) >= FALLBACK_NOTCH_PX ? dir : null
}

/** The notches a line or page event is: one for whole lines, and the fraction its `wheelDeltaY` says for a fraction of a line. */
function lineNotches(e: WheelInput): number {
  const wd = e.wheelDeltaY
  if (Number.isInteger(e.deltaY) || !wd || !Number.isFinite(wd)) return 1
  return Math.min(1, Math.abs(wd) / WHEEL_DELTA_PER_NOTCH)
}

export function wheelAction(e: WheelInput): WheelAction {
  if (e.deltaMode !== 0) {
    if (e.deltaY !== 0) return zoom(-Math.sign(e.deltaY) * lineNotches(e) * NOTCH)
    return { kind: "pan", dx: e.deltaX * (e.deltaMode === 1 ? LINE_PX : PAGE_PX), dy: 0 }
  }
  const notches = wheelNotches(e)
  if (e.ctrlKey) {
    const most = notches === null ? NOTCH : Math.abs(notches) * NOTCH
    return zoom(-Math.sign(e.deltaY) * Math.min(Math.abs(e.deltaY) / PINCH_PX, most))
  }
  if (notches !== null && Number.isInteger(notches)) return zoom(notches * NOTCH)
  if (e.metaKey) return zoom(-e.deltaY * META_ZOOM_PER_PX)
  return { kind: "pan", dx: e.deltaX, dy: e.deltaY }
}
