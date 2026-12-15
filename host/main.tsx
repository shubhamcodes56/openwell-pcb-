import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { App, type ManagedAiHost, type SupplierPartsSource } from "../src"
import type { PartSearchResponse, SupplierPart } from "./contract"
import "../src/index.css"

const OPENROUTER_KEY_STORAGE = "cherryblossom:openrouter:apiKey"

/**
 * Sakura uses the built-in local OpenRouter Free Pool proxy (`/api/v1/me` and
 * `/api/v1/chat/completions` in Vite middleware), or an optional user-provided
 * OpenRouter key stored in localStorage.
 */
const hostedApp: ManagedAiHost = {
  getAccessToken: async () => "local-openrouter-pool",
  getCustomHeaders: (): Record<string, string> => {
    try {
      const customKey = localStorage.getItem(OPENROUTER_KEY_STORAGE)?.trim()
      if (customKey) return { "x-openrouter-api-key": customKey }
    } catch {
      // storage blocked
    }
    return {}
  },
}

const localSupplierParts: SupplierPartsSource = {
  async search(query, signal) {
    const res = await fetch(`/api/v1/parts/search?q=${encodeURIComponent(query)}`, { signal })
    if (!res.ok) throw new Error(`Supplier search failed (${res.status}).`)
    return (await res.json()) as PartSearchResponse
  },
  async part(lcsc, signal) {
    const res = await fetch(`/api/v1/parts/${encodeURIComponent(lcsc)}`, { signal })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`Supplier lookup failed for ${lcsc} (${res.status}).`)
    return (await res.json()) as SupplierPart
  },
}

/**
 * The first-time tips, the first time a project opens in this browser. Not under automation (the
 * browser suite) unless the address has `?tips`, so no other test meets a card.
 */
const tips = !navigator.webdriver || new URLSearchParams(window.location.search).has("tips")

/**
 * The editor on its own: projects in this browser's storage, 3D model files in its IndexedDB, and
 * the editor's own dashboard as the home page.
 */
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App managedAi={hostedApp} supplierParts={localSupplierParts} tips={tips} />
  </StrictMode>,
)
