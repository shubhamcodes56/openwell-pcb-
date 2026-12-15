import { toolPhase } from "../ai/tools"
import type { Entry } from "../store/copilotStore"

/** One row of the chat: an entry as it is, or the finished steps of a turn folded into one line. */
export type ChatRow = { kind: "entry"; entry: Entry } | { kind: "steps"; entries: Entry[] }

const isStep = (e: Entry) => e.kind === "tool" || e.kind === "assistant"

/**
 * The chat as the panel draws it, as an agent app folds an agent's work: once a turn's tools are done, its tool
 * lines and the messages between them are one line, and the reply after the last tool stays as it is.
 * A run of steps is the tools and messages between a user's message and whatever ends them (the next
 * message, an error, a plan to apply). The run still going (`live`) stays open, as does a lone tool.
 */
export function chatRows(entries: Entry[], live: boolean): ChatRow[] {
  const rows: ChatRow[] = []
  for (let i = 0; i < entries.length; ) {
    if (!isStep(entries[i])) {
      rows.push({ kind: "entry", entry: entries[i++] })
      continue
    }
    let end = i
    while (end < entries.length && isStep(entries[end])) end++
    const run = entries.slice(i, end)
    const lastTool = run.findLastIndex((e) => e.kind === "tool")
    const steps = run.slice(0, lastTool + 1)
    const ongoing = live && end === entries.length
    const done = !steps.some((e) => e.kind === "tool" && e.status === "running")
    if (steps.length > 1 && done && !ongoing) rows.push({ kind: "steps", entries: steps })
    else for (const entry of steps) rows.push({ kind: "entry", entry })
    for (const entry of run.slice(lastTool + 1)) rows.push({ kind: "entry", entry })
    i = end
  }
  return rows
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`

/** "12 tools, 3 messages": what a folded line holds. */
export function stepsSummary(entries: Entry[]): string {
  const tools = entries.filter((e) => e.kind === "tool").length
  const messages = entries.filter((e) => e.kind === "assistant").length
  return [count(tools, "tool"), messages ? count(messages, "message") : null].filter(Boolean).join(", ")
}

/** The kinds of work the tools did, in the order first done; a tool stored without its name is "Working". */
export function stepPhases(entries: Entry[]): string[] {
  const phases = entries.flatMap((e) => (e.kind === "tool" ? [e.name === "look" ? "Looking" : toolPhase(e.name ?? "")] : []))
  return [...new Set(phases)]
}
