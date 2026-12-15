import { Download, Loader2 } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { supplierParts } from "../ai/supplierParts"
import { downloadBlob, projectFileName } from "../export/bundle"
import { jlcpcbOrder, jlcpcbTodo, jlcpcbZip } from "../export/jlcpcb"
import { naturalCompare } from "../lib/natural"
import { lookupFromSource, type LcscLookup, type LcscRecord } from "../model/lcscMatch"
import type { Project } from "../model/types"
import { useProjectStore } from "../store/projectStore"
import { Button } from "../ui/controls"

// JLCPCB's row of the fabs to order from in the Export dialog (`FabOrders.tsx`), after PCBWay's. JLCPCB orders boards only on its own
// site, with no way in for another tool (the website's guide, "Board prices and carts"), so it has no order button: what its order
// page takes is downloaded instead, in its formats, to upload there by hand (`export/jlcpcb.ts`). The download reads JLCPCB's
// footprint of each part with an LCSC number that doesn't sit on it, through the host's parts source (the parts database first), so
// the CPL turns each part as JLCPCB draws it; those reads are kept for the page.

const records = new Map<string, Promise<LcscRecord | null>>()

/** The host's lookup, each number read once a page (a failure is not kept, so the next download asks again). */
function cachedLookup(): LcscLookup | null {
  const source = supplierParts()
  if (!source) return null
  const lookup = lookupFromSource(source)
  return (lcsc, signal) => {
    let hit = records.get(lcsc)
    if (!hit) {
      hit = lookup(lcsc, signal)
      records.set(lcsc, hit)
      hit.catch(() => records.delete(lcsc))
    }
    return hit
  }
}

/** "R3, R4 and R7", or the first few and how many more. */
function listRefs(refs: string[], most = 6): string {
  const sorted = [...refs].sort(naturalCompare)
  if (sorted.length <= most) return sorted.length > 1 ? `${sorted.slice(0, -1).join(", ")} and ${sorted[sorted.length - 1]}` : sorted.join("")
  return `${sorted.slice(0, most).join(", ")} and ${sorted.length - most} more`
}

type Saving = { state: "idle" } | { state: "saving" } | { state: "saved"; check: string[]; assembled: number } | { state: "failed"; message: string }

export function JlcpcbFiles({ placed, disabled }: { placed: () => Project; disabled: boolean }) {
  const project = useProjectStore((s) => s.project)
  // What the BOM will say without reading anything: which parts have an LCSC part number.
  const parts = useMemo(() => (project ? jlcpcbOrder(project).placements : []), [project])
  const noNumber = parts.filter((p) => !p.lcsc).map((p) => p.ref)
  const [saving, setSaving] = useState<Saving>({ state: "idle" })
  const abort = useRef<AbortController | null>(null)
  useEffect(() => () => abort.current?.abort(), [])

  async function download() {
    if (saving.state === "saving") return
    const controller = new AbortController()
    abort.current = controller
    setSaving({ state: "saving" })
    try {
      const p = placed()
      const { bytes, order } = await jlcpcbZip(p, { lookup: cachedLookup(), signal: controller.signal })
      downloadBlob(new Blob([bytes as BlobPart], { type: "application/zip" }), projectFileName(p, "jlcpcb.zip"))
      setSaving({ state: "saved", check: jlcpcbTodo(order).check, assembled: order.placements.length })
    } catch (e) {
      if (!controller.signal.aborted) setSaving({ state: "failed", message: e instanceof Error ? e.message : String(e) })
    }
  }

  if (!project) return null
  return (
    <li className="px-3 py-2.5" data-fab="jlcpcb">
      <div className="text-[13px] font-[600] text-ink">JLCPCB</div>
      <p className="mt-0.5 text-[12px] leading-[1.45] text-ink-2">
        Orders on its own site only: download its files and upload them on{" "}
        <a className="underline hover:text-ink" href="https://jlcpcb.com/quote" target="_blank" rel="noreferrer">
          jlcpcb.com
        </a>
        . The Gerbers, and for assembly the BOM by LCSC part number and the CPL, each part turned as JLCPCB draws it.
      </p>
      {parts.length > 0 && (
        <p className="mt-0.5 text-[11.5px] leading-[1.45] text-ink-3" data-testid="jlcpcb-numbers">
          {noNumber.length === 0
            ? `Every part has an LCSC part number (${parts.length}).`
            : noNumber.length === parts.length
              ? `No part has an LCSC part number yet: pick each in JLCPCB's BOM step.`
              : `${parts.length - noNumber.length} of ${parts.length} parts have an LCSC part number. Pick one for ${listRefs(noNumber)} in JLCPCB's BOM step.`}
        </p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button onClick={() => void download()} disabled={disabled || saving.state === "saving"} aria-label="Download for JLCPCB">
          {saving.state === "saving" ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
          {saving.state === "saving" ? "Reading JLCPCB's footprints…" : "Download for JLCPCB"}
        </Button>
        <span className="text-[11.5px] leading-[1.45] text-ink-3" role={saving.state === "failed" ? "alert" : "status"}>
          {saving.state === "idle" && "A .zip: the Gerbers, BOM and CPL, and how to order."}
          {saving.state === "saved" &&
            (saving.check.length
              ? `Downloaded. Check ${listRefs(saving.check)} in JLCPCB's placement preview: ${saving.check.length === 1 ? "its rotation isn't" : "their rotations aren't"} read off JLCPCB's own footprint.`
              : saving.assembled
                ? "Downloaded. Every rotation is read off JLCPCB's own footprints, or doesn't matter."
                : "Downloaded. No parts to assemble: the Gerbers order bare boards.")}
          {saving.state === "failed" && <span className="text-danger">{saving.message}</span>}
        </span>
      </div>
    </li>
  )
}
