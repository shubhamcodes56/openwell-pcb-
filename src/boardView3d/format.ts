// The file the public board pages' 3D view reads: its shape, and the check of one read back. No imports, so the viewer's
// chunk carries nothing of the editor's model.

/**
 * A board as the public board pages' 3D view draws it (`mountBoardView3D`), small enough to fetch with the page (a few
 * kilobytes, where the board's own file is up to megabytes): its shape with its cutouts and bigger holes, its thickness, the
 * colours of its mask, and each part as a block standing on it (`partBlock`: heights estimated from the footprint). The top
 * face wears the board's finished picture, which is framed on `box` with `margin` round it (`boardPreviewSvg`), so the view
 * needs nothing else to look like the board. Made once per board when the catalog is built, and kept in its bucket.
 *
 * Millimetres, the board's own coordinates, y up.
 */
export interface BoardView3D {
  /** The format: a viewer reads only the version it knows. */
  v: typeof BOARD_VIEW_3D_VERSION
  /** The board's box: [minX, minY, maxX, maxY]. */
  box: [number, number, number, number]
  /** The margin round the box in the board's pictures (6% of the box's longer side). */
  margin: number
  thickness: number
  /** The solder mask's colour, for the bottom and the edges. */
  mask: string
  /** The board's pieces: an outer ring and the holes in it, each a flat list x0, y0, x1, y1... (not closed). */
  shapes: { outer: number[]; holes: number[][] }[]
  /** The parts as blocks: [x, y, width, depth, rotation in degrees, height, side (0 top, 1 bottom), body (`Body`), round (0 or 1)]. */
  parts: number[][]
}

export const BOARD_VIEW_3D_VERSION = 1

/** Whether a value read back (a file from the bucket) is a `BoardView3D` this code can draw. */
export function isBoardView3D(value: unknown): value is BoardView3D {
  const v = value as Partial<BoardView3D> | null
  return (
    !!v &&
    v.v === BOARD_VIEW_3D_VERSION &&
    Array.isArray(v.box) &&
    v.box.length === 4 &&
    v.box.every(Number.isFinite) &&
    typeof v.margin === "number" &&
    typeof v.thickness === "number" &&
    typeof v.mask === "string" &&
    Array.isArray(v.shapes) &&
    v.shapes.every((s) => Array.isArray(s?.outer) && Array.isArray(s.holes)) &&
    Array.isArray(v.parts) &&
    v.parts.every((p) => Array.isArray(p) && p.length === 9 && p.every(Number.isFinite))
  )
}

/**
 * A part's block kept within reach of the board: a courtyard can reach far past the part (a radio module's keepout for its
 * antenna, off the edge of the board), and drawn whole it would hang in the air beside the board. A block square to the board
 * is cut back to `reach` millimetres past the board's box (a connector that overhangs the edge keeps its overhang); one at
 * another angle is left as it is. Null when nothing of it is left. Done as the view draws, so files already made get it too.
 */
export function blockOnBoard(part: readonly number[], box: BoardView3D["box"], reach = 2): number[] | null {
  const [x, y, w, d, rot] = part
  const turn = ((Math.round(rot) % 180) + 180) % 180
  if (turn !== 0 && turn !== 90) return [...part]
  const [hw, hd] = turn === 90 ? [d / 2, w / 2] : [w / 2, d / 2]
  const minX = Math.max(x - hw, box[0] - reach)
  const maxX = Math.min(x + hw, box[2] + reach)
  const minY = Math.max(y - hd, box[1] - reach)
  const maxY = Math.min(y + hd, box[3] + reach)
  if (maxX - minX < 0.1 || maxY - minY < 0.1) return null
  const [nw, nd] = turn === 90 ? [maxY - minY, maxX - minX] : [maxX - minX, maxY - minY]
  const out = [...part]
  out[0] = (minX + maxX) / 2
  out[1] = (minY + maxY) / 2
  out[2] = nw
  out[3] = nd
  return out
}
