import { create } from "zustand"

// The first-time tips (`panels/FirstTips.tsx`): a few cards over the editor the first time someone
// opens a project, each pointing at one thing, with Back and Next. Shown once per browser, from the
// moment the first card shows, so someone who ignores them isn't shown them again on every project;
// the Settings menu's "Show tips" brings them back. Only in a host that asks for them (`AppProps.tips`).

const SEEN_KEY = "cherryblossom:editor:tips-seen"

function seen(): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) === "1"
  } catch {
    return true
  }
}

function markSeen() {
  try {
    localStorage.setItem(SEEN_KEY, "1")
  } catch {
    // storage unavailable: the tips may show again on the next visit
  }
}

interface TipsState {
  /** The card shown, or null when the tips are not on screen. */
  step: number | null
}

export const useTips = create<TipsState>(() => ({ step: null }))

/** Whether the host shows the tips on its own the first time (`AppProps.tips`). */
let offered = false

export function connectTips(on: boolean) {
  offered = on
}

export const tipsApi = {
  /** The first time a project opens in this browser, where the host offers them. */
  offer() {
    if (!offered || seen() || useTips.getState().step !== null) return
    markSeen()
    useTips.setState({ step: 0 })
  },
  /** From the start, whatever was seen: the Settings menu's "Show tips". */
  start() {
    markSeen()
    useTips.setState({ step: 0 })
  },
  go(step: number) {
    useTips.setState({ step })
  },
  close() {
    useTips.setState({ step: null })
  },
}
