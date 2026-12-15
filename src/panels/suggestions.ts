// What a new chat offers under Sakura's welcome: starters on an empty project, and on a board, what the board
// itself says is next (parts to place, connections to route, the checks' findings), then a review and a tour.
// Pure, so the tests read it without a browser; `SuggestionCards` draws it.

export type SuggestionIcon = "power" | "led" | "sensor" | "sketch" | "layout" | "route" | "error" | "warning" | "tidy" | "review" | "explain"

export interface Suggestion {
  id: string
  icon: SuggestionIcon
  title: string
  detail: string
  /** What is sent, or with `attach`, what becomes the draft once the files are picked. */
  prompt: string
  /** Opens the file picker rather than sending, the prompt left in the composer: it is about what the user attaches. */
  attach?: true
}

/** The board as the suggestions read it. */
export interface BoardState {
  /** Parts that go on a board (not power ports). */
  parts: number
  /** Refs of the parts with a footprint that aren't on the board yet. */
  unplaced: string[]
  /** Connections not routed yet, and the names of their nets in the order they were found. */
  open: number
  openNets: string[]
  /** Schematic blocks. */
  blocks: number
  /** The rule checks' findings, unrouted connections and "checks are running" notes left out; errors first. */
  findings: { severity: "error" | "warning"; message: string; count: number }[]
}

const SHOWN = 4

export const STARTERS: Suggestion[] = [
  {
    id: "power",
    icon: "power",
    title: "Power it from USB-C",
    detail: "5 V in, 3.3 V out, with its capacitors",
    prompt: "Add a USB-C power input and a 3.3 V regulator with its input and output capacitors",
  },
  { id: "led", icon: "led", title: "Blink an LED", detail: "About 1 Hz, from a 555 timer", prompt: "Blink an LED at about 1 Hz with a 555 timer" },
  { id: "sensor", icon: "sensor", title: "Add a BME280 sensor", detail: "On I2C, with pull-up resistors", prompt: "Add a BME280 sensor on I2C with pull-up resistors" },
  { id: "sketch", icon: "sketch", title: "Build it from a sketch", detail: "Attach a photo, a PDF or a netlist", prompt: "Build the circuit in the attached file", attach: true },
]

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)

/** "GND, VCC, SDA and 2 more" */
function listed(names: string[], max = 3): string {
  if (names.length <= max + 1) return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : (names[0] ?? "")
  return `${names.slice(0, max).join(", ")} and ${names.length - max} more`
}

export function boardSuggestions(board: BoardState): Suggestion[] {
  if (!board.parts) return STARTERS
  const out: Suggestion[] = []
  if (board.unplaced.length) {
    const n = board.unplaced.length
    out.push({
      id: "layout",
      icon: "layout",
      title: "Lay out the board",
      detail: n === board.parts ? `Place all ${n} ${plural(n, "part", "parts")} and route them` : `${listed(board.unplaced)} ${plural(n, "isn't", "aren't")} on the board yet`,
      prompt: "Place the parts that aren't on the board yet, then route the board.",
    })
  } else if (board.open) {
    const n = board.open
    const nets = [...new Set(board.openNets)]
    out.push({
      id: "route",
      icon: "route",
      title: `Route the ${n === 1 ? "open connection" : `${n} open connections`}`,
      detail: nets.length ? `On ${listed(nets)}` : "Traces for what isn't joined yet",
      prompt: `Route the ${n === 1 ? "open connection" : `${n} open connections`}.`,
    })
  }
  const errors = board.findings.filter((f) => f.severity === "error")
  const worst = errors.length ? errors : board.findings
  if (worst.length) {
    const kind = errors.length ? "error" : "warning"
    const n = worst.reduce((sum, f) => sum + f.count, 0)
    const first = worst[0].message
    out.push({
      id: "fix",
      icon: kind,
      title: n === 1 ? `Fix the ${kind}` : `Fix the ${n} ${kind}s`,
      detail: first,
      prompt: n === 1 ? `Fix this ${kind} from the rule checks: ${first}` : `Run the checks and fix the ${n} ${kind}s, starting with: ${first}`,
    })
  }
  if (!board.blocks && board.parts >= 3) {
    out.push({
      id: "tidy",
      icon: "tidy",
      title: "Tidy the schematic",
      detail: "Group it in blocks and lay out the sheet",
      prompt: "Tidy the schematic: group the parts in blocks by function, then lay out the sheet.",
    })
  }
  out.push(
    {
      id: "review",
      icon: "review",
      title: "Review it before ordering",
      detail: "Rule checks plus a design review",
      prompt: "Review this design before I order it: run the checks, look at the schematic and the board, and tell me what you would change.",
    },
    { id: "explain", icon: "explain", title: "Explain this board", detail: "Walk me through each block", prompt: "Explain this board: walk me through each block and what it does." },
  )
  return out.slice(0, SHOWN)
}
