import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { INSTRUCTIONS, SERVER_NAME } from "./instructions"

// The stdio bridge, for an assistant that only starts local commands (Claude Desktop): it speaks MCP
// on stdin and stdout and passes every request on to the app's own server, so there is still one
// writer of the projects folder. Run by the app's own executable as Node (`ELECTRON_RUN_AS_NODE`):
//
//   <app> mcp-stdio.cjs --port-file <user data>/mcp.json [--launch <app>]
//
// The port file says where the app's server is now. With `--launch`, a bridge that finds the app
// closed opens it and waits for it.

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : undefined
}
const portFile = arg("port-file")
const launch = arg("launch")
const STARTUP_MS = 30_000
/** A tool call (routing a whole board) may take minutes. */
const CALL_MS = 15 * 60_000

const log = (message: string) => process.stderr.write(`[cherry-blossom] ${message}\n`)

function serverUrl(): string | null {
  if (!portFile) return null
  try {
    const { url } = JSON.parse(readFileSync(portFile, "utf8")) as { url?: unknown }
    return typeof url === "string" ? url : null
  } catch {
    return null
  }
}

async function connect(url: string): Promise<Client> {
  const client = new Client({ name: "cherry-blossom-stdio", version: "1.0.0" })
  await client.connect(new StreamableHTTPClientTransport(new URL(url)))
  return client
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let launched = false
let connecting: Promise<Client> | null = null

/** The app's server, opening the app first when it is closed and the bridge may. */
function upstream(): Promise<Client> {
  connecting ??= (async () => {
    const started = Date.now()
    for (;;) {
      const url = serverUrl()
      if (url) {
        try {
          return await connect(url)
        } catch {
          // Not running yet, or closed since it wrote the port file.
        }
      }
      if (launch && !launched) {
        launched = true
        log("Opening Cherry Blossom")
        const env = { ...process.env }
        delete env.ELECTRON_RUN_AS_NODE
        spawn(launch, [], { detached: true, stdio: "ignore", env }).unref()
      }
      if (!launch || Date.now() - started > STARTUP_MS) {
        throw new Error("Cherry Blossom isn't running, or its MCP server is off. Open the app (Help > Connect Your AI) and try again.")
      }
      await wait(500)
    }
  })().catch((error: unknown) => {
    connecting = null
    throw error
  })
  return connecting
}

/** The app's server couldn't be reached (closed, or restarted on another port), as against a call it answered with an error. */
const unreachable = (error: unknown) => error instanceof TypeError || (error instanceof Error && /ECONNREFUSED|ECONNRESET|fetch failed/.test(error.message))

/** A call on the app's server, connecting again once if it couldn't be reached: never twice for a call it received. */
async function onApp<T>(f: (client: Client) => Promise<T>): Promise<T> {
  const client = await upstream()
  try {
    return await f(client)
  } catch (error) {
    if (!unreachable(error)) throw error
    connecting = null
    return f(await upstream())
  }
}

const server = new Server({ name: SERVER_NAME, title: "Cherry Blossom", version: "1.0.0" }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS })
server.setRequestHandler(ListToolsRequestSchema, async () => onApp((client) => client.listTools()))
server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
  onApp((client) => client.callTool(request.params, undefined, { signal: extra.signal, timeout: CALL_MS })),
)

void server.connect(new StdioServerTransport()).then(() => log("Ready"))
