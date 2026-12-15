import type { Project } from "../model/types"
import type { PcbwayUpload } from "../store/fabQuotes"
import { buildFabricationZip, projectFileName } from "./bundle"
import { quoteBoard } from "./fabQuote"

// Sending a board to PCBWay to order, the way PCBWay's own KiCad plugin does: the fabrication files as a zip (the Gerbers, the drill
// files, and the BOM and pick-and-place for assembly, as the plugin sends its own), with the outline's size and the copper layers.
// The host sends it on (`FabQuoteSource.sendToPcbway`), since PCBWay's upload answers no browser, and the page it answers has the board
// in a cart on PCBWay's site, where the user orders on their own account.

/** The board as PCBWay's upload takes it: the same zip the Export dialog downloads. */
export async function pcbwayUpload(project: Project): Promise<PcbwayUpload> {
  const { widthMm, heightMm, layers } = quoteBoard(project)
  return { zip: await buildFabricationZip(project), filename: projectFileName(project, "zip"), widthMm, heightMm, layers }
}
