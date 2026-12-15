import { Keyboard, Lightbulb, MessageSquareText, Monitor, Moon, Settings, Sun, SunMoon } from "lucide-react"
import { useRef, useState, type ReactNode } from "react"
import { useTheme, type ThemePref } from "../store/themeStore"
import { IconButton, Kbd, useDismiss } from "../ui/controls"
import { Tooltip } from "../ui/Tooltip"
import { useFeedbackForm } from "./FeedbackForm"

const THEMES: { pref: ThemePref; name: string; icon: ReactNode }[] = [
  { pref: "system", name: "System", icon: <Monitor size={14} /> },
  { pref: "light", name: "Light", icon: <Sun size={14} /> },
  { pref: "dark", name: "Dark", icon: <Moon size={14} /> },
]

const ROW = "flex h-8 w-full items-center gap-2.5 rounded-[7px] px-2.5 text-left text-[13px] text-ink hover:bg-chrome"

/**
 * The gear at the top bar's right: the theme (System, Light or Dark), Keyboard shortcuts and Show
 * tips (in the editor, which passes `onShortcuts` and `onTips`) and Send feedback (where the host
 * takes it), whose form opens under the gear.
 */
export function SettingsMenu({ onShortcuts, onTips }: { onShortcuts?: () => void; onTips?: () => void }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useDismiss(ref, open, () => setOpen(false))
  const pref = useTheme((s) => s.pref)
  const setPref = useTheme((s) => s.setPref)
  const feedback = useFeedbackForm(ref)
  return (
    <div ref={ref} className="relative">
      <IconButton label="Settings" aria-haspopup="menu" aria-expanded={open} className={open ? "bg-chrome-2 text-ink" : ""} onClick={() => setOpen(!open)}>
        <Settings size={17} />
      </IconButton>
      {open && (
        <div role="menu" aria-label="Settings" className="absolute right-0 top-10 z-30 w-[200px] origin-top-right animate-pop-in rounded-[10px] border border-line bg-surface p-1 shadow-menu">
          {/* One line: the three choices side by side, so a click shows the change while the menu stays open. */}
          <div role="group" aria-label="Theme" className="flex h-9 items-center justify-between gap-2 pl-2.5 pr-1">
            <span aria-hidden className="flex items-center gap-2.5 text-[13px] text-ink">
              <span className="text-ink-2">
                <SunMoon size={15} />
              </span>
              Theme
            </span>
            <div className="inline-flex rounded-[8px] bg-chrome-2 p-0.5">
              {THEMES.map((t) => (
                <Tooltip key={t.pref} label={t.name}>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-label={t.name}
                    aria-checked={pref === t.pref}
                    onClick={() => setPref(t.pref)}
                    className={`flex h-6 w-7 items-center justify-center rounded-[6px] transition-colors ${pref === t.pref ? "bg-raised text-ink shadow-chip" : "text-ink-2 hover:text-ink"}`}
                  >
                    {t.icon}
                  </button>
                </Tooltip>
              ))}
            </div>
          </div>
          {(onShortcuts || onTips || feedback.available) && <div role="separator" className="mx-1 my-1 h-px bg-line" />}
          {onShortcuts && (
            <button
              type="button"
              role="menuitem"
              aria-keyshortcuts="?"
              onClick={() => {
                setOpen(false)
                onShortcuts()
              }}
              className={ROW}
            >
              <span className="text-ink-2">
                <Keyboard size={15} />
              </span>
              <span className="flex-1">Keyboard shortcuts</span>
              <span aria-hidden className="flex">
                <Kbd>?</Kbd>
              </span>
            </button>
          )}
          {onTips && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false)
                onTips()
              }}
              className={ROW}
            >
              <span className="text-ink-2">
                <Lightbulb size={15} />
              </span>
              <span className="flex-1">Show tips</span>
            </button>
          )}
          {feedback.available && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false)
                feedback.show()
              }}
              className={ROW}
            >
              <span className="text-ink-2">
                <MessageSquareText size={15} />
              </span>
              <span className="flex-1">Send feedback</span>
            </button>
          )}
        </div>
      )}
      {feedback.form}
    </div>
  )
}
