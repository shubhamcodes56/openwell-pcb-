/**
 * `@cherryblossom/ai-models`: how the copilot's model picker names a model.
 *
 * The hosted app keeps the roster of models each plan includes, with the
 * name, vendor, tagline, default effort and credit weight of each, and the
 * picker lists what the signed-in plan has, after Auto. This build has no
 * managed AI, so the picker never opens, a model is named by its id, and every
 * model counts one credit a token.
 */

/** The plans, in the order they are bought up. */
export type ModelAccessPlan = "free" | "pro" | "ultra" | "max" | "enterprise";

/** How long a model thinks: the request's `reasoning.effort`. */
export type ReasoningEffort = "low" | "medium" | "high";

/** Least first. */
export const REASONING_EFFORTS: readonly ReasoningEffort[] = ["low", "medium", "high"];

export interface ManagedModel {
  id: string;
  /** The vendor's own name ("Claude Opus 5.5"). */
  label: string;
  /** Where room is short ("Opus 5.5"). */
  shortLabel: string;
  vendor: string;
  tagline: string;
  /** How many credits one metered token on this model counts as. */
  creditWeight: number;
  defaultEffort: ReasoningEffort;
  /** 1 to 4, relative to the rest of the roster; 0 draws no bar. */
  smarts: number;
  speed: number;
}

/** The roster the picker shows for the built-in OpenRouter Free agent. */
export const MANAGED_MODELS: readonly ManagedModel[] = [
  {
    id: "nvidia/nemotron-3.5-super-vl:free",
    label: "Nemotron 3.5 Super VL",
    shortLabel: "Nemotron Super VL",
    vendor: "NVIDIA",
    tagline: "Fast free multimodal + tool-calling model (1M context); sees board renders too.",
    creditWeight: 1,
    defaultEffort: "medium",
    smarts: 4,
    speed: 4,
  },
  {
    id: "nvidia/nemotron-3-ultra-550b-a55b:free",
    label: "Nemotron 3 Ultra 550B",
    shortLabel: "Nemotron Ultra",
    vendor: "NVIDIA",
    tagline: "Large 550B free reasoning + tool-calling model for complex multi-sheet & routing work.",
    creditWeight: 1,
    defaultEffort: "medium",
    smarts: 4,
    speed: 3,
  },
  {
    id: "google/gemma-4-31b-it:free",
    label: "Gemma 4 31B",
    shortLabel: "Gemma 4 31B",
    vendor: "Google",
    tagline: "Google Gemma 4 31B free model with 262K context and tool calling.",
    creditWeight: 1,
    defaultEffort: "medium",
    smarts: 3,
    speed: 4,
  },
  {
    id: "google/gemma-4-26b-a4b-it:free",
    label: "Gemma 4 26B A4B",
    shortLabel: "Gemma 4 26B",
    vendor: "Google",
    tagline: "Lightweight MoE Gemma 4 model for quick schematic edits and Q&A.",
    creditWeight: 1,
    defaultEffort: "low",
    smarts: 3,
    speed: 4,
  },
  {
    id: "nvidia/nemotron-3.5-lightning:free",
    label: "Nemotron 3.5 Lightning",
    shortLabel: "Nemotron Lightning",
    vendor: "NVIDIA",
    tagline: "Ultra-fast free model tuned for rapid tool loops.",
    creditWeight: 1,
    defaultEffort: "low",
    smarts: 3,
    speed: 4,
  },
  {
    id: "meta/muse-ember-1.1:free",
    label: "Muse Ember 1.1",
    shortLabel: "Muse Ember 1.1",
    vendor: "Meta",
    tagline: "Free 1M-context tool-capable assistant for circuit exploration.",
    creditWeight: 1,
    defaultEffort: "medium",
    smarts: 3,
    speed: 3,
  },
  {
    id: "openrouter/free",
    label: "OpenRouter Free Auto",
    shortLabel: "Free Router",
    vendor: "OpenRouter",
    tagline: "Automatically picks an available OpenRouter free tool-capable endpoint.",
    creditWeight: 1,
    defaultEffort: "medium",
    smarts: 3,
    speed: 4,
  },
  {
    id: "baidu/ernie-5.5-flash-preview",
    label: "ERNIE 5.5 Flash",
    shortLabel: "ERNIE 5.5 Flash",
    vendor: "Baidu",
    tagline: "Fast Baidu ERNIE 5.5 Flash with tool calling (~0.95s); uses OpenRouter pool/key credits (free preview ended).",
    creditWeight: 1,
    defaultEffort: "medium",
    smarts: 4,
    speed: 4,
  },
];

const BY_ID = new Map(MANAGED_MODELS.map((m) => [m.id, m]));

/**
 * Default model when Auto is active.
 */
export const AUTO_CHOICE: { readonly model: string; readonly effort: ReasoningEffort } = {
  model: "nvidia/nemotron-3.5-super-vl:free",
  effort: "medium",
};

/** The first plan that grants the model. */
export function firstPlanWith(id: string): ModelAccessPlan | null {
  return BY_ID.has(id) ? "free" : null;
}

export function describeManagedModel(id: string): ManagedModel {
  const known = BY_ID.get(id);
  if (known) return known;
  return {
    id,
    label: id,
    shortLabel: id.slice(id.indexOf("/") + 1).replace(/:free$/, ""),
    vendor: id.includes("/") ? id.slice(0, id.indexOf("/")) : "OpenRouter",
    tagline: "",
    creditWeight: 1,
    defaultEffort: "medium",
    smarts: 0,
    speed: 0,
  };
}

/** Label shown for token cost in the picker card. */
export function creditWeightLabel(id: string): string | null {
  if (id.endsWith(":free") || id === "openrouter/free") return "Free";
  if (BY_ID.has(id)) return "Low cost";
  return null;
}

/** The model's name, with its weight when it has one. */
export function modelNameWithWeight(id: string): string {
  return describeManagedModel(id).label;
}

/** What a model costs against the one a credit is counted in; null for free/1:1 models. */
export function creditWeightNote(_id: string): string | null {
  return null;
}

export function effortLabel(effort: ReasoningEffort, short = false): string {
  if (effort === "medium") return short ? "Med" : "Medium";
  return effort === "low" ? "Low" : "High";
}

/** The plans that include the model. */
export function plansWithModel(id: string): string {
  if (id.endsWith(":free") || id === "openrouter/free") return "OpenRouter Free";
  return BY_ID.has(id) ? "OpenRouter Pool" : "";
}
