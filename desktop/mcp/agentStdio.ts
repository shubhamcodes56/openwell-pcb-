import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"

// Sakura's tools on stdio, for an agent the app runs that takes only local MCP commands (an Agent
// Client Protocol agent that doesn't say it takes HTTP servers). Run by the app's own executable as
// Node (`ELECTRON_RUN_AS_NODE`), it passes each request on to that chat's address on the app's agent
// server (`main/agents/bridge.ts`), given in `CB_AGENT_MCP_URL`.

const url = process.env.CB_AGENT_MCP_URL
/** A tool call (routing a whole board) may take minutes. */
const CALL_MS = 65 * 60_000

if (!url) {
  process.stderr.write("[cherry-blossom] CB_AGENT_MCP_URL is not set.\n")
  process.exit(1)
}

let connecting: Promise<Client> | null = null
const upstream = () =>
  (connecting ??= (async () => {
    const client = new Client({ name: "cherry-blossom-agent-stdio", version: "1.0.0" })
    await client.connect(new StreamableHTTPClientTransport(new URL(url)))
    return client
  })().catch((error: unknown) => {
    connecting = null
    throw error
  }))

const server = new Server({ name: "cherry-blossom", title: "Cherry Blossom", version: "1.0.0" }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, async (request) => (await upstream()).listTools(request.params))
server.setRequestHandler(CallToolRequestSchema, async (request, extra) => (await upstream()).callTool(request.params, undefined, { timeout: CALL_MS, signal: extra.signal }))
void server.connect(new StdioServerTransport())
