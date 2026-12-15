import type { FabQuoteBoard, FabQuoteResult } from "@cherryblossom/api-contract"

/** The board as PCBWay's KiCad plugin uploads it: the fabrication zip, the outline's bounding box in mm and the copper layers. */
export interface PcbwayUpload {
  zip: Blob
  filename: string
  widthMm: number
  heightMm: number
  layers: number
}

/**
 * Where the Export dialog gets the fabs' own prices for the bare boards, and sends a board to PCBWay: the host's, since
 * the fabs' keys are a server's and PCBWay's upload answers no browser (the website's are `POST /api/v1/quotes` and
 * `POST /api/v1/carts/pcbway`). `quote` answers one result per fab the host can ask, and none when it can ask none.
 * Without a source the dialog shows only what the editor does itself (OSH Park's published prices and upload).
 */
export interface FabQuoteSource {
  /** Rejects with a sentence to show when the host can't be reached or refuses. */
  quote(board: FabQuoteBoard, quantity: number, signal?: AbortSignal): Promise<FabQuoteResult[]>
  /**
   * Sends the board to PCBWay as its KiCad plugin does and resolves to the page on PCBWay's site with the board in a cart,
   * where the user orders. Rejects with a sentence to show. Without it there is no "Order on PCBWay".
   */
  sendToPcbway?(upload: PcbwayUpload, signal?: AbortSignal): Promise<string>
}

let source: FabQuoteSource | undefined

export const connectFabQuotes = (next: FabQuoteSource | undefined) => {
  source = next
}

export const fabQuoteSource = () => source
