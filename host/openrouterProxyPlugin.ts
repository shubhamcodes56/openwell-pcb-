import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";
import {
  handleChatRequest,
  handleMeRequest,
  handlePartDatasheetRequest,
  handlePartLookupRequest,
  handlePartsSearchRequest,
} from "./proxyCore.js";

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function sendWebResponse(res: ServerResponse, webRes: Response) {
  res.statusCode = webRes.status;
  webRes.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  if (!webRes.body) {
    res.end();
    return;
  }
  const reader = webRes.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) res.write(value);
    }
  } catch {
    // client aborted
  } finally {
    reader.releaseLock();
    res.end();
  }
}

function toWebRequest(req: IncomingMessage, bodyText?: string): Request {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers.set(k, v);
    else if (Array.isArray(v)) headers.set(k, v.join(", "));
  }
  return new Request(new URL(req.url || "/", "http://127.0.0.1"), {
    method: req.method || "GET",
    headers,
    ...(bodyText !== undefined ? { body: bodyText } : {}),
  });
}

function attachRoutes(middlewares: { use: (path: string, fn: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void }) {
  middlewares.use("/api/v1/parts/search", (req, res, next) => {
    if (req.method !== "GET") return next();
    void handlePartsSearchRequest(toWebRequest(req)).then((webRes) => sendWebResponse(res, webRes));
  });
  middlewares.use("/api/v1/parts/", (req, res, next) => {
    if (req.method !== "GET") return next();
    const rawPath = (req.url || "").split("?")[0]?.replace(/^\/+/, "").trim() || "";
    const dsMatch = /^(C\d+)\/datasheet$/i.exec(rawPath);
    if (dsMatch) {
      void handlePartDatasheetRequest(dsMatch[1], toWebRequest(req)).then((webRes) => sendWebResponse(res, webRes));
      return;
    }
    if (!/^C\d+$/i.test(rawPath)) return next();
    void handlePartLookupRequest(rawPath).then((webRes) => sendWebResponse(res, webRes));
  });
  middlewares.use("/api/v1/me", (req, res, next) => {
    if (req.method !== "GET") return next();
    void sendWebResponse(res, handleMeRequest());
  });
  middlewares.use("/api/v1/chat/completions", (req, res, next) => {
    if (req.method !== "POST") return next();
    void readBody(req)
      .then((text) => handleChatRequest(toWebRequest(req, text)))
      .then((webRes) => sendWebResponse(res, webRes))
      .catch((err) => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: { type: "upstream_error", message: err instanceof Error ? err.message : String(err) } }));
        }
      });
  });
}

export function openrouterProxyPlugin(): Plugin {
  return {
    name: "cherryblossom-openrouter-proxy",
    configureServer(server) {
      attachRoutes(server.middlewares);
    },
    configurePreviewServer(server) {
      attachRoutes(server.middlewares);
    },
  };
}
