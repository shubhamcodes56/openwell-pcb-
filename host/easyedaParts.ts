import { pinRole } from "../src/model/supplier/roles.js";
import type {
  PartCandidate,
  PartSearchResponse,
  SupplierLand,
  SupplierPad,
  SupplierPart,
  SupplierPin,
} from "./contract";

const EASYEDA_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  Referer: "https://easyeda.com/",
};

const TEN_MIL_TO_MM = 0.254;
const MAX_CANDIDATES = 8;
const PART_TTL_MS = 30 * 60_000;
const SEARCH_TTL_MS = 5 * 60_000;
const MAX_EASYEDA_CONCURRENCY = 3;

const partCache = new Map<string, { at: number; data: SupplierPart }>();
const inFlightParts = new Map<string, Promise<SupplierPart | null>>();
const searchCache = new Map<string, { at: number; data: PartSearchResponse }>();

let activeFetches = 0;
const waitQueue: Array<() => void> = [];

async function withEasyEdaSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeFetches >= MAX_EASYEDA_CONCURRENCY) {
    await new Promise<void>((resolve) => waitQueue.push(resolve));
  }
  activeFetches++;
  try {
    return await fn();
  } finally {
    activeFetches--;
    const next = waitQueue.shift();
    if (next) next();
  }
}

interface JlcComponentHit {
  lcsc?: number | string;
  mfr?: string;
  package?: string;
  description?: string;
  stock?: number;
}

interface EasyEdaResult {
  title?: string;
  description?: string;
  szlcsc?: {
    number?: string;
    stock?: number;
    url?: string;
  };
  lcsc?: {
    number?: string;
    stock?: number;
    url?: string;
  };
  dataStr?: {
    head?: { c_para?: Record<string, string> };
    shape?: unknown[];
  };
  packageDetail?: {
    title?: string;
    dataStr?: {
      head?: {
        x?: number | string;
        y?: number | string;
        c_para?: Record<string, string>;
      };
      shape?: unknown[];
    };
  };
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

function normalizeKey(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function normalizeLcsc(raw: string | number | undefined): string {
  const digits = String(raw ?? "").trim().replace(/^C/i, "");
  return /^\d+$/.test(digits) ? `C${digits}` : "";
}

function classifyMatch(query: string, mpn: string, lcsc: string): PartCandidate["match"] {
  const q = normalizeKey(query);
  const m = normalizeKey(mpn);
  if (!q) return "related";
  if (q === normalizeKey(lcsc) || q === m) return "exact";
  if (m.startsWith(q)) return "prefix";
  return "related";
}

function parseEasyEdaPins(shapes: unknown[] | undefined): SupplierPin[] | null {
  if (!Array.isArray(shapes)) return null;
  const seen = new Set<string>();
  const pins: SupplierPin[] = [];

  for (const raw of shapes) {
    if (typeof raw !== "string" || !raw.startsWith("P~")) continue;
    const segs = raw.split("^^");
    const head = segs[0]?.split("~") ?? [];
    const nameSeg = segs[3]?.split("~") ?? [];
    const numSeg = segs[4]?.split("~") ?? [];

    const num = (head[3] || numSeg[4] || "").trim();
    const name = (nameSeg[4] || "").trim();
    if (!num || seen.has(num)) continue;
    seen.add(num);
    pins.push({
      number: num,
      name: name || num,
      aliases: [],
      role: pinRole(name || num),
    });
  }

  if (pins.length === 0) return null;
  // Treat purely numeric/unnamed pin lists (like 1, 2 on passives) as unnamed pinouts.
  const hasNamedPin = pins.some((p) => p.name && p.name !== p.number && !/^\d+$/.test(p.name));
  return hasNamedPin ? pins : null;
}

function parsePointsList(raw: string | undefined, originX: number, originY: number): { x: number; y: number }[] {
  if (!raw) return [];
  const nums = raw
    .trim()
    .split(/[\s,]+/)
    .map(Number)
    .filter((n) => Number.isFinite(n));
  const pts: { x: number; y: number }[] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    pts.push({
      x: r3((nums[i] - originX) * TEN_MIL_TO_MM),
      y: r3((originY - nums[i + 1]) * TEN_MIL_TO_MM),
    });
  }
  return pts;
}

function parseEasyEdaLand(
  pkgData: EasyEdaResult["packageDetail"] | undefined,
  lcsc: string,
  pins: SupplierPin[] | null,
): SupplierLand | null {
  const ds = pkgData?.dataStr;
  if (!ds || !Array.isArray(ds.shape)) return null;

  const originX = Number(ds.head?.x ?? 0) || 0;
  const originY = Number(ds.head?.y ?? 0) || 0;
  const pads: SupplierPad[] = [];
  const silk: { x: number; y: number }[][] = [];
  const pinRoleByNumber = new Map((pins ?? []).map((p) => [p.number, p.role]));

  for (const raw of ds.shape) {
    if (typeof raw !== "string") continue;
    if (raw.startsWith("PAD~")) {
      const f = raw.split("~");
      const rawShape = (f[1] || "RECT").toUpperCase();
      const x = r3((Number(f[2] || 0) - originX) * TEN_MIL_TO_MM);
      const y = r3((originY - Number(f[3] || 0)) * TEN_MIL_TO_MM);
      let width = r3(Math.abs(Number(f[4] || 0)) * TEN_MIL_TO_MM);
      let height = r3(Math.abs(Number(f[5] || 0)) * TEN_MIL_TO_MM);
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) continue;

      const rot = ((Number(f[11] || 0) % 360) + 360) % 360;
      const holeR = Number(f[9] || 0);
      const holeDiameter = holeR > 0 ? r3(holeR * 2 * TEN_MIL_TO_MM) : undefined;
      const slotRaw = Number(f[13] || 0);
      const slotLength = holeDiameter && slotRaw > 0 ? r3(slotRaw * TEN_MIL_TO_MM) : undefined;
      const layerCode = (f[6] || "1").trim();
      const layer: SupplierPad["layer"] =
        holeDiameter || layerCode === "11" ? "through" : layerCode === "2" ? "bottom" : "top";
      const padNum = (f[8] || "").trim();
      const plated = f[15] === "N" ? false : undefined;
      const rawPts = parsePointsList(f[10], originX, originY);

      if (Math.abs(rot - 90) < 1 || Math.abs(rot - 270) < 1) {
        [width, height] = [height, width];
      }

      let shape: SupplierPad["shape"] = "rect";
      if (rawShape === "ELLIPSE") shape = Math.abs(width - height) < 0.02 ? "circle" : "oval";
      else if (rawShape === "OVAL") shape = "oval";
      else if (rawShape === "POLYGON") shape = "polygon";

      const needsPolygonPts = shape === "polygon" || (rot !== 0 && Math.abs(rot % 90) > 1 && rawPts.length >= 3);
      const pad: SupplierPad = {
        number: padNum,
        shape: needsPolygonPts ? "polygon" : shape,
        x,
        y,
        width,
        height,
        layer,
        ...(needsPolygonPts && rawPts.length >= 3 ? { points: rawPts } : {}),
        ...(holeDiameter ? { holeDiameter } : {}),
        ...(slotLength ? { slotLength } : {}),
        ...(plated === false ? { plated: false } : {}),
        ...(pinRoleByNumber.get(padNum) === "exposed_pad" ? { exposed: true } : {}),
      };
      pads.push(pad);
    } else if (raw.startsWith("TRACK~")) {
      const f = raw.split("~");
      if ((f[2] || "").trim() === "3") {
        const pts = parsePointsList(f[4], originX, originY);
        if (pts.length >= 2) silk.push(pts);
      }
    }
  }

  if (pads.length === 0) return null;
  return { pads, silk, from: lcsc };
}

export async function fetchSupplierPart(lcscRaw: string): Promise<SupplierPart | null> {
  const lcsc = normalizeLcsc(lcscRaw);
  if (!lcsc) return null;

  const cached = partCache.get(lcsc);
  if (cached && Date.now() - cached.at < PART_TTL_MS) {
    return cached.data;
  }

  const inflight = inFlightParts.get(lcsc);
  if (inflight) return inflight;

  const promise = (async (): Promise<SupplierPart | null> => {
    const url = `https://easyeda.com/api/products/${lcsc}/components?version=6.4.19.5`;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await withEasyEdaSlot(() => fetch(url, { headers: EASYEDA_HEADERS }));
        if (res.status === 429 || res.status >= 500) {
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 250));
            continue;
          }
          return null;
        }
        if (!res.ok) return null;

        const json = (await res.json()) as { success?: boolean; result?: EasyEdaResult | null };
        const r = json.result;
        if (!r || typeof r !== "object") return null;

        const symPara = r.dataStr?.head?.c_para ?? {};
        const pkgPara = r.packageDetail?.dataStr?.head?.c_para ?? {};
        const mpn = (symPara["Manufacturer Part"] || r.title || lcsc).trim();
        const manufacturer = symPara.Manufacturer?.trim() || null;
        const pkg = (pkgPara.package || symPara.package || r.packageDetail?.title || "").trim() || null;
        const stock =
          typeof r.szlcsc?.stock === "number"
            ? r.szlcsc.stock
            : typeof r.lcsc?.stock === "number"
              ? r.lcsc.stock
              : null;
        const pins = parseEasyEdaPins(r.dataStr?.shape);
        const land = parseEasyEdaLand(r.packageDetail, lcsc, pins);
        const datasheet =
          symPara.link?.trim() || r.szlcsc?.url?.trim() || r.lcsc?.url?.trim() || null;

        const part: SupplierPart = {
          lcsc,
          mpn,
          manufacturer,
          package: pkg,
          description: r.description?.trim() || null,
          datasheet,
          stock,
          pins,
          land,
          model3d: null,
          provenance: {
            source: "easyeda",
            fetchedAt: new Date().toISOString(),
            confidence: "single_source",
            vendors: 1,
            references: [lcsc],
            disputes: [],
            attribution: "LCSC / EasyEDA (easyeda.com)",
          },
        };
        partCache.set(lcsc, { at: Date.now(), data: part });
        return part;
      } catch {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 200));
          continue;
        }
        return null;
      }
    }
    return null;
  })().finally(() => {
    inFlightParts.delete(lcsc);
  });

  inFlightParts.set(lcsc, promise);
  return promise;
}

export async function searchSupplierParts(queryRaw: string): Promise<PartSearchResponse> {
  const query = queryRaw.trim();
  const cacheKey = query.toLowerCase();
  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() - cached.at < SEARCH_TTL_MS) {
    return cached.data;
  }

  const hits = new Map<string, JlcComponentHit>();

  if (/^C\d{3,}$/i.test(query)) {
    const code = normalizeLcsc(query);
    if (code) hits.set(code, { lcsc: code });
  }

  try {
    const res = await fetch(
      `https://jlcsearch.tscircuit.com/components/list.json?search=${encodeURIComponent(query)}`,
      { headers: { Accept: "application/json" } },
    );
    if (res.ok) {
      const json = (await res.json()) as { components?: JlcComponentHit[] };
      for (const item of json.components ?? []) {
        const code = normalizeLcsc(item.lcsc);
        if (code && !hits.has(code)) hits.set(code, { ...item, lcsc: code });
        if (hits.size >= MAX_CANDIDATES) break;
      }
    }
  } catch {
    // Keep any direct LCSC hit if search fails
  }

  const entries = [...hits.entries()].slice(0, MAX_CANDIDATES);
  const resolved = await Promise.all(
    entries.map(async ([lcsc, item]) => {
      const detail = await fetchSupplierPart(lcsc);
      const mpn = detail?.mpn || item.mfr?.trim() || lcsc;
      const candidate: PartCandidate = {
        lcsc,
        mpn,
        manufacturer: detail?.manufacturer ?? null,
        package: detail?.package ?? item.package?.trim() ?? null,
        description: detail?.description ?? item.description?.trim() ?? null,
        stock: detail?.stock ?? (typeof item.stock === "number" ? item.stock : null),
        match: classifyMatch(query, mpn, lcsc),
        pinCount: detail?.pins ? detail.pins.length : detail?.land ? detail.land.pads.length : null,
        hasVendorPinout: detail ? Boolean(detail.pins && detail.pins.length > 0) : null,
        hasVendorLand: detail ? Boolean(detail.land && detail.land.pads.length > 0) : null,
        pins: detail?.pins ?? null,
      };
      return candidate;
    }),
  );

  const matchRank = { exact: 0, prefix: 1, related: 2 };
  resolved.sort(
    (a, b) =>
      matchRank[a.match] - matchRank[b.match] ||
      Number(Boolean(b.hasVendorPinout)) - Number(Boolean(a.hasVendorPinout)) ||
      (b.stock ?? -1) - (a.stock ?? -1),
  );

  const response: PartSearchResponse = {
    query,
    candidates: resolved,
    source: "easyeda",
    fetchedAt: new Date().toISOString(),
    attribution: "LCSC / EasyEDA (easyeda.com)",
  };
  const hasUnread = resolved.some((c) => c.hasVendorPinout === null);
  if (!hasUnread || resolved.length === 0) {
    searchCache.set(cacheKey, { at: Date.now(), data: response });
  }
  return response;
}
