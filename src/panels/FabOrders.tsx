import { ExternalLink, Loader2 } from "lucide-react"
import { useMemo, useState } from "react"
import { oshParkQuote, quoteBoard } from "../export/fabQuote"
import { sendToOshPark } from "../export/oshPark"
import { pcbwayUpload } from "../export/pcbway"
import type { Project } from "../model/types"
import { fabQuoteSource } from "../store/fabQuotes"
import { useProjectStore } from "../store/projectStore"
import { Button } from "../ui/controls"
import { JlcpcbFiles } from "./JlcpcbFiles"

// The fabs to order the board from, under the fabrication files in the Export dialog, in this order: PCBWay, JLCPCB, OSH Park.
// No prices (since November 27, 2026): each fab prices the board on its own site. "Order on PCBWay" sends the
// fabrication files the way PCBWay's own KiCad plugin does, through the host, to a cart on PCBWay's site; JLCPCB has no way in
// for another tool, so its files download in its formats to upload there by hand (`JlcpcbFiles.tsx`); OSH Park's documented
// upload takes the board to a page on OSH Park. Either way the user orders on the fab's site, on their own account.

export function FabOrders({ placed, disabled }: { placed: () => Project; disabled: boolean }) {
  const project = useProjectStore((s) => s.project)
  const board = useMemo(() => (project ? quoteBoard(project) : null), [project])
  // Only what OSH Park can't make, or makes differently: its price list is not shown, so the quantity doesn't matter.
  const osh = useMemo(() => (board ? oshParkQuote(board, 3) : null), [board])
  if (!board) return null
  const source = fabQuoteSource()
  const toPcbway = source?.sendToPcbway?.bind(source)

  return (
    <section className="mt-5" aria-labelledby="fab-orders">
      <h3 id="fab-orders" className="text-[11px] font-[600] uppercase tracking-[0.04em] text-ink-3">
        Order
      </h3>
      <ul className="mt-2 divide-y divide-line overflow-hidden rounded-[8px] border border-line">
        {toPcbway && (
          <li className="px-3 py-2.5" data-fab="pcbway">
            <FabName>PCBWay</FabName>
            <OrderButton
              fab="PCBWay"
              what="files"
              hint="Sends the fabrication files to PCBWay, whose page fills in the size and layers; you set the rest there and order."
              send={async () => toPcbway(await pcbwayUpload(placed()))}
              disabled={disabled}
            />
          </li>
        )}
        <JlcpcbFiles placed={placed} disabled={disabled} />
        {osh && (
          <li className="px-3 py-2.5" data-fab="oshpark">
            <FabName>OSH Park</FabName>
            {!osh.ok ? (
              <div className="mt-0.5 text-[12px] leading-[1.45] text-ink-2">{osh.message}</div>
            ) : (
              <>
                {osh.differs.length > 0 && (
                  <ul className="mt-1 space-y-0.5 text-[11.5px] leading-[1.45] text-warn" data-testid="oshpark-differs">
                    {osh.differs.map((d) => (
                      <li key={d}>{d}.</li>
                    ))}
                  </ul>
                )}
                <OrderButton
                  fab="OSH Park"
                  what="Gerbers"
                  hint="Uploads the Gerbers and drill files to OSH Park, where you check the board and order."
                  send={() => sendToOshPark(placed())}
                  disabled={disabled}
                />
              </>
            )}
          </li>
        )}
      </ul>
    </section>
  )
}

function FabName({ children }: { children: string }) {
  return <div className="text-[13px] font-[600] text-ink">{children}</div>
}

type Sending = { state: "idle" } | { state: "sending" } | { state: "sent"; url: string; opened: boolean } | { state: "failed"; message: string }

/** Order on a fab: sends the board, then opens the fab's page with it, in a tab opened on the click so no popup blocker takes it. */
function OrderButton({ fab, what, hint, send, disabled }: { fab: string; what: string; hint: string; send: () => Promise<string>; disabled: boolean }) {
  const [sending, setSending] = useState<Sending>({ state: "idle" })

  async function order() {
    if (sending.state === "sending") return
    // Opened on the click itself, so no popup blocker takes it; it goes to the fab's page once the upload answers.
    const tab = window.open("", "_blank")
    if (tab) {
      tab.opener = null
      tab.document.title = `Sending your board to ${fab}`
      tab.document.body.style.font = "14px system-ui, sans-serif"
      tab.document.body.textContent = `Sending your board to ${fab}…`
    }
    setSending({ state: "sending" })
    try {
      const url = await send()
      if (tab && !tab.closed) tab.location.href = url
      setSending({ state: "sent", url, opened: !!tab && !tab.closed })
    } catch (e) {
      tab?.close()
      setSending({ state: "failed", message: e instanceof Error ? e.message : String(e) })
    }
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <Button onClick={() => void order()} disabled={disabled || sending.state === "sending"} aria-label={`Order on ${fab}`}>
        {sending.state === "sending" ? <Loader2 size={13} className="animate-spin" /> : <ExternalLink size={13} />}
        {sending.state === "sending" ? `Sending the ${what}…` : `Order on ${fab}`}
      </Button>
      <span className="text-[11.5px] leading-[1.45] text-ink-3" role={sending.state === "failed" ? "alert" : "status"}>
        {sending.state === "idle" && hint}
        {sending.state === "sent" &&
          (sending.opened ? (
            `Opened on ${fab} in a new tab.`
          ) : (
            <a className="underline hover:text-ink" href={sending.url} target="_blank" rel="noreferrer">
              Open your board on {fab}
            </a>
          ))}
        {sending.state === "failed" && <span className="text-danger">{sending.message}</span>}
      </span>
    </div>
  )
}
