import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"

// Starting an agent's command and ending it. A Windows npm install is a `.cmd` shim, which Node
// starts only through the shell, so its arguments are quoted for cmd.exe; none of them is the
// user's text (prompts go over stdin), only flags, models and file paths. On macOS and Linux each
// agent is a process group of its own, so ending it ends what it started (its MCP servers, shells).

const quote = (arg: string) => (/^[\w./:=@,+-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`)

export function startCommand(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): ChildProcessWithoutNullStreams {
  const shim = process.platform === "win32" && /\.(cmd|bat)$/i.test(command)
  const child = shim
    ? spawn([quote(command), ...args.map(quote)].join(" "), [], { ...options, shell: true, windowsHide: true })
    : spawn(command, args, { ...options, detached: process.platform !== "win32", windowsHide: true })
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  return child
}

/** End a command and what it started: asked first, then made to, after `graceMs`. */
export function endCommand(child: ChildProcessWithoutNullStreams, graceMs = 2_000) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const signal = (s: NodeJS.Signals) => {
    try {
      if (process.platform === "win32" && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true })
      else if (child.pid) process.kill(-child.pid, s)
    } catch {
      child.kill(s)
    }
  }
  signal("SIGTERM")
  const timer = setTimeout(() => signal("SIGKILL"), graceMs)
  timer.unref()
  child.once("exit", () => clearTimeout(timer))
}

/** Each line a command writes, as it comes. */
export function onLines(stream: NodeJS.ReadableStream, listener: (line: string) => void) {
  let buffer = ""
  stream.on("data", (chunk: string) => {
    buffer += chunk
    let at: number
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at).replace(/\r$/, "")
      buffer = buffer.slice(at + 1)
      if (line.trim()) listener(line)
    }
  })
  stream.on("end", () => {
    if (buffer.trim()) listener(buffer)
    buffer = ""
  })
}

/** What a command prints for a short question (`--version`, `auth status`), or null when it fails or takes too long. */
export function ask(command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, timeoutMs = 15_000): Promise<{ code: number | null; out: string; err: string } | null> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams
    try {
      child = startCommand(command, args, { cwd, env })
    } catch {
      return resolve(null)
    }
    let out = ""
    let err = ""
    const timer = setTimeout(() => {
      endCommand(child, 500)
      resolve(null)
    }, timeoutMs)
    child.stdin.end()
    child.stdout.on("data", (c: string) => (out += c))
    child.stderr.on("data", (c: string) => (err += c))
    child.on("error", () => {
      clearTimeout(timer)
      resolve(null)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code, out, err })
    })
  })
}
