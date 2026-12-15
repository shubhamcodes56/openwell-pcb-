import type { JsonSchema, ToolOutcome, ToolSpec } from "./toolKit"

/**
 * Tools that take many of their calls in one: `connect` a list of connections, `add_component` a list of parts, and so on, each run in
 * turn on the project the one before left, as that many calls would be. Production's MCP analytics (November 2026) had 90% of `connect`
 * calls and 88% of `add_component` calls in runs of five or more of the same tool (a schematic of 24 parts took 24 calls and 22 more to
 * wire), which is a model round-trip each, the minute's call limit reached, and the project read and written once a call; assistants
 * reached for the list themselves (`connections`, `components`, `refs`) and were told those were no fields.
 */
export interface Batch {
  /** The field that lists the calls. */
  field: string
  /** A list item that is a plain string stands for this field of one call (remove_component's `refs`). */
  scalar?: string
  /** The list's description. */
  describe: string
  /** What the tool's description adds about the list. */
  sentence: string
}

/** The most calls one list takes: more is a call of its own, so one answer stays readable. */
export const MAX_BATCH = 60

/** The tool as listed, with the list beside its own fields; its own required fields are checked call by call instead. */
export function withBatch(spec: ToolSpec, batch: Batch): ToolSpec {
  const own = spec.input_schema
  const items: JsonSchema = batch.scalar ? { type: "string" } : { type: "object", description: "One call's fields, as this tool takes them" }
  const { required: _required, ...rest } = own
  return {
    ...spec,
    description: `${spec.description} ${batch.sentence}`,
    input_schema: { ...rest, properties: { ...own.properties, [batch.field]: { type: "array", items, description: batch.describe } } },
  }
}

/** One call of a list, as the tool takes it: the fields given beside the list (a `sheet`, say) are every call's, unless the call gives its own. */
export function batchCall(input: Record<string, unknown>, batch: Batch, item: unknown): Record<string, unknown> {
  const { [batch.field]: _list, ...shared } = input
  if (batch.scalar && typeof item === "string") return { ...shared, [batch.scalar]: item }
  return item && typeof item === "object" && !Array.isArray(item) ? { ...shared, ...(item as Record<string, unknown>) } : { ...shared, __invalid: item }
}

/** What a list of calls answers: each call's answer in order, the change made by the ones that worked, an error only when none did. */
export function batchOutcome(start: Project, end: Project, results: { outcome: ToolOutcome; label: string }[]): ToolOutcome {
  const done = results.filter((r) => !r.outcome.isError).length
  const lines = results.map((r, i) => `${i + 1}. ${r.outcome.isError ? `Not done (${r.label}): ${r.outcome.result.replace(/^Error: /, "")}` : r.outcome.result}`)
  const head = done === results.length ? `All ${done} done.` : done === 0 ? `None of the ${results.length} was done.` : `${done} of ${results.length} done; the others changed nothing and are listed as not done.`
  const text = `${head}\n${lines.join("\n")}`
  // The transcript's line and the undo step's label: what was done, as one call's would say it, not a count alone.
  const said = results.filter((r) => !r.outcome.isError).map((r) => r.outcome.summary)
  const listed = said.length <= 3 ? said.join("; ") : `${said.slice(0, 2).join("; ")} and ${said.length - 2} more`
  const summary = !done ? `None of ${results.length} done` : done === results.length ? listed : `${listed} (${results.length - done} of ${results.length} not done)`
  const thrown = results.find((r) => r.outcome.thrown !== undefined)?.outcome.thrown
  const faults = thrown !== undefined ? { thrown } : {}
  if (!done) return { project: start, result: `Error: ${text}`, summary, isError: true, ...faults }
  return { project: end, result: text, summary, isError: false, ...faults, ...(results.some((r) => r.outcome.images?.length) && { images: results.flatMap((r) => r.outcome.images ?? []) }) }
}

type Project = ToolOutcome["project"]
