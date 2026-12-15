// A confused model sometimes sends the same failing tool call again and again, each time with the
// same input and the same error back, until the turn runs out of rounds (and, for a part lookup,
// spends the user's lookups). One request may fail an identical call twice; the third is refused
// with a plain message that says what to change. A call that works but comes back empty (a datasheet
// section that isn't there) counts the same way, since asking again gets the same nothing.

/** Failures of one call allowed in a request before it is refused: the call after this many is not run. */
export const REPEAT_LIMIT = 2

/**
 * Failures in a row of one tool on one thing (the same pins, part, net or name), whatever else
 * changes, before the next is refused. The identical-call limit above almost never fired in
 * production: a model flailing at a refusal moves its points half a millimetre each time, and one
 * request drew the same trace 24 times over (November 2026). A success on that thing clears it.
 */
export const STREAK_LIMIT = 4

/** The fields that say what a call is about, as against how it goes about it. */
const TARGET_FIELDS = ["from", "to", "net", "nets", "ref", "refs", "pins", "name", "lcsc", "part_id", "block", "url"]

const targetOf = (name: string, input: unknown) => {
  const o = input && typeof input === "object" ? (input as Record<string, unknown>) : {}
  const picked = Object.fromEntries(TARGET_FIELDS.filter((f) => o[f] !== undefined).map((f) => [f, o[f]]))
  return `${name}:${stable(picked)}`
}

const stable = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`)
      .join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

/** What to do instead, by tool: "a different lcsc, section or page" was said to place_parts and draw_trace too, where it means nothing. */
const ADVICE: Record<string, { same?: string; streak?: string }> = {
  draw_trace: {
    same: "Go round what the error names, draw on another layer,",
    streak: "route that net alone with route_pcb nets, draw it on another layer, or move the part in the way with place_parts",
  },
  place_parts: { same: "Pick another spot, side or rotation, move what is in the way first,", streak: "move what the error names out of the way first, try the other side, or place it by x and y" },
  connect: { same: "Connect fewer pins at a time, name the net (net_name), move the part in the way with update_component,", streak: "name the net with net_name, or move the part in the way with update_component" },
  create_part: { same: "Pass a different lcsc, name, pins or footprint,", streak: "use find_part for the exact part number, or give pins from the datasheet" },
  read_datasheet: { same: "Ask for a different section or page, or another lcsc,", streak: "read another section or page, or another part's datasheet" },
  route_pcb: { same: "Change the layout, the rules or the board first,", streak: "change the layout near the open pins, draw_trace the connection, or loosen the rules" },
}

/** The thing a streak is on, in words: "net", "part", "pins". */
const thingOf = (input: unknown) => {
  const o = input && typeof input === "object" ? (input as Record<string, unknown>) : {}
  if (o.from !== undefined || o.to !== undefined) return "pins"
  if (o.net !== undefined || o.nets !== undefined) return "net"
  if (o.ref !== undefined || o.refs !== undefined || o.part_id !== undefined) return "part"
  if (o.pins !== undefined) return "pins"
  return "thing"
}

export function createRepeatGuard() {
  const failures = new Map<string, { count: number; empty: boolean }>()
  const streaks = new Map<string, number>()
  const keyOf = (name: string, input: unknown) => `${name}:${stable(input ?? {})}`
  return {
    /** The sentence to answer with instead of running the call, or null when it may run. */
    refusal(name: string, input: unknown): string | null {
      const seen = failures.get(keyOf(name, input))
      if (seen && seen.count >= REPEAT_LIMIT) {
        const what = seen.empty ? "come back empty" : "failed"
        return `${name} has already ${what} ${REPEAT_LIMIT} times with exactly this input, so it was not run again. ${ADVICE[name]?.same ?? "Change what you pass, use another tool,"} or tell the user what is blocking it.`
      }
      if ((streaks.get(targetOf(name, input)) ?? 0) >= STREAK_LIMIT) {
        return `${name} has failed ${STREAK_LIMIT} times in a row on the same ${thingOf(input)} in this request, with different inputs each time, so it was not run again. Small variations of the same approach won't get past it: ${ADVICE[name]?.streak ?? "do something different (another tool, or move what is in the way)"}, or stop and tell the user what blocks it, quoting the last error.`
      }
      return null
    },
    /** Remember how a call that ran ended: a failure or an empty answer counts against it, a success clears it. */
    record(name: string, input: unknown, isError: boolean, empty = false) {
      const target = targetOf(name, input)
      if (isError) streaks.set(target, (streaks.get(target) ?? 0) + 1)
      else if (!empty) streaks.delete(target)
      const key = keyOf(name, input)
      if (isError || empty) {
        const before = failures.get(key)
        failures.set(key, { count: (before?.count ?? 0) + 1, empty: !isError && (before?.empty ?? true) })
      } else failures.delete(key)
    },
  }
}
