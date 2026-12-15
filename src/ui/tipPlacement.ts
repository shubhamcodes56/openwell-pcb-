/** Where a first-time tip's card goes beside the control it points at. No DOM in here, so it is unit-tested. */

import type { Box, Size } from "./tooltipPlacement"

export type TipSide = "left" | "right" | "top" | "bottom"

/** Room between the card and the control, which its caret crosses. */
export const TIP_GAP = 12
/** The least space kept from the edge of the area the card stays in. */
export const TIP_MARGIN = 8
/** The caret stays this far from the card's corners, clear of the rounding. */
const CARET_INSET = 16

const OPPOSITE: Record<TipSide, TipSide> = { left: "right", right: "left", top: "bottom", bottom: "top" }

export interface TipPlace {
  left: number
  top: number
  side: TipSide
  /** Where the caret sits along the edge facing the control, from the card's left (top, bottom) or top (left, right). */
  caret: number
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, Math.max(lo, hi)))

/**
 * On the preferred side of the control when the card fits there, else the opposite side, else the
 * side with the most room; centred on the control along that side, then pulled back inside `area`
 * (the editor below its top bar), with the caret still pointing at the control's middle.
 */
export function placeTip(anchor: Box, card: Size, area: Box, prefer: TipSide): TipPlace {
  const right = area.left + area.width
  const bottom = area.top + area.height
  const room: Record<TipSide, number> = {
    left: anchor.left - area.left - TIP_GAP - card.width - TIP_MARGIN,
    right: right - (anchor.left + anchor.width) - TIP_GAP - card.width - TIP_MARGIN,
    top: anchor.top - area.top - TIP_GAP - card.height - TIP_MARGIN,
    bottom: bottom - (anchor.top + anchor.height) - TIP_GAP - card.height - TIP_MARGIN,
  }
  const sides: TipSide[] = [prefer, OPPOSITE[prefer]]
  const side = sides.find((s) => room[s] >= 0) ?? (Object.keys(room) as TipSide[]).reduce((a, b) => (room[b] > room[a] ? b : a))

  const midX = anchor.left + anchor.width / 2
  const midY = anchor.top + anchor.height / 2
  const minLeft = area.left + TIP_MARGIN
  const maxLeft = right - TIP_MARGIN - card.width
  const minTop = area.top + TIP_MARGIN
  const maxTop = bottom - TIP_MARGIN - card.height

  if (side === "left" || side === "right") {
    const left = clamp(side === "left" ? anchor.left - TIP_GAP - card.width : anchor.left + anchor.width + TIP_GAP, minLeft, maxLeft)
    const top = clamp(midY - card.height / 2, minTop, maxTop)
    return { left, top, side, caret: clamp(midY - top, CARET_INSET, card.height - CARET_INSET) }
  }
  const top = clamp(side === "top" ? anchor.top - TIP_GAP - card.height : anchor.top + anchor.height + TIP_GAP, minTop, maxTop)
  const left = clamp(midX - card.width / 2, minLeft, maxLeft)
  return { left, top, side, caret: clamp(midX - left, CARET_INSET, card.width - CARET_INSET) }
}

/** With nothing to point at (its control closed or off screen): the middle of the area, a little low. */
export function placeLoose(card: Size, area: Box): { left: number; top: number } {
  return {
    left: Math.round(area.left + Math.max(TIP_MARGIN, (area.width - card.width) / 2)),
    top: Math.round(area.top + Math.max(TIP_MARGIN, (area.height - card.height) * 0.6)),
  }
}
