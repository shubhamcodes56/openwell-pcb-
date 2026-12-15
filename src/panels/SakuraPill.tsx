import { ArrowUp } from "lucide-react"
import { OpenwellMark } from "../ui/OpenwellBrand"
import { useUi } from "../store/uiStore"

/**
 * Sakura's way in while its panel is closed: a round pill floating at the canvas's bottom-left,
 * drawn as the chat's own composer (placeholder, send button) so it reads as "this opens the
 * chat". A click opens the panel with the focus in the real composer. On a phone the send button
 * is left out, for room.
 */
export function SakuraPill() {
  return (
    <button
      onClick={() => useUi.getState().setCopilotOpen(true)}
      aria-label="Chat with Openwell"
      data-tip="sakura"
      className="group pointer-events-auto flex h-11 items-center gap-2.5 rounded-full border border-line bg-surface pl-3.5 pr-4 shadow-float transition hover:-translate-y-px hover:border-ink-3 sm:pr-1.5"
    >
      <OpenwellMark className="h-[13px] w-[16px] text-ink" />
      <span className="text-[13px] text-ink-3 group-hover:text-ink-2 sm:pr-3">Chat with Openwell</span>
      <span className="hidden h-8 w-8 items-center justify-center rounded-full bg-brand text-on-brand sm:flex">
        <ArrowUp size={16} />
      </span>
    </button>
  )
}
