// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { chatRows, stepPhases, stepsSummary } from "../src/panels/chatRows"
import { ToolSteps } from "../src/panels/ToolSteps"
import type { Entry } from "../src/store/copilotStore"

// A finished turn's tools fold into one line, as an agent app folds an agent's work: "4 tools, 1 message"
// and the kinds of work done, opened by a click. The reply after the last tool stays as it is.

let id = 0
const user = (text: string): Entry => ({ kind: "user", id: ++id, text })
const say = (text: string): Entry => ({ kind: "assistant", id: ++id, text })
const tool = (name: string | undefined, status: "running" | "ok" | "error" = "ok"): Entry => ({
  kind: "tool",
  id: ++id,
  toolId: `c${id}`,
  ...(name && { name }),
  label: `Ran ${name}`,
  status,
  changed: false,
})
const shape = (rows: ReturnType<typeof chatRows>) =>
  rows.map((r) => (r.kind === "entry" ? r.entry.kind : `steps(${r.entries.map((e) => e.kind[0]).join("")})`))

describe("folding a turn's tools", () => {
  it("folds the tools and the messages between them, and leaves the reply after the last tool", () => {
    const entries = [user("Build it"), say("Adding parts."), tool("add_component"), tool("connect"), say("Now routing."), tool("route_pcb"), say("Done.")]
    expect(shape(chatRows(entries, false))).toEqual(["user", "steps(attat)", "assistant"])
  })

  it("leaves the turn still running open, and folds it once it is done", () => {
    const entries = [user("Route it"), tool("route_pcb"), tool("run_checks"), say("All routed")]
    expect(shape(chatRows(entries, true))).toEqual(["user", "tool", "tool", "assistant"])
    expect(shape(chatRows(entries, false))).toEqual(["user", "steps(tt)", "assistant"])
  })

  it("folds an earlier turn while a later one runs", () => {
    const entries = [user("One"), tool("look"), tool("get_design"), say("Read."), user("Two"), tool("route_pcb", "running")]
    expect(shape(chatRows(entries, true))).toEqual(["user", "steps(tt)", "assistant", "user", "tool"])
  })

  it("never folds a tool still running, a lone tool, or a turn with no tools", () => {
    expect(shape(chatRows([user("x"), tool("look"), tool("route_pcb", "running")], false))).toEqual(["user", "tool", "tool"])
    expect(shape(chatRows([user("x"), tool("look"), say("Looks fine")], false))).toEqual(["user", "tool", "assistant"])
    expect(shape(chatRows([user("x"), say("Hi"), say("again")], false))).toEqual(["user", "assistant", "assistant"])
  })

  it("stops a run at an error or a plan, which stay in view", () => {
    const plan: Entry = { kind: "plan", id: ++id, plan: { blocks: [], left: [] } as never, status: "pending" }
    const error: Entry = { kind: "error", id: ++id, text: "Limit reached" }
    expect(shape(chatRows([user("x"), tool("look"), tool("propose_blocks"), plan], false))).toEqual(["user", "steps(tt)", "plan"])
    expect(shape(chatRows([user("x"), tool("look"), tool("connect"), error], false))).toEqual(["user", "steps(tt)", "error"])
  })

  it("says what it holds, and the kinds of work in the order first done", () => {
    const steps = [say("Looking."), tool("look"), tool("add_component"), tool("update_component"), tool("connect"), tool(undefined)]
    expect(stepsSummary(steps)).toBe("5 tools, 1 message")
    expect(stepsSummary([tool("look"), tool("connect")])).toBe("2 tools")
    expect(stepPhases(steps)).toEqual(["Looking", "Editing parts", "Wiring", "Working"])
  })
})

describe("the folded line", () => {
  let host: HTMLDivElement
  let root: Root
  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    host = document.createElement("div")
    document.body.append(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  it("shows the summary, and the steps once clicked", () => {
    const steps = [tool("find_part"), say("Found it."), tool("create_part")]
    act(() => root.render(<ToolSteps entries={steps}>{<p>the steps</p>}</ToolSteps>))
    const button = host.querySelector("button")!
    expect(button.textContent).toBe("2 tools, 1 message")
    expect(button.getAttribute("aria-expanded")).toBe("false")
    expect(host.textContent).not.toContain("the steps")
    act(() => button.click())
    expect(button.getAttribute("aria-expanded")).toBe("true")
    expect(host.textContent).toContain("the steps")
  })
})
