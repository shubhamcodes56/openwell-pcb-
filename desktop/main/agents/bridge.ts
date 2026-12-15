import { randomBytes } from "node:crypto"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import type { AgentToolResult, AgentToolSpec } from "../../../src/ai/agents"
import { allowedRequest } from "../mcpServer"

// How an agent the app runs reaches Sakura's tools: an MCP server on this computer only, apart from
// the one users connect assistants to by hand (which can be turned off and works on any project by
// its id). Each agent session has an address of its own, `/s/<secret>`, given to the agent when it
// starts and to nothing else: its calls go to the window the user asked in, and run there on the
// open project, as Sakura's do. Streamable HTTP, stateless, JSON answers.

export const BRIDGE_SERVER = "cherry-blossom"

/** One agent session's tools, while it is open. */
export interface BridgeSession {
  tools(): AgentToolSpec[]
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<AgentToolResult>
}

const refuse = (res: http.ServerResponse, status: number, message: string) => {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }))
}

const INSTRUCTIONS =
  "These tools read and change the project the user has open in Cherry Blossom, a schematic and PCB editor: every call is applied there at once and shows live. They are the only way to the project."

export class AgentBridge {
  private server: http.Server | null = null
  private port = 0
  private sessions = new Map<string, BridgeSession>()

  /** Open an address for a session: the agent's MCP server URL. Closing it refuses the session's calls from then on. */
  async open(session: BridgeSession): Promise<{ url: string; close(): void }> {
    const port = await this.start()
    const secret = randomBytes(24).toString("base64url")
    this.sessions.set(secret, session)
    return { url: `http://127.0.0.1:${port}/s/${secret}`, close: () => void this.sessions.delete(secret) }
  }

  close() {
    this.sessions.clear()
    this.server?.closeAllConnections()
    this.server?.close()
    this.server = null
  }

  private start(): Promise<number> {
    if (this.server) return Promise.resolve(this.port)
    const server = http.createServer((req, res) => this.handle(req, res))
    // A tool call (routing a big board) can take minutes; the request itself is small.
    server.requestTimeout = 0
    server.headersTimeout = 30_000
    this.server = server
    return new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        this.port = (server.address() as AddressInfo).port
        resolve(this.port)
      })
    })
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse) {
    if (!allowedRequest(req.headers, this.port)) return refuse(res, 403, "Not allowed.")
    const match = /^\/s\/([\w-]+)$/.exec((req.url ?? "").split("?")[0])
    const session = match ? this.sessions.get(match[1]) : undefined
    if (!session) return refuse(res, 404, "This session has ended.")
    if (req.method !== "POST") {
      res.setHeader("allow", "POST")
      return refuse(res, 405, "Method not allowed.")
    }
    const server = new Server({ name: BRIDGE_SERVER, title: "Cherry Blossom", version: "1.0.0" }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: session.tools().map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    }))
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const result = await session.call(request.params.name, request.params.arguments ?? {}, extra.signal)
      return {
        content: result.content.map((c) => (c.type === "text" ? { type: "text" as const, text: c.text } : { type: "image" as const, data: c.base64, mimeType: c.mediaType })),
        ...(result.isError && { isError: true }),
      }
    })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on("close", () => {
      void transport.close()
      void server.close()
    })
    server
      .connect(transport)
      .then(() => transport.handleRequest(req, res))
      .catch((error: unknown) => {
        console.error("Agent MCP request failed", error)
        if (!res.headersSent) refuse(res, 500, "Internal error.")
      })
  }
}
