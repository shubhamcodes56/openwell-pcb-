import type { AgentInfo, AgentModel } from "../../../src/ai/agents"
import { BRIDGE_SERVER } from "./bridge"
import { RpcError, rpcPeer, within, type RpcPeer } from "./jsonRpc"
import { ask, endCommand, startCommand } from "./process"
import { firstLine, lastLines, missing, namedEfforts, type AgentDriver, type AgentRun } from "./types"

// Codex, the user's own `codex`, on their ChatGPT plan or API key, through its app server
// (`codex app-server`, JSON-RPC over stdio, what OpenAI's own apps and T3 Code drive). One server
// a request, carrying the chat's thread on with `thread/resume`. The thread gets Sakura's tools as
// an MCP server whose calls need no approval, Codex's web search, and nothing else: no shell, no
// file edits, no apps, plugins, hooks or the user's own MCP servers, which are made for coding.

/** Codex's own features a design chat doesn't use: its tools that reach the computer, and what loads the user's coding setup. */
const OFF = ["shell_tool", "apps", "plugins", "hooks", "browser_use", "in_app_browser", "computer_use", "image_generation", "multi_agent", "multi_agent_v2", "memories"]

const CLIENT = { name: "cherry_blossom", title: "Cherry Blossom" }
const START_MS = 30_000

interface ThreadItem {
  type: string
  id: string
  text?: string
  phase?: string | null
  server?: string
  tool?: string
  status?: string
  query?: string
  command?: string
  error?: { message?: string } | null
}

interface TurnError {
  message: string
  additionalDetails?: string | null
}

/** A model as Codex's `model/list` gives it. */
interface Model {
  id: string
  displayName?: string
  description?: string
  hidden?: boolean
  isDefault?: boolean
  defaultReasoningEffort?: string
  supportedReasoningEfforts?: { reasoningEffort: string; description?: string }[]
  serviceTiers?: { id: string; name?: string; description?: string }[]
}

/** The service tier that is Codex's fast mode, and the one that is its standard speed. */
const FAST_TIER = "fast"
const STANDARD_TIER = "default"

/** Start a Codex app server and say hello: its peer, ready for requests. */
async function openServer(command: string, env: NodeJS.ProcessEnv, cwd: string, version: string) {
  const child = startCommand(command, ["app-server"], { cwd, env })
  let stderr = ""
  child.stderr.on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-4000)))
  const peer = rpcPeer(child, { jsonrpc: false })
  const exited = new Promise<never>((_, reject) => {
    child.on("error", (error) => reject(error))
    child.on("close", (code) => reject(new Error(lastLines(stderr) || `Codex's app server stopped (exit ${code}).`)))
  })
  exited.catch(() => {})
  await within(Promise.race([peer.request("initialize", { clientInfo: { ...CLIENT, version }, capabilities: { experimentalApi: true } }), exited]), START_MS, "Starting Codex")
  peer.notify("initialized")
  return { child, peer, stderr: () => stderr, exited }
}

/** Codex's models for this account: the default first, hidden ones left out, with their efforts and fast tier. */
async function listModels(peer: RpcPeer): Promise<AgentModel[]> {
  const models: Model[] = []
  let cursor: string | null = null
  for (let page = 0; page < 5; page++) {
    const answer: { data: Model[]; nextCursor: string | null } = await peer.request("model/list", cursor ? { cursor } : {})
    models.push(...answer.data)
    cursor = answer.nextCursor
    if (!cursor) break
  }
  return models
    .filter((m) => typeof m.id === "string" && m.id && !m.hidden)
    .sort((a, b) => Number(!!b.isDefault) - Number(!!a.isDefault))
    .map(codexModel)
}

export function codexModel(m: Model): AgentModel {
  const efforts = (m.supportedReasoningEfforts ?? []).filter((e) => typeof e?.reasoningEffort === "string" && e.reasoningEffort)
  const fast = (m.serviceTiers ?? []).find((t) => t?.id === FAST_TIER)
  return {
    id: m.id,
    name: m.displayName || m.id,
    ...(m.description && { description: m.description }),
    ...(/legacy/i.test(m.description ?? "") && { legacy: true }),
    ...(efforts.length && { efforts: namedEfforts(efforts.map((e) => ({ id: e.reasoningEffort, description: e.description }))) }),
    ...(efforts.length && m.defaultReasoningEffort && { defaultEffort: m.defaultReasoningEffort }),
    ...(fast && { fast: fast.description?.trim() || "Faster answers from the same model, using more of your plan." }),
  }
}

/** The thread's settings, the same on a new thread and one carried on. */
function threadSettings(run: AgentRun, others: string[]) {
  const config: Record<string, unknown> = { [`mcp_servers.${BRIDGE_SERVER}`]: { url: run.mcpUrl, default_tools_approval_mode: "approve", tool_timeout_sec: 3_900, startup_timeout_sec: 30 }, web_search: "live" }
  for (const feature of OFF) config[`features.${feature}`] = false
  for (const name of others) config[`mcp_servers.${name}.enabled`] = false
  return {
    cwd: run.cwd,
    approvalPolicy: "never",
    sandbox: "read-only",
    config,
    developerInstructions: run.request.instructions,
    ...(run.request.model && { model: run.request.model }),
  }
}

/** What a turn's error says, for the user. */
function turnMessage(error: TurnError | null | undefined): string {
  const said = [error?.message, error?.additionalDetails].filter(Boolean).join(" ")
  if (/log ?in|sign ?in|unauthori[sz]ed|401/i.test(said)) return `Codex isn't signed in: ${said} Open a terminal, run \`codex login\`, then try again.`
  return said ? `Codex: ${said}` : "Codex stopped with an error."
}

/** What one of Codex's own items is doing, for the transcript; null for what isn't shown. */
function itemLabel(item: ThreadItem): [running: string, done: string] | null {
  if (item.type === "webSearch") return item.query ? [`Searching the web for "${item.query}"`, `Searched the web for "${item.query}"`] : ["Searching the web", "Searched the web"]
  if (item.type === "mcpToolCall" && item.server !== BRIDGE_SERVER) return [`Using ${item.server}: ${item.tool}`, `Used ${item.server}: ${item.tool}`]
  if (item.type === "commandExecution") return ["Running a command", "Ran a command"]
  if (item.type === "fileChange") return ["Changing files", "Changed files"]
  return null
}

export const codex: AgentDriver = {
  id: "codex",
  name: "Codex",
  command: "codex",
  installUrl: "https://developers.openai.com/codex/cli",
  installCommand: "npm install -g @openai/codex",

  async detect(command, env, cwd): Promise<AgentInfo> {
    if (!command) return missing(this)
    const version = await ask(command, ["--version"], env, cwd)
    if (!version || version.code !== 0) return { id: this.id, name: this.name, status: "error", detail: `\`${command} --version\` failed. Reinstall Codex.`, models: [] }
    const detail = `Version ${firstLine(version.out).replace(/^codex-cli\s*/i, "")}`
    let server: Awaited<ReturnType<typeof openServer>> | null = null
    try {
      server = await openServer(command, env, cwd, "detect")
      const account: { account: unknown; requiresOpenaiAuth: boolean } = await within(server.peer.request("account/read", {}), 15_000, "Reading Codex's account")
      if (!account.account && account.requiresOpenaiAuth) return { id: this.id, name: this.name, status: "signed_out", detail: "Open a terminal, run `codex login` and sign in with your ChatGPT account, then look again.", models: [] }
      const models = await within(listModels(server.peer), 15_000, "Listing Codex's models").catch(() => [])
      return { id: this.id, name: this.name, status: "ready", detail, models, customModels: "A model's id, such as gpt-5.5" }
    } catch (error) {
      return { id: this.id, name: this.name, status: "error", detail: `Codex's app server didn't start: ${(error as Error).message}`, models: [] }
    } finally {
      if (server) endCommand(server.child, 500)
    }
  },

  async run(run: AgentRun) {
    const { signal } = run
    if (signal.aborted) return
    let server: Awaited<ReturnType<typeof openServer>>
    try {
      server = await openServer(run.command, run.env, run.cwd, run.appVersion)
    } catch (error) {
      run.emit({ type: "error", message: `Codex didn't start: ${(error as Error).message}` })
      return
    }
    const { child, peer } = server
    let threadId: string | null = null
    let turnId: string | null = null
    let reported = false
    /** The request is over: the server ending now is the app's doing. */
    let over = false
    /** Agent messages of the turn so far: the next starts a new paragraph. */
    let messages = 0
    const shown = new Map<string, string>()
    let finish!: () => void
    const finished = new Promise<void>((resolve) => (finish = resolve))

    const report = (message: string) => {
      if (reported || signal.aborted) return
      reported = true
      run.emit({ type: "error", message })
    }

    peer.onRequest((method, params: { serverName?: string }) => {
      // Sakura's tools need no approval (`default_tools_approval_mode`); one that asks anyway is ours to allow.
      if (method === "mcpServer/elicitation/request") return params.serverName === BRIDGE_SERVER ? { action: "accept", content: {}, _meta: null } : { action: "decline", content: null, _meta: null }
      if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") return { decision: "decline" }
      if (method === "execCommandApproval" || method === "applyPatchApproval") return { decision: "denied" }
      if (method === "item/tool/requestUserInput") return { answers: {} }
      throw new RpcError(`Cherry Blossom doesn't answer ${method}.`, -32601)
    })

    peer.onNotification((method, params: any) => {
      if (params?.threadId && threadId && params.threadId !== threadId) return
      switch (method) {
        case "item/agentMessage/delta":
          if (params.delta) run.emit({ type: "text", delta: params.delta })
          break
        case "item/started": {
          const item = params.item as ThreadItem
          if (item.type === "agentMessage") {
            if (messages++ > 0) run.emit({ type: "text", delta: "\n\n" })
            break
          }
          const label = itemLabel(item)
          if (!label) break
          shown.set(item.id, label[1])
          run.emit({ type: "tool_start", id: item.id, name: item.type === "mcpToolCall" ? `${item.server}.${item.tool}` : item.type, label: label[0] })
          break
        }
        case "item/completed": {
          const item = params.item as ThreadItem
          const done = shown.get(item.id)
          if (!done) break
          shown.delete(item.id)
          const failed = item.status === "failed" || item.status === "declined" || !!item.error
          run.emit({ type: "tool_end", id: item.id, summary: failed ? `${done}: failed` : done, isError: failed })
          break
        }
        case "error":
          if (!params.willRetry) report(turnMessage(params.error))
          break
        case "turn/completed": {
          if (turnId && params.turn?.id !== turnId) break
          if (params.turn?.status === "failed") report(turnMessage(params.turn.error))
          finish()
          break
        }
      }
    })

    const stop = () => {
      if (threadId && turnId) peer.request("turn/interrupt", { threadId, turnId }).catch(() => {})
      // A turn that doesn't end when asked is ended with its server.
      setTimeout(() => {
        finish()
        endCommand(child)
      }, 3_000).unref()
    }
    signal.addEventListener("abort", stop, { once: true })
    server.exited.catch((error: Error) => {
      if (!over) report(`Codex stopped: ${error.message}`)
      finish()
    })

    try {
      // The user's own MCP servers are left out of the chat, by name.
      const config = await peer.request<{ config?: { mcp_servers?: Record<string, unknown> } }>("config/read", {}).catch(() => ({ config: undefined }))
      const others = Object.keys(config.config?.mcp_servers ?? {}).filter((name) => name !== BRIDGE_SERVER)
      const settings = threadSettings(run, others)
      if (run.session) {
        try {
          const resumed: { thread: { id: string } } = await within(peer.request("thread/resume", { threadId: run.session, ...settings }), START_MS, "Opening the chat's thread")
          threadId = resumed.thread.id
        } catch {
          // A thread Codex no longer has: the chat starts a new one.
          run.setSession(null)
        }
      }
      if (!threadId) {
        const started: { thread: { id: string } } = await within(peer.request("thread/start", settings), START_MS, "Starting a thread")
        threadId = started.thread.id
        run.setSession(threadId)
      }
      if (signal.aborted) return
      const input = run.request.content.map((c) => (c.type === "text" ? { type: "text", text: c.text, text_elements: [] } : { type: "image", url: `data:${c.mediaType};base64,${c.base64}` }))
      const { model, effort, fast } = run.request
      const turn: { turn: { id: string } } = await peer.request("turn/start", {
        threadId,
        input,
        ...(model && { model }),
        ...(effort && { effort }),
        // For this turn alone, so a thread carried on keeps the speed the picker says now.
        ...(fast !== undefined && { serviceTierForTurn: fast ? FAST_TIER : STANDARD_TIER }),
      })
      turnId = turn.turn.id
      if (signal.aborted) stop()
      await finished
    } catch (error) {
      if (!signal.aborted) report(`Codex: ${(error as Error).message}`)
    } finally {
      over = true
      signal.removeEventListener("abort", stop)
      for (const [id, done] of shown) run.emit({ type: "tool_end", id, summary: `${done}: stopped`, isError: true })
      endCommand(child, 1_000)
    }
  },
}
