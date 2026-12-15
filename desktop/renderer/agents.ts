import type { AgentSource } from "../../src"
import type { DesktopAgents } from "../shared/api"

// The user's own agents as the editor's chat panel takes them (`AppProps.agents`): the main process
// finds and runs them (`main/agents/`), and their calls to Sakura's tools come back to this window,
// which runs them on its open project as Sakura's are run.

export function desktopAgents(api: DesktopAgents): AgentSource {
  return {
    watch(listener) {
      let live = true
      // None found, should the main process not answer: the panel is then Sakura's rather than waiting for agents.
      void api.list().then(
        (agents) => live && listener(agents),
        () => live && listener([]),
      )
      const off = api.onChanged((agents) => live && listener(agents))
      return () => {
        live = false
        off()
      }
    },
    refresh: () => void api.refresh(),
    async run(request, handlers) {
      // Unique across page loads: a turn of the page before a reload is never taken for one of this page's.
      const turn = `turn-${crypto.randomUUID()}`
      const calls = new Map<number, AbortController>()
      const stop = () => api.stop(turn)
      if (handlers.signal.aborted) return
      handlers.signal.addEventListener("abort", stop, { once: true })
      try {
        await api.run(turn, request, {
          onEvent: (event) => handlers.onEvent(event),
          async callTool(id, name, args) {
            const call = new AbortController()
            calls.set(id, call)
            try {
              return await handlers.callTool(name, args, AbortSignal.any([call.signal, handlers.signal]))
            } finally {
              calls.delete(id)
            }
          },
          onCancel: (id) => calls.get(id)?.abort(),
        })
      } catch (error) {
        if (!handlers.signal.aborted) handlers.onEvent({ type: "error", message: `The agent couldn't run: ${error instanceof Error ? error.message : String(error)}` })
      } finally {
        handlers.signal.removeEventListener("abort", stop)
        for (const call of calls.values()) call.abort()
      }
    },
    forget: (chat) => api.forget(chat),
  }
}
