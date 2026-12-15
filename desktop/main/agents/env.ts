import { spawn } from "node:child_process"
import { existsSync, readdirSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"

// The environment the user's agents run in. An app opened from the Finder or the Dock gets launchd's
// bare PATH (/usr/bin:/bin:/usr/sbin:/sbin), not the one the user's shell sets, so `claude` and
// `codex` installed with npm, Homebrew or their own installers aren't found. The login shell's PATH
// is read once (as VS Code and T3 Code do), and the folders the agents' installers use are added
// after it in case the shell couldn't be read.

const MARK = "__CHERRY_BLOSSOM_PATH__"
const SHELL_MS = 8_000

/** The login shell's PATH: null when it couldn't be read in time. */
function shellPath(): Promise<string | null> {
  if (process.platform === "win32") return Promise.resolve(null)
  const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh")
  return new Promise((resolve) => {
    let out = ""
    let done = false
    const finish = (value: string | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(value)
    }
    const child = spawn(shell, ["-ilc", `printf '%s%s%s' '${MARK}' "$PATH" '${MARK}'`], {
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, DISABLE_AUTO_UPDATE: "true", ZSH_DISABLE_COMPFIX: "true" },
      detached: true,
    })
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL")
      } catch {
        child.kill("SIGKILL")
      }
      finish(null)
    }, SHELL_MS)
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => (out += chunk))
    child.on("error", () => finish(null))
    child.on("close", () => {
      const start = out.indexOf(MARK)
      const end = out.indexOf(MARK, start + MARK.length)
      finish(start >= 0 && end > start ? out.slice(start + MARK.length, end) : null)
    })
  })
}

/** Where the agents' own installers and the usual package managers put commands, beside the shell's PATH. */
function knownFolders(): string[] {
  const home = os.homedir()
  if (process.platform === "win32") {
    const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming")
    const local = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local")
    return [path.join(home, ".local", "bin"), path.join(appData, "npm"), path.join(local, "Programs", "claude"), path.join(home, ".bun", "bin"), path.join(home, "scoop", "shims")]
  }
  const folders = [
    path.join(home, ".local", "bin"),
    path.join(home, ".claude", "local"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, ".volta", "bin"),
    path.join(home, ".opencode", "bin"),
    path.join(home, ".cargo", "bin"),
    path.join(home, ".deno", "bin"),
    path.join(home, "Library", "pnpm"),
  ]
  // nvm's current Node, the newest one installed.
  const nvm = path.join(home, ".nvm", "versions", "node")
  try {
    const versions = readdirSync(nvm).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    if (versions[0]) folders.push(path.join(nvm, versions[0], "bin"))
  } catch {
    // No nvm.
  }
  return folders
}

let loaded: Promise<NodeJS.ProcessEnv> | null = null

/** The environment to start an agent in: this process's, with the user's PATH. Read once, and again after `refresh`. */
export function agentEnv(refresh = false): Promise<NodeJS.ProcessEnv> {
  if (refresh) loaded = null
  loaded ??= shellPath().then((fromShell) => {
    const sep = path.delimiter
    const parts = [...(fromShell ?? "").split(sep), ...(process.env.PATH ?? "").split(sep), ...knownFolders()].filter(Boolean)
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: [...new Set(parts)].join(sep) }
    // This app's own Node switch must not reach an agent it starts.
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_NO_ATTACH_CONSOLE
    return env
  })
  return loaded
}

/** A command's full path on the environment's PATH (with Windows' extensions), or null. */
export function findCommand(name: string, env: NodeJS.ProcessEnv): string | null {
  // On Windows only a file with one of PATHEXT's extensions starts: npm puts an extensionless shell script beside `codex.cmd`.
  const exts =
    process.platform === "win32"
      ? [...(path.extname(name) ? [""] : []), ...(env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean).map((e) => e.toLowerCase())]
      : [""]
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      const file = path.join(dir, name + ext)
      try {
        if (existsSync(file) && statSync(file).isFile()) return file
      } catch {
        // Unreadable: the next one.
      }
    }
  }
  return null
}
