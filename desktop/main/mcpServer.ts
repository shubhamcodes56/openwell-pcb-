import http from "node:http"
import type { AddressInfo } from "node:net"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import type { McpToolResult } from "../mcp/calls"
import { INSTRUCTIONS, SERVER_NAME } from "../mcp/instructions"
import { MCP_TOOLS } from "../mcp/tools"

// The MCP server an assistant of the user's own connects to (Claude Code, Cursor, and Claude
// Desktop through the stdio bridge): Streamable HTTP, stateless, on this computer only. Each POST
// is answered on its own, as JSON. The tools run elsewhere (`call`): in the app, in its hidden
// tools window.
//
// It listens on 127.0.0.1 alone, and answers only requests addressed to it there and sent by no web
// page: a page in the user's browser can send a request to localhost, but not without an `Origin`,
// and a DNS-rebound one names another host.

export const MCP_PATH = "/mcp"

export interface McpServerOptions {
  /** The port to listen on; the next free one after it when it is taken. 0 for any. */
  port: number
  version: string
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<McpToolResult>
}

export interface RunningMcpServer {
  port: number
  url: string
  close(): Promise<void>
}

/** One MCP server for one request: stateless, as the transport asks. */
function mcpServer(options: McpServerOptions): Server {
  const server = new Server({ name: SERVER_NAME, title: "Cherry Blossom", version: options.version }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: MCP_TOOLS }))
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => options.call(request.params.name, request.params.arguments ?? {}, extra.signal))
  return server
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"])

/** A request this server answers: addressed to it on this computer, and not sent by a web page. */
export function allowedRequest(headers: http.IncomingHttpHeaders, port: number): boolean {
  if (headers.origin !== undefined) return false
  const host = headers.host ?? ""
  const at = host.lastIndexOf(":")
  return at > 0 && LOCAL_HOSTS.has(host.slice(0, at)) && host.slice(at + 1) === String(port)
}

function refuse(res: http.ServerResponse, status: number, message: string) {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }))
}

const listen = (server: http.Server, port: number) =>
  new Promise<number>((resolve, reject) => {
    const failed = (error: Error) => {
      server.off("listening", listening)
      reject(error)
    }
    const listening = () => {
      server.off("error", failed)
      resolve((server.address() as AddressInfo).port)
    }
    server.once("error", failed)
    server.once("listening", listening)
    server.listen(port, "127.0.0.1")
  })

export async function startMcpServer(options: McpServerOptions): Promise<RunningMcpServer> {
  let port = options.port
  const httpServer = http.createServer((req, res) => {
    if (!allowedRequest(req.headers, port)) return refuse(res, 403, "This server answers only assistants on this computer.")
    const path = (req.url ?? "").split("?")[0]
    if (path !== MCP_PATH) return refuse(res, 404, `Not found: the MCP server is at ${MCP_PATH}.`)
    // Stateless: no stream to open with GET, and no session to end with DELETE.
    if (req.method !== "POST") {
      res.setHeader("allow", "POST")
      return refuse(res, 405, "Method not allowed.")
    }
    const server = mcpServer(options)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on("close", () => {
      void transport.close()
      void server.close()
    })
    server
      .connect(transport)
      .then(() => transport.handleRequest(req, res))
      .catch((error: unknown) => {
        console.error("MCP request failed", error)
        if (!res.headersSent) refuse(res, 500, "Internal error.")
      })
  })
  // A tool call (routing a big board) can take minutes; the request itself is small.
  httpServer.requestTimeout = 0
  httpServer.headersTimeout = 30_000

  const tries = options.port === 0 ? 1 : 10
  for (let i = 0; ; i++) {
    try {
      port = await listen(httpServer, options.port === 0 ? 0 : options.port + i)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || i + 1 >= tries) throw error
    }
  }
  return {
    port,
    url: `http://127.0.0.1:${port}${MCP_PATH}`,
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.closeAllConnections()
        httpServer.close(() => resolve())
      }),
  }
}
