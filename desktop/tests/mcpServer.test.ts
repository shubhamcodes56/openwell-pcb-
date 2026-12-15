import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterAll, beforeAll, describe, expect, test } from "vitest"
import { allowedRequest, startMcpServer, type RunningMcpServer } from "../main/mcpServer"
import { MCP_TOOLS } from "../mcp/tools"

let server: RunningMcpServer
const calls: { name: string; args: Record<string, unknown> }[] = []

beforeAll(async () => {
  server = await startMcpServer({
    port: 0,
    version: "0.0.0-test",
    call: async (name, args) => {
      calls.push({ name, args })
      return { content: [{ type: "text", text: `ran ${name}` }] }
    },
  })
})

afterAll(() => server.close())

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
}

describe("the MCP server", () => {
  test("lists the tools and runs a call, as an MCP client sees it", async () => {
    const client = new Client({ name: "test", version: "1" })
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
    expect(client.getServerVersion()?.name).toBe("cherry-blossom")
    expect(client.getInstructions()).toMatch(/list_projects/)
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual(MCP_TOOLS.map((t) => t.name))
    const result = await client.callTool({ name: "get_design", arguments: { project_id: "p1" } })
    expect(result.content).toEqual([{ type: "text", text: "ran get_design" }])
    expect(calls).toEqual([{ name: "get_design", args: { project_id: "p1" } }])
    await client.close()
  })

  test("answers no web page, and only on this computer's address", async () => {
    const post = (headers: Record<string, string>) =>
      fetch(server.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(initialize) })
    expect((await post({})).status).toBe(200)
    expect((await post({ origin: "https://example.com" })).status).toBe(403)
    expect((await fetch(server.url.replace("/mcp", "/other"), { method: "POST" })).status).toBe(404)
    expect((await fetch(server.url)).status).toBe(405)
    expect(allowedRequest({ host: `127.0.0.1:${server.port}` }, server.port)).toBe(true)
    expect(allowedRequest({ host: `localhost:${server.port}` }, server.port)).toBe(true)
    expect(allowedRequest({ host: `evil.example:${server.port}` }, server.port)).toBe(false)
    expect(allowedRequest({ host: `127.0.0.1:${server.port + 1}` }, server.port)).toBe(false)
    expect(allowedRequest({ host: `127.0.0.1:${server.port}`, origin: "null" }, server.port)).toBe(false)
  })

  test("moves to the next port when its own is taken", async () => {
    const second = await startMcpServer({ port: server.port, version: "0", call: async () => ({ content: [] }) })
    expect(second.port).toBe(server.port + 1)
    await second.close()
  })
})
