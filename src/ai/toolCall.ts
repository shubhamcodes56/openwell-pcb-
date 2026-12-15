import { copilotVersions } from "../store/historyActions"
import { editingPaused, editingResumes, useProjectStore } from "../store/projectStore"
import { useUi } from "../store/uiStore"
import type { Project } from "../model/types"
import { supplierParts } from "./supplierParts"
import { webSource } from "./webSource"
import type { ToolContext, ToolOutcome } from "./toolKit"
import type { LookBudget } from "./vision/limits"

// What a call to one of Sakura's tools needs in the editor, whoever makes it: Sakura's own loop on
// managed AI (`copilot.ts`) or an agent of the user's own (`agentRun.ts`). The context the tools
// reach the editor through, and the commit of what a call changed onto the open project, as one of
// Sakura's undo steps.

/**
 * How long a change refused because editing is paused (`editingPaused`) waits for it to resume before Sakura gives up. Most
 * pauses are over by then (the session back, the connection back), and the change lands as if nothing happened.
 */
export const PAUSE_WAIT_MS = 120_000
/** What a change refused because editing stayed paused tells the model: trying again is refused the same way. */
export const PAUSED_RESULT =
  "Editing is paused because the user's latest changes haven't reached storage yet (offline, or the server isn't answering), so this change was not applied. Don't call more tools: tell the user to ask again once the strip under the top bar is gone."

export interface EditorToolRequest {
  projectId: string
  /** The project as it was when the user sent the request. */
  start: Project
  signal?: AbortSignal
  looks: LookBudget
}

/** The editor as Sakura's tools reach it, for one request on the open project. */
export function editorToolContext({ projectId, start, signal, looks }: EditorToolRequest): ToolContext {
  return {
    parts: supplierParts(),
    web: webSource(),
    // Reading a model file needs three.js, loaded only when Sakura first fetches one.
    addModelFile: (file, footprint, signal) => import("../editor/three/files/addModelFile").then((m) => m.addModelFile(file, footprint, signal)),
    signal,
    looks,
    selection: () => useUi.getState().selection,
    start,
    sheet: { shown: () => useUi.getState().sheet, show: (path) => useUi.getState().setSheet(path) },
    versions: copilotVersions(projectId),
    undo: (steps) => useProjectStore.getState().undoOwn("sakura", steps),
  }
}

/**
 * Commit what a call changed, as one of Sakura's undo steps, onto the project it was made to: a newer edit is never
 * overwritten. A change refused because editing is paused waits for it to resume and is made as meant. True when the
 * change landed; when it didn't, the outcome says why (its result, summary and error flag are rewritten).
 */
export async function commitOutcome(outcome: ToolOutcome & { base: Project | null }, signal?: AbortSignal): Promise<boolean> {
  const base = outcome.base
  // Marked as Sakura's, so its `undo` may take it back.
  const apply = () => useProjectStore.getState().commit((p) => (p === base ? outcome.project : p), { by: "sakura", label: outcome.summary })
  apply()
  // Refused with the project as it was: editing is paused, or was a moment ago. Wait for it, then make the change as meant.
  if (useProjectStore.getState().project === base && (await editingResumes(PAUSE_WAIT_MS, signal))) apply()
  if (useProjectStore.getState().project === outcome.project) return true
  // Refused, not overtaken: calling again would be refused the same way until the edits already made land.
  const paused = editingPaused(useProjectStore.getState())
  outcome.result = paused ? `Error: ${PAUSED_RESULT}` : "Error: The project changed while this ran, so the change was not applied. Call the tool again."
  outcome.summary = paused ? "Not applied: editing is paused" : "Not applied: the project changed meanwhile"
  outcome.isError = true
  return false
}
