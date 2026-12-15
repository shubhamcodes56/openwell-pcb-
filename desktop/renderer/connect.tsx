import { Check, Copy } from "lucide-react"
import { StrictMode, useEffect, useState, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { watchTheme } from "../../src/store/themeStore"
import { Button } from "../../src/ui/controls"
import type { ConnectInfo } from "../shared/api"
import "./desktop.css"

// Help > Connect Your AI: how an assistant the user already has reaches the app's MCP server, with
// each client's setup to copy, and the server's switch.

watchTheme()

const desktop = window.desktop
const NAME = "cherry-blossom"

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <Button
      variant="ghost"
      className="shrink-0"
      aria-label="Copy"
      onClick={() => {
        desktop.connect.copy(text)
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      }}
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
      {copied ? "Copied" : "Copy"}
    </Button>
  )
}

function Snippet({ text }: { text: string }) {
  return (
    <div className="mt-2 flex items-start gap-2 rounded-[var(--radius-ctl)] border border-line bg-chrome p-2">
      <pre className="min-w-0 flex-1 overflow-x-auto whitespace-pre px-1 py-1 font-mono text-[12px] leading-[1.5] text-ink">{text}</pre>
      <CopyButton text={text} />
    </div>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-t border-line pt-4">
      <h2 className="text-[14px] font-[650] text-ink">{title}</h2>
      <div className="mt-1 text-[13px] leading-[1.5] text-ink-2">{children}</div>
    </section>
  )
}

function Connect() {
  const [info, setInfo] = useState<ConnectInfo | null>(null)
  const [busy, setBusy] = useState(false)
  const [added, setAdded] = useState<string | null>(null)

  useEffect(() => {
    void desktop.connect.info().then(setInfo)
  }, [])

  if (!info) return null
  const url = info.url ?? "http://127.0.0.1:47821/mcp"
  const stdio = { command: info.stdio.command, args: info.stdio.args, env: info.stdio.env }

  const toggle = async () => {
    setBusy(true)
    try {
      setInfo(await desktop.connect.setEnabled(!info.enabled))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="mx-auto max-w-[640px] space-y-5 px-7 py-7">
      <header>
        <h1 className="text-[20px] font-[650] text-ink">Connect your AI</h1>
        <p className="mt-1.5 text-[13.5px] leading-[1.5] text-ink-2">
          An assistant you already use (Claude, Codex, Cursor, any MCP client) gets Sakura&apos;s tools on the projects on this computer. The model runs on your
          own subscription; your projects never leave this computer through this app. Its edits show live in the app.
        </p>
      </header>

      <div className="flex items-center justify-between gap-4 rounded-[var(--radius-panel)] border border-line bg-surface p-4">
        <div className="min-w-0">
          <div className="text-[13.5px] font-medium text-ink">{info.enabled ? (info.url ? "The MCP server is on" : "The MCP server couldn't start") : "The MCP server is off"}</div>
          <div className="mt-0.5 truncate font-mono text-[12px] text-ink-3">{info.enabled ? (info.url ?? info.error) : "Assistants can't reach your projects."}</div>
        </div>
        <Button variant={info.enabled ? "plain" : "primary"} disabled={busy} onClick={() => void toggle()}>
          {info.enabled ? "Turn off" : "Turn on"}
        </Button>
      </div>

      <Section title="Claude Code">
        Run this once in a terminal:
        <Snippet text={`claude mcp add --transport http ${NAME} ${url}`} />
      </Section>

      <Section title="Codex">
        Run this once in a terminal. The Codex app and its IDE extension read the same settings:
        <Snippet text={`codex mcp add ${NAME} --url ${url}`} />
        <p className="mt-3">Or add it to ~/.codex/config.toml yourself:</p>
        <Snippet text={`[mcp_servers.${NAME}]\nurl = "${url}"`} />
      </Section>

      <Section title="Claude Desktop">
        Claude Desktop starts a small bridge to the app, which opens the app if it isn&apos;t running.
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            onClick={() =>
              void desktop.connect.addToClaudeDesktop().then(setAdded, (error: unknown) => setAdded(error instanceof Error ? error.message : String(error)))
            }
          >
            Add to Claude Desktop
          </Button>
          {added && <span className="text-[12.5px] text-ink-2">{added}</span>}
        </div>
        <p className="mt-3">Or add it to its settings yourself (Settings &gt; Developer &gt; Edit Config), then restart Claude Desktop:</p>
        <Snippet text={JSON.stringify({ mcpServers: { [NAME]: stdio } }, null, 2)} />
      </Section>

      <Section title="Cursor, VS Code, Windsurf and other MCP clients">
        Add a server with this address (Streamable HTTP):
        <Snippet text={JSON.stringify({ mcpServers: { [NAME]: { url } } }, null, 2)} />
      </Section>

      <footer className="border-t border-line pt-4 text-[12px] leading-[1.5] text-ink-3">
        The app must be open for an assistant to reach it. Projects are kept in{" "}
        <span className="break-all font-mono">{info.projectsFolder}</span>.
      </footer>
    </main>
  )
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Connect />
  </StrictMode>,
)
