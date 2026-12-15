import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { App, type ManagedAiHost } from "../../src"
import { desktopAgents } from "./agents"
import { desktopPartModels } from "./partModels"
import { desktopStorage } from "./storage"
import "./desktop.css"

/**
 * Sakura's panel runs the user's own agents here (Claude Code, Codex, Gemini CLI...), on their own
 * plans, with Sakura's tools (`agents`). Sakura herself runs on Cherry Blossom's managed AI, which
 * the desktop app doesn't have: picked in the panel, she asks to sign in, which opens the hosted app.
 */
const sakura: ManagedAiHost = {
  getAccessToken: async () => null,
  signIn: () => window.desktop.openExternal("https://www.trycherryblossom.com/app"),
}

const agents = desktopAgents(window.desktop.agents)

// A link that opened the app on a project (`cherryblossom://p/<id>`), or File > Open: shown in this
// window as the editor's own links are, with the page and what is open in it kept.
window.desktop.onNavigate((path) => {
  window.history.pushState(null, "", path)
  window.dispatchEvent(new PopStateEvent("popstate"))
})

/** The editor, its projects in the projects folder, the 3D model files the user adds in this app's storage, KiCad's fetched by the main process, and the user's agents. */
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App managedAi={sakura} storage={desktopStorage(window.desktop.projects)} partModels={desktopPartModels(window.desktop.models)} agents={agents} tips />
  </StrictMode>,
)
