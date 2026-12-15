import { acquireBoard, wholeBoardAction } from "../store/boardLease"
import { projectStorage, useProjectStore } from "../store/projectStore"
import type { Project } from "../model/types"
import { uid } from "../lib/id"
import { agentSource, type AgentContent, type AgentToolResult, type AgentToolSpec } from "./agents"
import { ATTACHMENTS_HEADER, attachedOnlyPrompt, type Attachment } from "./attachments"
import type { CopilotEvent } from "./copilot"
import { DESIGN_GUIDE, designNotes, EDITOR_GUIDE, LOOKING_GUIDE } from "./designGuide"
import { LOOK_LIMIT_SUMMARY } from "./lookTool"
import { createRepeatGuard } from "./repeatGuard"
import { supplierParts } from "./supplierParts"
import { commitOutcome, editorToolContext } from "./toolCall"
import { executeTool, TOOL_SPECS } from "./tools"
import { newLookBudget } from "./vision/limits"
import { webSource } from "./webSource"
import { WEB_TOOL_NAMES } from "./webTools"

// A request to an agent of the user's own (`agents.ts`): the agent runs the conversation on the
// user's computer, with its own model and subscription, and calls Sakura's tools, which run here as
// they do for Sakura (`copilot.ts`): on the open project, each change one of Sakura's undo steps
// (so `undo` and the user's Undo take it back), under the board lease for whole-board work. What
// the agent says and does lands in the panel as Sakura's would,
// through the same events.

/** Tools that need the supplier lookups, which only the hosted app has. */
const SUPPLIER_TOOLS = new Set(["find_part", "get_part_data", "verify_parts", "read_datasheet"])
/** Tools that need the project's version history, which not every host keeps. */
const VERSION_TOOLS = new Set(["save_version", "list_versions", "restore_version"])

/** Sakura's tools that work on this host: the agent is never offered one that can only say it isn't available here. */
export function agentTools(): AgentToolSpec[] {
  const web = !!webSource()
  const parts = !!supplierParts()
  const versions = !!projectStorage()?.history
  return TOOL_SPECS.filter((t) => (web || !WEB_TOOL_NAMES.has(t.name)) && (parts || !SUPPLIER_TOOLS.has(t.name)) && (versions || !VERSION_TOOLS.has(t.name))).map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.input_schema,
  }))
}

const AGENT_PROMPT = `You are working inside Cherry Blossom, a schematic and PCB editor, in its AI panel (where its own copilot, Sakura, works), on the project the user has open. You reach that project only through the Cherry Blossom tools (cherry-blossom), which are Sakura's: every call is applied to the open project at once and shows live in the editor, the user can undo it, and undo takes back your own last changes. The project is not a file for you to find: don't use shell, file or code tools on it, and don't write scripts to make a design. Use your own web tools, when you have them, for datasheets, pinouts and references.

${DESIGN_GUIDE}

${LOOKING_GUIDE}

${EDITOR_GUIDE}

Replies are shown in a narrow side panel: keep them short and concrete. Say what you changed and any assumptions, as a sentence or two or a short list. No preamble. When the user listed several things to do, end with each one marked done or not done, and why not. When they asked for an outcome (a routed board, a clean check, a board to send to the fab), take the steps it plainly needs yourself, such as routing again after a move and then run_checks, rather than ending on "Do you want me to...?"; ask only before what they would want a say in.`

const NO_SUPPLIER_NOTE =
  "This editor has no supplier lookup or parts database: find_part, get_part_data, read_datasheet and verify_parts aren't available, and create_part can't take lcsc or database_id. Make a chip, regulator or module with create_part, its pins and footprint from the maker's datasheet (read it with your own web tools when you have them), and say in your reply that the part is unverified so the user checks it."

/** What the agent is told about working here, for a project: the design guide, the editor, and what this design and this host need beyond them. */
export function agentInstructions(project: Project): string {
  const notes = [...designNotes(project), ...(supplierParts() ? [] : [NO_SUPPLIER_NOTE])]
  return [AGENT_PROMPT, ...notes].join("\n\n")
}

/** The user's message as the agent gets it: the text and what they attached. */
function messageContent(prompt: string, attachments: Attachment[]): AgentContent[] {
  const content: AgentContent[] = []
  content.push({ type: "text", text: prompt.trim() ? prompt : attachedOnlyPrompt(attachments.length) })
  if (attachments.length) content.push({ type: "text", text: ATTACHMENTS_HEADER })
  for (const a of attachments) {
    const title = `${a.name}${a.note ? ` (${a.note})` : ""}`
    if (a.image) {
      content.push({ type: "text", text: `Picture: ${title}` })
      content.push({ type: "image", mediaType: a.image.mediaType, base64: a.image.base64 })
    } else if (a.text !== undefined) {
      // File text must not be able to close its own block.
      const body = a.text.replace(/\[(file text (begins|ends))/gi, "($1")
      content.push({ type: "text", text: `[file text begins: ${title}]\n${body}\n[file text ends]` })
    }
  }
  return content
}

export interface AgentRunOptions {
  /** The agent's id (`AgentInfo.id`). */
  agent: string
  model?: string
  effort?: string
  fast?: boolean
  signal: AbortSignal
  onEvent: (e: CopilotEvent) => void
  /** The chat the request belongs to: the agent carries on its session for it. */
  chat: string
  attachments?: Attachment[]
}

/** An agent's own tool by the name of Sakura's that does the same, for the panel's icons and the activity shown to others: its web search and page reads. */
const nativeName = (name: string) => (/search/i.test(name) ? "web_search" : /fetch|web|url/i.test(name) ? "read_web_page" : name)

const errorResult = (text: string): AgentToolResult => ({ content: [{ type: "text", text: `Error: ${text}` }], isError: true })

/** Send one message to an agent and let it work until it is done, fails or is stopped. */
export async function runAgent(prompt: string, { agent, model, effort, fast, signal, onEvent, chat, attachments = [] }: AgentRunOptions): Promise<void> {
  const finish = (stopReason: string | null) => onEvent({ type: "done", stopReason })
  const source = agentSource()
  const project = useProjectStore.getState().project
  if (!project) {
    onEvent({ type: "error", message: "Open a project first." })
    return finish(null)
  }
  if (!source) {
    onEvent({ type: "error", message: "No agent is connected here." })
    return finish(null)
  }
  const projectId = project.id
  const tools = agentTools()
  const offered = new Set(tools.map((t) => t.name))
  const looks = newLookBudget()
  const repeats = createRepeatGuard()
  // One call at a time, in the order the agent made them: each change is made to the project the one before left.
  let queue: Promise<unknown> = Promise.resolve()

  const run = async (name: string, input: unknown, callSignal: AbortSignal): Promise<AgentToolResult> => {
    // Unique across requests and page loads: the chat's tool lines are found by id, its stored ones too.
    const id = uid("agent-call-")
    onEvent({ type: "tool_start", id, name, input })
    const refuse = (reason: string, summary = reason) => {
      onEvent({ type: "tool_end", id, name, summary, isError: true, changed: false })
      return errorResult(reason)
    }
    const current = useProjectStore.getState().project
    if (signal.aborted || callSignal.aborted) return refuse("Stopped by the user before this ran.")
    if (!current || current.id !== projectId) return refuse("The project was closed, so this change was not applied.")
    if (!offered.has(name)) return refuse(`There is no tool ${name} here.`)
    const repeated = repeats.refusal(name, input)
    if (repeated) return refuse(repeated)
    // A tool that rewrites much of the board or sheet takes the board lease first, as Sakura's do.
    const boardAction = wholeBoardAction(name, input)
    const lease = boardAction ? await acquireBoard(boardAction, true) : null
    if (lease && !lease.ok) return refuse(lease.message, lease.message.split(". ")[0] + ".")
    try {
      const latest = () => {
        const p = useProjectStore.getState().project
        return p && p.id === projectId ? p : null
      }
      const context = editorToolContext({ projectId, start: project, signal: callSignal, looks })
      const outcome = await executeTool(current, latest, name, input, context)
      if (!(name === "look" && outcome.summary === LOOK_LIMIT_SUMMARY)) repeats.record(name, input, outcome.isError, outcome.empty === true)
      const changed = outcome.base !== null && outcome.project !== outcome.base && (await commitOutcome(outcome, callSignal))
      onEvent({ type: "tool_end", id, name, summary: outcome.summary, isError: outcome.isError, changed: changed || (outcome.applied === true && !outcome.isError) })
      const pictures = outcome.isError ? [] : (outcome.images ?? [])
      return {
        content: [{ type: "text", text: outcome.result }, ...pictures.map((p): AgentContent => ({ type: "image", mediaType: p.mediaType, base64: p.base64 }))],
        isError: outcome.isError,
      }
    } finally {
      if (lease?.ok) lease.release()
    }
  }

  const callTool = (name: string, input: unknown, callSignal: AbortSignal): Promise<AgentToolResult> => {
    const next = queue.then(() => run(name, input, callSignal))
    queue = next.catch(() => {})
    return next.catch((e: unknown) => errorResult(e instanceof Error ? e.message : String(e)))
  }

  let stopReason: string | null = null
  try {
    await source.run(
      { agent, ...(model && { model }), ...(effort && { effort }), ...(fast !== undefined && { fast }), chat, content: messageContent(prompt, attachments), instructions: agentInstructions(project), tools },
      {
        signal,
        callTool,
        onEvent: (e) => {
          if (e.type === "text") onEvent({ type: "text", delta: e.delta })
          else if (e.type === "tool_start") onEvent({ type: "tool_start", id: e.id, name: nativeName(e.name), input: {}, label: e.label })
          else if (e.type === "tool_end") onEvent({ type: "tool_end", id: e.id, name: "", summary: e.summary, isError: e.isError, changed: false })
          else onEvent({ type: "error", message: e.message })
        },
      },
    )
    if (signal.aborted) stopReason = "aborted"
  } catch (e) {
    if (signal.aborted) stopReason = "aborted"
    else onEvent({ type: "error", message: e instanceof Error ? e.message : String(e) })
  }
  // A call still queued when the agent stopped answers nothing more to the panel.
  await queue
  finish(stopReason)
}
