import { BrowserWindow, ipcMain, type IpcMainEvent } from "electron"
import { CHANNELS, type ToolCallRequest } from "../shared/api"
import type { McpToolResult } from "../mcp/calls"

// Where an assistant's tool calls run: a hidden window with the editor's code in it, as Sakura's
// run in the editor's page. A page draws `look`'s pictures (the 3D board too), runs the router in
// its worker, and is everything the tools were written for; the main process stays free to answer
// the windows. One call at a time: each registers its project's parts for as long as it runs.

interface Pending {
  resolve(result: McpToolResult): void
  reject(error: Error): void
}

export class ToolRunner {
  private window: BrowserWindow | null = null
  private ready: Promise<void> | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private pending = new Map<number, Pending>()
  private next = 1

  constructor(
    private readonly url: string,
    private readonly preload: string,
  ) {
    ipcMain.on(CHANNELS.toolResult, (event: IpcMainEvent, id: number, result: McpToolResult | { error: string }) => {
      if (event.sender !== this.window?.webContents) return
      const call = this.pending.get(id)
      if (!call) return
      this.pending.delete(id)
      if ("error" in result) call.reject(new Error(result.error))
      else call.resolve(result)
    })
  }

  /** Run one call after the ones before it. */
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<McpToolResult> {
    const run = this.queue.then(() => this.run(name, args, signal))
    this.queue = run.catch(() => {})
    return run
  }

  close() {
    this.window?.destroy()
    this.window = null
    this.ready = null
  }

  private async run(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<McpToolResult> {
    if (signal.aborted) throw new Error("The call was cancelled.")
    const window = await this.open()
    const id = this.next++
    const request: ToolCallRequest = { id, name, args }
    return new Promise<McpToolResult>((resolve, reject) => {
      const cancel = () => {
        if (!window.isDestroyed()) window.webContents.send(CHANNELS.toolCancel, id)
      }
      signal.addEventListener("abort", cancel, { once: true })
      const done = <T>(f: (v: T) => void) => (v: T) => {
        signal.removeEventListener("abort", cancel)
        f(v)
      }
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) })
      window.webContents.send(CHANNELS.toolCall, request)
    })
  }

  private open(): Promise<BrowserWindow> {
    if (this.window && !this.window.isDestroyed() && this.ready) return this.ready.then(() => this.window!)
    const window = new BrowserWindow({
      show: false,
      width: 1280,
      height: 800,
      webPreferences: {
        preload: this.preload,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        // Hidden, it must still run at full speed: a timer throttled to once a minute would stall a route.
        backgroundThrottling: false,
      },
    })
    this.window = window
    this.ready = new Promise<void>((resolve, reject) => {
      const onReady = (event: IpcMainEvent) => {
        if (event.sender !== window.webContents) return
        ipcMain.off(CHANNELS.toolsReady, onReady)
        resolve()
      }
      ipcMain.on(CHANNELS.toolsReady, onReady)
      window.webContents.once("did-fail-load", (_e, code, description) => {
        ipcMain.off(CHANNELS.toolsReady, onReady)
        reject(new Error(`The tools window didn't load (${code} ${description}).`))
      })
    })
    // A window that crashed or was closed fails what it was running, and the next call opens another.
    const gone = (why: string) => {
      if (this.window === window) {
        this.window = null
        this.ready = null
      }
      for (const [id, call] of this.pending) {
        this.pending.delete(id)
        call.reject(new Error(why))
      }
    }
    window.webContents.on("render-process-gone", (_e, details) => gone(`The tools stopped (${details.reason}). Call the tool again.`))
    window.on("closed", () => gone("The tools window closed. Call the tool again."))
    void window.loadURL(this.url)
    const ready = this.ready
    return ready.then(
      () => window,
      (error: unknown) => {
        gone(String(error))
        window.destroy()
        throw error
      },
    )
  }
}
