import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MANAGED_MODELS } from "./ai-models.js";
import type { MeResponse } from "./contract.js";
import { DatasheetError, fetchPartDatasheet } from "./datasheet.js";
import { fetchSupplierPart, searchSupplierParts } from "./easyedaParts.js";

const OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";
const FREE_MODEL_IDS = MANAGED_MODELS.map((m) => m.id);
const MAX_FREE_TOKENS = 8192;

const keyCooldownUntil = new Map<string, number>();
let rrCursor = 0;
let sessionEstimatedTokens = 0;

function readKeyFile(filePath: string): string[] {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { keys?: unknown }).keys)
        ? (parsed as { keys: unknown[] }).keys
        : [];
    return list.map((v) => String(v).trim()).filter(Boolean);
  } catch {
    return [];
  }
}

export function loadPoolKeys(): string[] {
  const fromEnv = (process.env.OPENROUTER_KEYS || process.env.OPENROUTER_API_KEY || "")
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const candidates = [
    join(process.cwd(), ".openrouter_keys.json"),
    join(homedir(), "OneDrive", "Desktop", "Free-AI-IDE", ".openrouter_keys.json"),
  ];
  const fromFiles = candidates.flatMap((p) => readKeyFile(p));
  return [...new Set([...fromFiles, ...fromEnv])];
}

function orderedKeys(customKey?: string | null): string[] {
  if (customKey?.trim()) return [customKey.trim()];
  const keys = loadPoolKeys();
  if (keys.length === 0) return [];
  const now = Date.now();
  const start = rrCursor % keys.length;
  rrCursor = (start + 1) % keys.length;
  const rotated = [...keys.slice(start), ...keys.slice(0, start)];
  const healthy = rotated.filter((k) => (keyCooldownUntil.get(k) ?? 0) <= now);
  const cooling = rotated
    .filter((k) => (keyCooldownUntil.get(k) ?? 0) > now)
    .sort((a, b) => (keyCooldownUntil.get(a) ?? 0) - (keyCooldownUntil.get(b) ?? 0));
  return [...healthy, ...cooling];
}

function markCooldown(key: string, status: number, retryAfterHeader: string | null) {
  let ttlMs = 0;
  if (status === 402) ttlMs = 600_000;
  else if (status === 429) {
    const sec = Number(retryAfterHeader);
    ttlMs = Number.isFinite(sec) && sec > 0 ? Math.min(120_000, Math.max(15_000, sec * 1000)) : 45_000;
  } else if (status === 502 || status === 503 || status === 504) {
    ttlMs = 15_000;
  }
  if (ttlMs > 0) keyCooldownUntil.set(key, Date.now() + ttlMs);
}

function normalizeMessage(msg: Record<string, unknown>, stripImages = false, stripReasoning = false): Record<string, unknown> {
  const next: Record<string, unknown> = { ...msg };
  if (stripReasoning) delete next.reasoning_details;

  if (next.role === "system" && Array.isArray(next.content)) {
    const joined = next.content
      .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
      .filter(Boolean)
      .join("\n\n");
    next.content = joined;
  } else if (Array.isArray(next.content)) {
    const cleaned = next.content.map((part) => {
      if (!part || typeof part !== "object") return part;
      const copy = { ...(part as Record<string, unknown>) };
      delete copy.cache_control;
      if (stripImages && copy.type === "image_url") {
        return { type: "text", text: "[Board image omitted for text-only model]" };
      }
      return copy;
    });
    next.content = cleaned;
  }
  return next;
}

function sanitizeChatBody(raw: Record<string, unknown>, options: { stripReasoning?: boolean; stripImages?: boolean; maxTokensCap?: number } = {}): Record<string, unknown> {
  const { stripReasoning = false, stripImages = false, maxTokensCap = MAX_FREE_TOKENS } = options;
  const out: Record<string, unknown> = { ...raw };
  delete out.cache_control;
  delete out.session_id;
  if (stripReasoning) delete out.reasoning;

  const requestedModel = typeof out.model === "string" && out.model.trim() ? out.model.trim() : "nvidia/nemotron-3.5-super-vl:free";
  out.model =
    requestedModel === "auto/default"
      ? "nvidia/nemotron-3.5-super-vl:free"
      : requestedModel === "baidu/ernie-5.5-flash-preview:free"
        ? "baidu/ernie-5.5-flash-preview"
        : requestedModel;

  const rawMax = Number(out.max_tokens ?? maxTokensCap);
  out.max_tokens = Math.max(256, Math.min(Number.isFinite(rawMax) ? rawMax : maxTokensCap, maxTokensCap));

  if (Array.isArray(out.messages)) {
    out.messages = out.messages
      .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
      .map((m) => normalizeMessage(m, stripImages, stripReasoning));
  }
  return out;
}

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function makeMeResponse(): MeResponse {
  const poolCount = loadPoolKeys().length;
  return {
    user: {
      id: "local-openrouter",
      email: null,
      name: poolCount > 0 ? `OpenRouter Pool (${poolCount} ${poolCount === 1 ? "key" : "keys"})` : "OpenRouter Local",
    },
    plan: {
      tier: "free",
      name: "OpenRouter Free",
      managedAi: true,
      allowedModels: FREE_MODEL_IDS,
    },
    limits: {
      maxTokensPerRequest: MAX_FREE_TOKENS,
      monthlyTokens: 10_000_000,
    },
    usage: {
      monthlyTokens: sessionEstimatedTokens,
      monthResetsAt: null,
    },
    credits: {
      available: false,
      balance: Math.max(0, 10_000_000 - sessionEstimatedTokens),
      balanceCents: 0,
      autoRefill: false,
      refilling: false,
    },
  };
}

export function handleMeRequest(): Response {
  return jsonResponse(200, makeMeResponse());
}

export async function handlePartsSearchRequest(request: Request): Promise<Response> {
  const parsed = new URL(request.url, "http://127.0.0.1");
  const q = parsed.searchParams.get("q") || "";
  if (!q.trim()) {
    return jsonResponse(400, { error: { type: "invalid_request", message: "Missing search query q." } });
  }
  try {
    const data = await searchSupplierParts(q);
    return jsonResponse(200, data);
  } catch (err) {
    return jsonResponse(502, {
      error: { type: "upstream_error", message: err instanceof Error ? err.message : String(err) },
    });
  }
}

export async function handlePartLookupRequest(rawCode: string): Promise<Response> {
  const code = rawCode.trim();
  if (!/^C\d+$/i.test(code)) {
    return jsonResponse(400, { error: { type: "invalid_request", message: "Invalid LCSC part code." } });
  }
  try {
    const part = await fetchSupplierPart(code);
    if (!part) {
      return jsonResponse(404, { error: { type: "not_found", message: `Part ${code} not found.` } });
    }
    return jsonResponse(200, part);
  } catch (err) {
    return jsonResponse(502, {
      error: { type: "upstream_error", message: err instanceof Error ? err.message : String(err) },
    });
  }
}

export async function handlePartDatasheetRequest(rawCode: string, request: Request): Promise<Response> {
  const parsed = new URL(request.url, "http://127.0.0.1");
  const section = parsed.searchParams.get("section");
  const rawPage = parsed.searchParams.get("page");
  const rawOffset = parsed.searchParams.get("offset");

  const page = rawPage !== null && rawPage !== "" ? Number(rawPage) : undefined;
  const offset = rawOffset !== null && rawOffset !== "" ? Number(rawOffset) : undefined;

  try {
    const data = await fetchPartDatasheet(rawCode, { section, page, offset }, request.signal);
    return jsonResponse(200, data);
  } catch (err) {
    if (err instanceof DatasheetError) {
      return jsonResponse(err.status, { error: { type: err.type, message: err.message } });
    }
    if (err instanceof DOMException && err.name === "AbortError") {
      return jsonResponse(499, { error: { type: "upstream_error", message: "The datasheet request was aborted." } });
    }
    return jsonResponse(502, {
      error: { type: "upstream_error", message: err instanceof Error ? err.message : String(err) },
    });
  }
}

export async function handleChatRequest(request: Request): Promise<Response> {
  let rawBody: Record<string, unknown>;
  try {
    rawBody = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { error: { type: "invalid_request", message: "Invalid JSON request body." } });
  }

  const headerKey = request.headers.get("x-openrouter-api-key");
  const candidates = orderedKeys(headerKey);
  if (candidates.length === 0) {
    return jsonResponse(401, {
      error: {
        type: "not_authenticated",
        message: "No OpenRouter API key found. Add your OpenRouter key in the AI Usage menu (top-right gauge icon) or configure OPENROUTER_KEYS.",
      },
    });
  }

  let stripReasoning = false;
  let stripImages = false;
  let maxTokensCap = MAX_FREE_TOKENS;
  let lastStatus = 502;
  let lastErrBody: unknown = { error: { type: "upstream_error", message: "All OpenRouter keys failed." } };

  for (const apiKey of candidates) {
    for (let compatRetry = 0; compatRetry < 3; compatRetry++) {
      const payload = sanitizeChatBody(rawBody, { stripReasoning, stripImages, maxTokensCap });
      let upstream: Response;
      try {
        upstream = await fetch(OPENROUTER_CHAT_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
            "HTTP-Referer": "https://openwelllabs.local",
            "X-Title": "Openwell Labs PCB + OpenRouter",
          },
          body: JSON.stringify(payload),
        });
      } catch (err) {
        lastStatus = 502;
        lastErrBody = {
          error: {
            type: "upstream_error",
            message: `OpenRouter connection failed: ${err instanceof Error ? err.message : String(err)}`,
          },
        };
        break;
      }

      if (upstream.ok && upstream.body) {
        keyCooldownUntil.delete(apiKey);
        sessionEstimatedTokens += Math.round(JSON.stringify(payload.messages ?? "").length / 4) + 512;

        return new Response(upstream.body, {
          status: 200,
          headers: {
            "Content-Type": upstream.headers.get("content-type") || "text/event-stream",
            "Cache-Control": "no-cache",
          },
        });
      }

      lastStatus = upstream.status;
      const errText = await upstream.text();
      try {
        lastErrBody = JSON.parse(errText);
      } catch {
        lastErrBody = { error: { type: "upstream_error", message: errText.slice(0, 400) || `HTTP ${upstream.status}` } };
      }

      const lower = errText.toLowerCase();
      if (upstream.status === 400 || upstream.status === 404) {
        let adjusted = false;
        if (!stripReasoning && (lower.includes("reasoning") || lower.includes("effort") || lower.includes("cache_control"))) {
          stripReasoning = true;
          adjusted = true;
        }
        if (!stripImages && (lower.includes("image") || lower.includes("vision") || lower.includes("multimodal"))) {
          stripImages = true;
          adjusted = true;
        }
        if (adjusted) continue;
      }

      if (upstream.status === 402) {
        const match = /can only afford (\d+)/i.exec(errText);
        if (match) {
          const afford = Number(match[1]);
          const nextCap = afford > 384 ? Math.min(afford - 128, Math.floor(afford * 0.85)) : Math.max(256, afford - 64);
          if (nextCap < maxTokensCap) {
            maxTokensCap = nextCap;
            continue;
          }
        }
        markCooldown(apiKey, 402, null);
        break;
      }

      if (upstream.status === 429 || upstream.status === 502 || upstream.status === 503 || upstream.status === 504) {
        markCooldown(apiKey, upstream.status, upstream.headers.get("retry-after"));
        break;
      }

      return jsonResponse(upstream.status, lastErrBody);
    }
  }

  return jsonResponse(lastStatus === 429 ? 429 : 502, lastErrBody);
}
