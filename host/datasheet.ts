import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import type { DatasheetResponse, DatasheetSection } from "./contract.js";
import { fetchSupplierPart } from "./easyedaParts.js";

const VALID_SECTIONS = new Set<DatasheetSection>(["overview", "pins", "ratings", "application"]);

const DATASHEET_TTL_MS = 30 * 60_000;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_PDF_BYTES = 15 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MAX_PARSE_PAGES = 150;
const MAX_CHARS_PER_CALL = 7_500;
const MAX_MATCHES = 8;

const TRUSTED_HOST_SUFFIXES = [
  "lcsc.com",
  "szlcsc.com",
  "easyeda.com",
  "lceda.cn",
  "oshwlab.com",
  "ti.com",
  "st.com",
  "stmicroelectronics.com",
  "analog.com",
  "microchip.com",
  "nxp.com",
  "infineon.com",
  "onsemi.com",
  "espressif.com",
  "bosch-sensortec.com",
  "diodes.com",
  "nexperia.com",
  "vishay.com",
  "rohm.com",
  "renesas.com",
  "toshiba.com",
  "murata.com",
  "tdk.com",
  "semtech.com",
  "silabs.com",
  "nordicsemi.com",
  "raspberrypi.com",
  "ftdichip.com",
  "monolithicpower.com",
  "richtek.com",
  "silergy.com",
  "wch.cn",
  "wch-ic.com",
  "gigadevice.com",
  "winbond.com",
  "nuvoton.com",
  "holtek.com",
  "broadcom.com",
  "realtek.com",
  "quectel.com",
  "u-blox.com",
  "mouser.com",
  "digikey.com",
  "farnell.com",
  "rs-online.com",
  "arrow.com",
  "avnet.com",
  "alldatasheet.com",
  "oss-cn-shenzhen.aliyuncs.com",
];

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
]);

interface CachedDatasheet {
  at: number;
  lcsc: string;
  mpn: string | null;
  totalPages: number;
  pageTexts: string[];
  toc: string | null;
  sourceHost: string;
}

interface InFlightEntry {
  promise: Promise<CachedDatasheet>;
  waiters: number;
  controller: AbortController;
}

const datasheetCache = new Map<string, CachedDatasheet>();
const inFlightDatasheets = new Map<string, InFlightEntry>();

export class DatasheetError extends Error {
  readonly status: number;
  readonly type: string;

  constructor(status: number, type: string, message: string) {
    super(message);
    this.status = status;
    this.type = type;
  }
}

export function clearDatasheetCacheForTests(): void {
  datasheetCache.clear();
  inFlightDatasheets.clear();
}

function normalizeLcsc(raw: string): string {
  const digits = raw.trim().replace(/^C/i, "");
  return /^\d+$/.test(digits) ? `C${digits}` : "";
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a >= 224) return true; // multicast & reserved
  return false;
}

export function isBlockedIp(ipRaw: string): boolean {
  const ip = ipRaw.replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  const kind = isIP(ip);
  if (kind === 4) return isPrivateOrReservedIpv4(ip);
  if (kind === 6) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("::ffff:")) {
      const mapped = ip.slice(7);
      if (isIP(mapped) === 4) return isPrivateOrReservedIpv4(mapped);
      const hexParts = mapped.split(":");
      if (hexParts.length === 2 && /^[0-9a-f]{1,4}$/.test(hexParts[0]) && /^[0-9a-f]{1,4}$/.test(hexParts[1])) {
        const hi = Number.parseInt(hexParts[0], 16);
        const lo = Number.parseInt(hexParts[1], 16);
        const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateOrReservedIpv4(dotted);
      }
    }
    const firstHex = ip.split(":")[0];
    const first = Number.parseInt(firstHex || "0", 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

export function isTrustedDatasheetHost(hostnameRaw: string): boolean {
  const host = hostnameRaw.toLowerCase().replace(/\.+$/, "");
  if (!host || BLOCKED_HOSTNAMES.has(host)) return false;
  if (host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localdomain")) {
    return false;
  }
  if (isIP(host.replace(/^\[|\]$/g, "")) !== 0) return false;
  return TRUSTED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

interface ValidatedTarget {
  url: URL;
  pinned?: { address: string; family: 4 | 6 };
}

async function assertSafeUrl(rawUrl: string, skipDnsCheck = false): Promise<ValidatedTarget> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new DatasheetError(502, "upstream_error", "The supplier's datasheet link is not a valid URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new DatasheetError(502, "upstream_error", "The supplier's datasheet link uses an unsupported protocol.");
  }
  if (parsed.username || parsed.password) {
    throw new DatasheetError(502, "upstream_error", "The supplier's datasheet link contains embedded credentials and was rejected.");
  }
  if (parsed.port && parsed.port !== "80" && parsed.port !== "443") {
    throw new DatasheetError(502, "upstream_error", "The supplier's datasheet link uses a non-standard port and was rejected.");
  }
  const host = parsed.hostname.toLowerCase();
  if (!isTrustedDatasheetHost(host)) {
    throw new DatasheetError(502, "upstream_error", `The datasheet host "${host}" is not in the trusted supplier or vendor allowlist.`);
  }
  if (!skipDnsCheck) {
    try {
      const records = await lookup(host, { all: true });
      if (!records.length || records.some((r) => isBlockedIp(r.address))) {
        throw new DatasheetError(502, "upstream_error", `The datasheet host "${host}" resolved to a prohibited network address.`);
      }
      const first = records[0];
      return {
        url: parsed,
        pinned: { address: first.address, family: first.family === 6 ? 6 : 4 },
      };
    } catch (err) {
      if (err instanceof DatasheetError) throw err;
      throw new DatasheetError(502, "upstream_error", `Could not resolve datasheet host "${host}".`);
    }
  }
  return { url: parsed };
}

function isAllowedContentType(contentTypeRaw: string | null): boolean {
  if (!contentTypeRaw) return true;
  const mime = contentTypeRaw.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!mime) return true;
  return (
    mime === "application/pdf" ||
    mime === "application/x-pdf" ||
    mime === "application/acrobat" ||
    mime === "applications/vnd.pdf" ||
    mime === "application/octet-stream" ||
    mime === "binary/octet-stream"
  );
}

function hasPdfSignature(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 1024))).toString("latin1");
  return head.includes("%PDF-");
}

async function readPdfBytesWithLimit(res: Response, signal: AbortSignal): Promise<Uint8Array> {
  const contentLengthHeader = res.headers.get("content-length");
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > MAX_PDF_BYTES) {
      throw new DatasheetError(502, "upstream_error", "The datasheet PDF exceeds the 15 MB size limit.");
    }
  }

  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > MAX_PDF_BYTES) {
      throw new DatasheetError(502, "upstream_error", "The datasheet PDF exceeds the 15 MB size limit.");
    }
    return buf;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_PDF_BYTES) {
          await reader.cancel().catch(() => {});
          throw new DatasheetError(502, "upstream_error", "The datasheet PDF exceeds the 15 MB size limit.");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export interface DownloadDeps {
  fetchFn?: typeof fetch;
  skipDnsCheck?: boolean;
}

function fetchWithPinnedIp(
  target: ValidatedTarget,
  signal: AbortSignal,
  headers: Record<string, string>,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }

    const { url, pinned } = target;
    const isHttps = url.protocol === "https:";
    const transport = isHttps ? https : http;
    const pinnedLookup: http.RequestOptions["lookup"] = pinned
      ? (_hostname, options, cb) => {
          if (options && typeof options === "object" && "all" in options && options.all) {
            cb(null, [{ address: pinned.address, family: pinned.family }]);
            return;
          }
          cb(null, pinned.address, pinned.family);
        }
      : undefined;

    const req = transport.request(
      url,
      {
        method: "GET",
        headers,
        signal,
        ...(pinnedLookup ? { lookup: pinnedLookup } : {}),
        ...(isHttps ? { servername: url.hostname } : {}),
      },
      (res) => {
        const remoteIp = res.socket?.remoteAddress;
        if (remoteIp && isBlockedIp(remoteIp)) {
          res.destroy();
          reject(new DatasheetError(502, "upstream_error", "Connected remote address is prohibited."));
          return;
        }
        const resHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === "string") resHeaders.set(k, v);
          else if (Array.isArray(v)) resHeaders.set(k, v.join(", "));
        }
        const body = Readable.toWeb(res) as ReadableStream<Uint8Array>;
        resolve(new Response(body, { status: res.statusCode ?? 502, headers: resHeaders }));
      },
    );

    req.on("socket", (socket) => {
      socket.on("connect", () => {
        if (socket.remoteAddress && isBlockedIp(socket.remoteAddress)) {
          req.destroy(new DatasheetError(502, "upstream_error", "Connected remote address is prohibited."));
        }
      });
    });

    req.on("error", (err) => reject(err));
    req.end();
  });
}

async function downloadDatasheetPdf(initialUrl: string, signal: AbortSignal, deps: DownloadDeps = {}): Promise<{ bytes: Uint8Array; finalHost: string }> {
  let current = await assertSafeUrl(initialUrl, deps.skipDnsCheck);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const combinedSignal = AbortSignal.any([signal, timeoutSignal]);
    const reqHeaders = {
      Accept: "application/pdf, application/octet-stream;q=0.9, */*;q=0.5",
      "User-Agent": "OpenwellLabs-PCB-Studio/1.0",
    };
    let res: Response;
    try {
      res = deps.fetchFn
        ? await deps.fetchFn(current.url.toString(), {
            method: "GET",
            redirect: "manual",
            signal: combinedSignal,
            headers: reqHeaders,
          })
        : await fetchWithPinnedIp(current, combinedSignal, reqHeaders);
    } catch (err) {
      if (err instanceof DatasheetError) throw err;
      if (signal.aborted) throw err;
      if (timeoutSignal.aborted) {
        throw new DatasheetError(504, "upstream_error", "Timed out downloading the datasheet PDF.");
      }
      throw new DatasheetError(502, "upstream_error", `Failed to download the datasheet PDF: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) {
        throw new DatasheetError(502, "upstream_error", `The datasheet host answered ${res.status} without a redirect target.`);
      }
      if (hop === MAX_REDIRECTS) {
        throw new DatasheetError(502, "upstream_error", "The datasheet link redirected too many times.");
      }
      let nextRaw: string;
      try {
        nextRaw = new URL(location, current.url).toString();
      } catch {
        throw new DatasheetError(502, "upstream_error", "The datasheet redirect target is not a valid URL.");
      }
      current = await assertSafeUrl(nextRaw, deps.skipDnsCheck);
      continue;
    }

    if (res.status === 404) {
      throw new DatasheetError(404, "not_found", "The datasheet PDF could not be found at the supplier's link (HTTP 404).");
    }
    if (res.status === 429) {
      throw new DatasheetError(429, "rate_limited", "The datasheet host rate-limited the request (HTTP 429). Try again shortly.");
    }
    if (!res.ok) {
      throw new DatasheetError(502, "upstream_error", `The datasheet host answered ${res.status}.`);
    }

    const contentType = res.headers.get("content-type");
    if (!isAllowedContentType(contentType)) {
      const mime = contentType?.split(";")[0]?.trim() || "unknown";
      throw new DatasheetError(
        502,
        "upstream_error",
        `The supplier's link (${current.url.hostname}) returned ${mime} instead of a PDF.`,
      );
    }

    let bytes: Uint8Array;
    try {
      bytes = await readPdfBytesWithLimit(res, combinedSignal);
    } catch (err) {
      if (err instanceof DatasheetError) throw err;
      if (signal.aborted) throw err;
      if (timeoutSignal.aborted) {
        throw new DatasheetError(504, "upstream_error", "Timed out downloading the datasheet PDF.");
      }
      throw new DatasheetError(502, "upstream_error", `Failed to read the datasheet PDF: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!hasPdfSignature(bytes)) {
      throw new DatasheetError(502, "upstream_error", "The downloaded datasheet is not a valid PDF document.");
    }
    return { bytes, finalHost: current.url.hostname };
  }

  throw new DatasheetError(502, "upstream_error", "The datasheet link redirected too many times.");
}

function cleanPageText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const TOC_LINE_RE = /^(?:\d+(?:\.\d+)*\.?\s+)?[A-Za-z][A-Za-z0-9\s/()&-]{3,60}\s*(?:\.{2,}|\s{2,})\s*\d{1,3}$/;

function extractToc(pageTexts: string[]): string | null {
  const tocLines: string[] = [];
  for (const text of pageTexts.slice(0, 3)) {
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (TOC_LINE_RE.test(trimmed)) {
        tocLines.push(trimmed);
      }
      if (tocLines.length >= 30) break;
    }
    if (tocLines.length >= 30) break;
  }
  return tocLines.length >= 2 ? tocLines.join("\n") : null;
}

export async function extractPdfPages(bytes: Uint8Array): Promise<{ totalPages: number; pageTexts: string[] }> {
  let pdf;
  try {
    const { getDocumentProxy } = await import("unpdf");
    pdf = await getDocumentProxy(bytes);
  } catch {
    throw new DatasheetError(502, "upstream_error", "The datasheet PDF could not be parsed. It may be damaged or password protected.");
  }
  try {
    const totalPages = pdf.numPages;
    const limit = Math.min(totalPages, MAX_PARSE_PAGES);
    const pageTexts: string[] = [];
    for (let n = 1; n <= limit; n++) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      const raw = content.items
        .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : " ") : ""))
        .join("");
      page.cleanup();
      pageTexts.push(cleanPageText(raw));
    }
    return { totalPages, pageTexts };
  } catch {
    throw new DatasheetError(502, "upstream_error", "Failed to extract text from the datasheet PDF.");
  } finally {
    void pdf.cleanup();
  }
}

const SECTION_PATTERNS: Record<Exclude<DatasheetSection, "overview">, RegExp[]> = {
  pins: [
    /pin\s+(?:configuration|description|function|assignment|connection|definition|information|out|diagram)/i,
    /\bpinout\b/i,
    /terminal\s+(?:function|configuration|description)/i,
    /引脚|管脚|脚位/,
  ],
  ratings: [
    /absolute\s+maximum\s+ratings?/i,
    /recommended\s+operating\s+conditions?/i,
    /electrical\s+characteristics?/i,
    /thermal\s+(?:information|characteristics?|resistance)/i,
    /极限参数|推荐工作条件|电气特性/,
  ],
  application: [
    /typical\s+application/i,
    /application\s+(?:information|circuit|note|schematic)/i,
    /reference\s+design/i,
    /pcb\s+layout|layout\s+guidelines/i,
    /典型应用|应用电路|应用信息/,
  ],
};

function findMatchingPages(pageTexts: string[], section: Exclude<DatasheetSection, "overview">): number[] {
  const patterns = SECTION_PATTERNS[section];
  const matches: number[] = [];
  for (let i = 0; i < pageTexts.length; i++) {
    const nonTocText = pageTexts[i]
      .split("\n")
      .filter((line) => !TOC_LINE_RE.test(line.trim()))
      .join("\n");
    if (patterns.some((re) => re.test(nonTocText))) {
      matches.push(i + 1);
      if (matches.length >= MAX_MATCHES) break;
    }
  }
  return matches;
}

function estimateTokens(text: string): number {
  if (!text) return 0;
  // Estimate conservatively: CJK characters cost ~1.5 tokens, ASCII ~1/3.
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const nonCjk = text.length - cjk;
  return Math.ceil(nonCjk / 3 + cjk * 1.5);
}

function cutAtBoundary(text: string, maxLen: number): number {
  if (text.length <= maxLen) return text.length;
  const nl = text.lastIndexOf("\n", maxLen);
  if (nl > maxLen * 0.5) return nl + 1;
  const sp = text.lastIndexOf(" ", maxLen);
  if (sp > maxLen * 0.5) return sp + 1;
  return maxLen;
}

export function formatDatasheetSlice(
  cached: CachedDatasheet,
  options: { section: DatasheetSection | "page"; page?: number; offset?: number },
): DatasheetResponse {
  const { section, page, offset = 0 } = options;
  const notes: string[] = [`Read from ${cached.sourceHost}.`];
  const hasAnyText = cached.pageTexts.some((t) => t.trim().length > 0);
  if (!hasAnyText) {
    notes.push("This PDF has no extractable text (it may be a scanned image PDF).");
    return {
      lcsc: cached.lcsc,
      mpn: cached.mpn,
      section,
      totalPages: cached.totalPages,
      pages: [],
      matches: [],
      ...(section === "overview" ? { toc: null } : {}),
      found: false,
      more: null,
      estimatedTokens: 0,
      notes,
      fetchedAt: new Date(cached.at).toISOString(),
    };
  }

  let matches: number[] = [];
  let found = true;
  let startPage = page ?? 1;

  if (section !== "overview" && section !== "page") {
    matches = findMatchingPages(cached.pageTexts, section);
    if (matches.length === 0) {
      found = false;
      notes.push(`No heading for "${section}" was found in this datasheet.`);
      return {
        lcsc: cached.lcsc,
        mpn: cached.mpn,
        section,
        totalPages: cached.totalPages,
        pages: [],
        matches: [],
        found: false,
        more: null,
        estimatedTokens: 0,
        notes,
        fetchedAt: new Date(cached.at).toISOString(),
      };
    }
    if (page === undefined) {
      startPage = matches[0];
    } else {
      startPage = matches.find((m) => m >= page) ?? page;
    }
  }

  if (startPage < 1 || startPage > cached.pageTexts.length) {
    notes.push(`Requested page ${startPage} is outside the ${cached.totalPages} pages of this datasheet.`);
    return {
      lcsc: cached.lcsc,
      mpn: cached.mpn,
      section,
      totalPages: cached.totalPages,
      pages: [],
      matches,
      ...(section === "overview" ? { toc: cached.toc } : {}),
      found,
      more: null,
      estimatedTokens: 0,
      notes,
      fetchedAt: new Date(cached.at).toISOString(),
    };
  }

  const pages: { page: number; text: string }[] = [];
  let remaining = MAX_CHARS_PER_CALL;
  let more: { page: number; offset?: number } | null = null;
  let currentOffset = offset;

  for (let p = startPage; p <= cached.pageTexts.length; p++) {
    const fullText = cached.pageTexts[p - 1] ?? "";
    const slice = currentOffset > 0 ? fullText.slice(currentOffset) : fullText;
    if (!slice && p === startPage && currentOffset > 0) {
      currentOffset = 0;
      continue;
    }
    if (slice.length <= remaining) {
      pages.push({ page: p, text: slice });
      remaining -= slice.length;
      currentOffset = 0;
      if (remaining < 400 && p < cached.pageTexts.length) {
        more = { page: p + 1 };
        break;
      }
    } else if (pages.length === 0) {
      const cut = cutAtBoundary(slice, remaining);
      pages.push({ page: p, text: slice.slice(0, cut) });
      notes.push(`Page ${p} was cut to fit the token budget; pass offset ${currentOffset + cut} to continue.`);
      more = { page: p, offset: currentOffset + cut };
      break;
    } else {
      more = { page: p };
      break;
    }
  }

  if (cached.totalPages > cached.pageTexts.length) {
    notes.push(`Only the first ${cached.pageTexts.length} of ${cached.totalPages} pages were indexed.`);
  }

  const toc = section === "overview" ? cached.toc : undefined;
  const totalCharsText = pages.map((p) => p.text).join("\n") + (toc ?? "");

  return {
    lcsc: cached.lcsc,
    mpn: cached.mpn,
    section,
    totalPages: cached.totalPages,
    pages,
    matches,
    ...(toc !== undefined ? { toc } : {}),
    found,
    more,
    estimatedTokens: estimateTokens(totalCharsText),
    notes,
    fetchedAt: new Date(cached.at).toISOString(),
  };
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal, onCancel?: () => void): Promise<T> {
  if (signal.aborted) {
    onCancel?.();
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      onCancel?.();
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export async function fetchPartDatasheet(
  rawCode: string,
  options: { section?: string | null; page?: number; offset?: number } = {},
  signal: AbortSignal = new AbortController().signal,
  deps: DownloadDeps & { lookupPart?: typeof fetchSupplierPart } = {},
): Promise<DatasheetResponse> {
  const lcsc = normalizeLcsc(rawCode);
  if (!lcsc) {
    throw new DatasheetError(400, "invalid_request", "Invalid LCSC part code.");
  }
  if (signal.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  let section: DatasheetSection | "page" = "overview";
  if (options.section) {
    if (!VALID_SECTIONS.has(options.section as DatasheetSection)) {
      throw new DatasheetError(400, "invalid_request", `Invalid datasheet section "${options.section}".`);
    }
    section = options.section as DatasheetSection;
  } else if (options.page !== undefined) {
    section = "page";
  }

  if (options.page !== undefined && (!Number.isInteger(options.page) || options.page < 1)) {
    throw new DatasheetError(400, "invalid_request", "Invalid page number.");
  }
  if (options.offset !== undefined && (!Number.isInteger(options.offset) || options.offset < 0)) {
    throw new DatasheetError(400, "invalid_request", "Invalid offset.");
  }

  const cached = datasheetCache.get(lcsc);
  if (cached && Date.now() - cached.at < DATASHEET_TTL_MS) {
    return formatDatasheetSlice(cached, { section, page: options.page, offset: options.offset });
  }

  let inflight = inFlightDatasheets.get(lcsc);
  if (!inflight) {
    const lookupPart = deps.lookupPart ?? fetchSupplierPart;
    const controller = new AbortController();
    const entryObj: InFlightEntry = {
      waiters: 0,
      controller,
      promise: (async (): Promise<CachedDatasheet> => {
        const part = await lookupPart(lcsc);
        if (!part) {
          throw new DatasheetError(404, "not_found", `Part ${lcsc} not found.`);
        }
        if (!part.datasheet) {
          throw new DatasheetError(404, "not_found", `The supplier's record for ${lcsc} links no datasheet.`);
        }
        const { bytes, finalHost } = await downloadDatasheetPdf(part.datasheet, controller.signal, deps);
        const { totalPages, pageTexts } = await extractPdfPages(bytes);
        const entry: CachedDatasheet = {
          at: Date.now(),
          lcsc,
          mpn: part.mpn ?? null,
          totalPages,
          pageTexts,
          toc: extractToc(pageTexts),
          sourceHost: finalHost,
        };
        datasheetCache.set(lcsc, entry);
        return entry;
      })().finally(() => {
        inFlightDatasheets.delete(lcsc);
      }),
    };
    inflight = entryObj;
    inFlightDatasheets.set(lcsc, inflight);
  }

  inflight.waiters++;
  let decremented = false;
  const releaseWaiter = () => {
    if (decremented) return;
    decremented = true;
    inflight!.waiters--;
    if (inflight!.waiters <= 0) {
      inflight!.controller.abort();
    }
  };

  try {
    const entry = await raceWithAbort(inflight.promise, signal, releaseWaiter);
    return formatDatasheetSlice(entry, { section, page: options.page, offset: options.offset });
  } finally {
    if (!decremented) {
      decremented = true;
      inflight.waiters--;
    }
  }
}
