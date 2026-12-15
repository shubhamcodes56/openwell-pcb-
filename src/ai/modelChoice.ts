import { AUTO_CHOICE, describeManagedModel, type ReasoningEffort } from "@cherryblossom/ai-models"
import { AUTO_MODEL, type Settings } from "../store/settings"

// Auto is ours rather than the provider's own auto router, which picks from any model unless a plugin narrows it (the
// proxy refuses plugins), meters by a model known only once it answers, and may switch model between the rounds of
// one request, writing the prompt cache again each time.

export interface ModelChoice {
  model: string
  effort: ReasoningEffort
  auto: boolean
}

export function autoChoice(models: readonly string[]): ModelChoice | null {
  if (!models.length) return null
  if (models.includes(AUTO_CHOICE.model)) return { ...AUTO_CHOICE, auto: true }
  return { model: models[0], effort: describeManagedModel(models[0]).defaultEffort, auto: true }
}

export const effortFor = (settings: Pick<Settings, "efforts">, model: string): ReasoningEffort => settings.efforts[model] ?? describeManagedModel(model).defaultEffort

export function chooseModel(models: readonly string[], settings: Pick<Settings, "model" | "efforts">): ModelChoice | null {
  if (settings.model !== AUTO_MODEL && models.includes(settings.model)) return { model: settings.model, effort: effortFor(settings, settings.model), auto: false }
  return autoChoice(models)
}

/**
 * On Claude, the provider makes the thinking budget a share of `max_tokens` (a fifth, a half, four fifths), and what is
 * left is all the room the answer has: 32k at high left a batch of connections 6k and cut it off. 48k leaves high
 * nearly 10k, under the proxy's 64k cap.
 */
export function maxTokensFor(effort: ReasoningEffort): number {
  return effort === "high" ? 48_000 : 32_000
}
