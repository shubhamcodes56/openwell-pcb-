import { mkdirSync, readFileSync } from "node:fs"
import { mkdir, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import type { AgentEvent, AgentInfo, AgentModel, AgentRequest, AgentToolResult } from "../../../src/ai/agents"
import { acpAgents } from "./acp"
import { AgentBridge } from "./bridge"
import { claudeCode } from "./claudeCode"
import { codex } from "./codex"
import { agentEnv, findCommand } from "./env"
import type { AgentDriver } from "./types"

// The agents the app runs for the editor's chat panel: which are on this computer, and one request
// to one of them at a time per window's turn. A request's tool calls come back to the window that
// asked (`io.callTool`) and run there; its events go back the same way. Each chat keeps its own
// session with each agent (`sessions.json`), so a chat carries on where it was, and forgetting a
// chat forgets them. An agent that names its models only in a session (the Agent Client
// Protocol's) has them kept from its last one (`models.json`), for the picker.

export const DRIVERS: AgentDriver[] = [claudeCode, codex, ...acpAgents]

export interface TurnIo {
  emit(event: AgentEvent): void
  callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<AgentToolResult>
}

type Sessions = Record<string, Record<string, string>>

/** A chat id as a folder name. */
const folder = (chat: string) => chat.replace(/[^\w-]/g, "_").slice(0, 100) || "chat"

/** The request as the page sent it, or why it can't run. */
export function checkRequest(value: unknown): AgentRequest | string {
  const r = value as Partial<AgentRequest> | null
  if (!r || typeof r !== "object") return "No request."
  if (typeof r.agent !== "string" || !DRIVERS.some((d) => d.id === r.agent)) return "Unknown agent."
  if (typeof r.chat !== "string" || !r.chat) return "No chat."
  if (r.model !== undefined && typeof r.model !== "string") return "Bad model."
  if (r.effort !== undefined && typeof r.effort !== "string") return "Bad effort."
  if (r.fast !== undefined && typeof r.fast !== "boolean") return "Bad fast mode."
  if (typeof r.instructions !== "string") return "No instructions."
  if (!Array.isArray(r.content) || !r.content.every((c) => (c?.type === "text" && typeof c.text === "string") || (c?.type === "image" && typeof c.base64 === "string" && (c.mediaType === "image/png" || c.mediaType === "image/jpeg"))))
    return "Bad message."
  if (!Array.isArray(r.tools) || !r.tools.every((t) => typeof t?.name === "string" && typeof t.description === "string" && t.inputSchema?.type === "object")) return "Bad tools."
  return r as AgentRequest
}

export class AgentManager {
  private bridge = new AgentBridge()
  private agents: AgentInfo[] | null = null
  /** The agents as detected, before the models their sessions named are added. */
  private detected: AgentInfo[] | null = null
  private detecting: Promise<AgentInfo[]> | null = null
  private listeners = new Set<(agents: AgentInfo[]) => void>()
  private turns = new Map<string, AbortController>()
  private sessions: Sessions
  /** Models agents reported in their sessions, by agent. */
  private learned: Record<string, AgentModel[]>
  private saving = Promise.resolve()
  private readonly root: string

  constructor(private readonly options: { userData: string; appVersion: string; stdioScript: string; electron: string }) {
    this.root = path.join(options.userData, "agents")
    mkdirSync(this.workspace, { recursive: true })
    this.sessions = this.readJson<Sessions>("sessions.json")
    this.learned = this.readJson<Record<string, AgentModel[]>>("models.json")
  }

  /** An empty folder of the app's own that agents work in: the project lives in the editor. */
  private get workspace() {
    return path.join(this.root, "workspace")
  }

  private readJson<T extends object>(name: string): T {
    try {
      const value = JSON.parse(readFileSync(path.join(this.root, name), "utf8")) as unknown
      return value && typeof value === "object" && !Array.isArray(value) ? (value as T) : ({} as T)
    } catch {
      return {} as T
    }
  }

  private saveJson(name: string, value: unknown) {
    const text = JSON.stringify(value)
    const file = path.join(this.root, name)
    this.saving = this.saving
      .then(async () => {
        await writeFile(`${file}.tmp`, text)
        await rename(`${file}.tmp`, file)
      })
      .catch((error: unknown) => console.error(`Couldn't save the agents' ${name}`, error))
  }

  private saveSessions() {
    this.saveJson("sessions.json", this.sessions)
  }

  /** An agent's models as its last session named them, which the picker then lists. */
  private setModels(agent: string, models: AgentModel[]) {
    if (JSON.stringify(this.learned[agent]) === JSON.stringify(models)) return
    this.learned[agent] = models
    this.saveJson("models.json", this.learned)
    if (!this.detected) return
    this.agents = this.withLearned(this.detected)
    for (const listener of this.listeners) listener(this.agents)
  }

  /** The agents, with the models their sessions named for those that list none themselves. */
  private withLearned(agents: AgentInfo[]): AgentInfo[] {
    return agents.map((a) => {
      const learned = this.learned[a.id]
      return a.status === "ready" && !a.models.length && Array.isArray(learned) && learned.length ? { ...a, models: learned } : a
    })
  }

  private setSession(chat: string, agent: string, id: string | null) {
    const chatSessions = { ...this.sessions[chat] }
    if (id) chatSessions[agent] = id
    else delete chatSessions[agent]
    if (Object.keys(chatSessions).length) this.sessions[chat] = chatSessions
    else delete this.sessions[chat]
    this.saveSessions()
  }

  onChanged(listener: (agents: AgentInfo[]) => void): () => void {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  /** The agents on this computer, found once and again on `refresh`. Agents most people don't have are listed only when installed. */
  list(refresh = false): Promise<AgentInfo[]> {
    if (this.agents && !refresh) return Promise.resolve(this.agents)
    if (this.detecting && !refresh) return this.detecting
    const detecting = (async () => {
      const env = await agentEnv(refresh)
      const found = await Promise.all(
        DRIVERS.map((driver) =>
          driver.detect(findCommand(driver.command, env), env, this.workspace).catch((error: unknown): AgentInfo => ({ id: driver.id, name: driver.name, status: "error", detail: String((error as Error)?.message ?? error), models: [] })),
        ),
      )
      return found.filter((info, i) => !(DRIVERS[i].optional && info.status === "missing"))
    })()
    const listed = detecting.then((agents) => this.withLearned(agents))
    this.detecting = listed
    void detecting.then((agents) => {
      if (this.detecting !== listed) return
      this.detecting = null
      this.detected = agents
      this.agents = this.withLearned(agents)
      for (const listener of this.listeners) listener(this.agents)
    })
    return listed
  }

  /** One request, until the agent is done, fails or is stopped. Never throws: failures are `error` events. */
  async run(turn: string, value: unknown, io: TurnIo): Promise<void> {
    const request = checkRequest(value)
    if (typeof request === "string") return io.emit({ type: "error", message: request })
    const driver = DRIVERS.find((d) => d.id === request.agent)!
    const controller = new AbortController()
    this.turns.get(turn)?.abort()
    this.turns.set(turn, controller)
    const { signal } = controller
    let closeBridge = () => {}
    try {
      const env = await agentEnv()
      const command = findCommand(driver.command, env)
      if (!command) return io.emit({ type: "error", message: `${driver.name} isn't installed on this computer, or isn't on your PATH. Install it, then look again.` })
      const files = path.join(this.root, "chats", folder(request.chat), driver.id)
      await mkdir(files, { recursive: true })
      const opened = await this.bridge.open({
        tools: () => request.tools,
        call: (name, args, callSignal) => {
          // A call outlives neither the turn nor the agent's own wait for it.
          const both = AbortSignal.any([signal, callSignal])
          return io.callTool(name, args, both)
        },
      })
      closeBridge = opened.close
      await driver.run({
        request,
        command,
        env,
        cwd: this.workspace,
        files,
        mcpUrl: opened.url,
        mcpStdio: { command: this.options.electron, args: [this.options.stdioScript], env: { ELECTRON_RUN_AS_NODE: "1", CB_AGENT_MCP_URL: opened.url } },
        session: this.sessions[request.chat]?.[driver.id] ?? null,
        setSession: (id) => this.setSession(request.chat, driver.id, id),
        setModels: (models) => this.setModels(driver.id, models),
        signal,
        emit: (event) => {
          if (!signal.aborted || event.type === "tool_end") io.emit(event)
        },
        appVersion: this.options.appVersion,
      })
    } catch (error) {
      if (!signal.aborted) io.emit({ type: "error", message: `${driver.name}: ${(error as Error)?.message ?? String(error)}` })
    } finally {
      closeBridge()
      if (this.turns.get(turn) === controller) this.turns.delete(turn)
    }
  }

  stop(turn: string) {
    this.turns.get(turn)?.abort()
  }

  /** A chat was deleted: its sessions with the agents and its files go. */
  forget(chat: string) {
    if (typeof chat !== "string" || !chat) return
    if (this.sessions[chat]) {
      delete this.sessions[chat]
      this.saveSessions()
    }
    void rm(path.join(this.root, "chats", folder(chat)), { recursive: true, force: true })
  }

  close() {
    for (const controller of this.turns.values()) controller.abort()
    this.turns.clear()
    for (const driver of DRIVERS) driver.close?.()
    this.bridge.close()
  }
}
