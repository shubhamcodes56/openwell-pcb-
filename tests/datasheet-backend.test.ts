import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupplierPart } from "../host/contract.js";
import {
  clearDatasheetCacheForTests,
  DatasheetError,
  fetchPartDatasheet,
  isBlockedIp,
  isTrustedDatasheetHost,
} from "../host/datasheet.js";
import { handlePartDatasheetRequest } from "../host/proxyCore.js";
import { GET as vercelDatasheetGet } from "../api/v1/parts/[lcsc]/datasheet.js";
import { executeTool } from "../src/ai/tools";
import { createProject } from "../src/model/ops";

/**
 * Build a minimal, spec-valid PDF 1.4 document in memory with one page per entry in `pagesLines`.
 * Each page's lines are rendered using Helvetica so `unpdf` extracts real text.
 */
function buildPdf(pagesLines: string[][]): Uint8Array {
  const objects: string[] = [];
  const pageObjNums: number[] = [];
  const fontObjNum = 3;

  // 1: Catalog, 2: Pages, 3: Font
  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  objects.push(""); // placeholder for 2 0 obj (Pages)
  objects.push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");

  let nextObj = 4;
  for (const lines of pagesLines) {
    const pageObj = nextObj++;
    const contentObj = nextObj++;
    pageObjNums.push(pageObj);

    const streamOps = lines
      .map((line, idx) => {
        const escaped = line.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
        return idx === 0 ? `(${escaped}) Tj` : `0 -16 Td (${escaped}) Tj`;
      })
      .join("\n");
    const stream = lines.length > 0 ? `BT\n/F1 12 Tf\n72 720 Td\n${streamOps}\nET\n` : "";

    objects.push(
      `${pageObj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontObjNum} 0 R >> >> /Contents ${contentObj} 0 R >>\nendobj\n`,
    );
    objects.push(`${contentObj} 0 obj\n<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}endstream\nendobj\n`);
  }

  objects[1] = `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pageObjNums.length} >>\nendobj\n`;

  let out = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += obj;
  }
  const xrefOffset = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n`;
  out += "0000000000 65535 f \n";
  for (let i = 1; i < offsets.length; i++) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, "latin1"));
}

const samplePart = (over: Partial<SupplierPart> = {}): SupplierPart => ({
  lcsc: "C6186",
  mpn: "AMS1117-3.3",
  manufacturer: "Advanced Monolithic Systems",
  package: "SOT-223",
  description: "1A Low Dropout Voltage Regulator",
  datasheet: "https://atta.szlcsc.com/upload/public/pdf/source/ams1117.pdf",
  stock: 5000,
  pins: null,
  land: null,
  provenance: {
    source: "easyeda",
    fetchedAt: "2026-12-18T00:00:00.000Z",
    confidence: "single_source",
    vendors: 1,
    references: ["C6186"],
    disputes: [],
    attribution: "LCSC / EasyEDA (easyeda.com)",
  },
  ...over,
});

const SAMPLE_PDF = buildPdf([
  [
    "AMS1117-3.3 1A Low Dropout Voltage Regulator",
    "1. Features ................................. 1",
    "2. Pin Configuration ........................ 2",
    "3. Absolute Maximum Ratings ................. 3",
    "4. Typical Application ...................... 4",
  ],
  [
    "Pin Configuration and Functions",
    "1 | GND/ADJ | Ground or adjust",
    "2 | VOUT | Regulated output voltage",
    "3 | VIN | Input supply voltage",
    "TAB | VOUT | Thermal tab connected to VOUT",
  ],
  [
    "Absolute Maximum Ratings",
    "Input Supply Voltage VIN: 15 V",
    "Operating Junction Temperature: -40 C to 125 C",
    "Recommended Operating Conditions: VIN 4.75 V to 12 V",
    "Thermal Resistance RthetaJA: 90 C/W",
  ],
  [
    "Typical Application Circuit",
    "Use 10uF tantalum or ceramic capacitor on VIN and 22uF on VOUT.",
  ],
]);

describe("datasheet SSRF & host validation", () => {
  it("blocks private, loopback, link-local, metadata, and IPv6 local addresses", () => {
    expect(isBlockedIp("127.0.0.1")).toBe(true);
    expect(isBlockedIp("10.0.0.1")).toBe(true);
    expect(isBlockedIp("172.16.0.1")).toBe(true);
    expect(isBlockedIp("192.168.1.10")).toBe(true);
    expect(isBlockedIp("169.254.169.254")).toBe(true);
    expect(isBlockedIp("0.0.0.0")).toBe(true);
    expect(isBlockedIp("::1")).toBe(true);
    expect(isBlockedIp("fe80::1")).toBe(true);
    expect(isBlockedIp("fc00::1")).toBe(true);
    expect(isBlockedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedIp("::ffff:7f00:1")).toBe(true);
    expect(isBlockedIp("::ffff:a9fe:a9fe")).toBe(true);
    expect(isBlockedIp("93.184.216.34")).toBe(false);
  });

  it("permits trusted supplier/vendor hosts and rejects untrusted or local hosts", () => {
    expect(isTrustedDatasheetHost("atta.szlcsc.com")).toBe(true);
    expect(isTrustedDatasheetHost("datasheet.lcsc.com")).toBe(true);
    expect(isTrustedDatasheetHost("www.ti.com")).toBe(true);
    expect(isTrustedDatasheetHost("www.bosch-sensortec.com")).toBe(true);

    expect(isTrustedDatasheetHost("localhost")).toBe(false);
    expect(isTrustedDatasheetHost("127.0.0.1")).toBe(false);
    expect(isTrustedDatasheetHost("169.254.169.254")).toBe(false);
    expect(isTrustedDatasheetHost("metadata.google.internal")).toBe(false);
    expect(isTrustedDatasheetHost("evil.example")).toBe(false);
    expect(isTrustedDatasheetHost("lcsc.com.evil.example")).toBe(false);
  });
});

describe("fetchPartDatasheet", () => {
  beforeEach(() => {
    clearDatasheetCacheForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("retrieves and extracts overview, TOC, pins, ratings, application, and page slices from a valid PDF", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => {
      return new Response(new Uint8Array(SAMPLE_PDF), {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      });
    });

    const overview = await fetchPartDatasheet(
      "C6186",
      { section: "overview" },
      new AbortController().signal,
      { lookupPart: async () => samplePart(), fetchFn, skipDnsCheck: true },
    );
    expect(overview.lcsc).toBe("C6186");
    expect(overview.mpn).toBe("AMS1117-3.3");
    expect(overview.totalPages).toBe(4);
    expect(overview.pages[0].page).toBe(1);
    expect(overview.pages[0].text).toContain("AMS1117-3.3");
    expect(overview.toc).toContain("2. Pin Configuration");
    expect(overview.found).toBe(true);

    // Subsequent section requests reuse the cache without another PDF download.
    const pins = await fetchPartDatasheet(
      "C6186",
      { section: "pins" },
      new AbortController().signal,
      { lookupPart: async () => samplePart(), fetchFn, skipDnsCheck: true },
    );
    expect(pins.matches).toEqual([2]);
    expect(pins.pages[0].page).toBe(2);
    expect(pins.pages[0].text).toContain("GND/ADJ");

    const ratings = await fetchPartDatasheet(
      "C6186",
      { section: "ratings" },
      new AbortController().signal,
      { lookupPart: async () => samplePart(), fetchFn, skipDnsCheck: true },
    );
    expect(ratings.matches).toEqual([3]);
    expect(ratings.pages[0].text).toContain("Input Supply Voltage VIN: 15 V");

    const app = await fetchPartDatasheet(
      "C6186",
      { section: "application" },
      new AbortController().signal,
      { lookupPart: async () => samplePart(), fetchFn, skipDnsCheck: true },
    );
    expect(app.matches).toEqual([4]);
    expect(app.pages[0].text).toContain("22uF on VOUT");

    const byPage = await fetchPartDatasheet(
      "C6186",
      { page: 3 },
      new AbortController().signal,
      { lookupPart: async () => samplePart(), fetchFn, skipDnsCheck: true },
    );
    expect(byPage.section).toBe("page");
    expect(byPage.pages[0].page).toBe(3);

    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("handles missing part and missing datasheet URL", async () => {
    await expect(
      fetchPartDatasheet("C999999", {}, new AbortController().signal, {
        lookupPart: async () => null,
        skipDnsCheck: true,
      }),
    ).rejects.toMatchObject({ status: 404, message: "Part C999999 not found." });

    await expect(
      fetchPartDatasheet("C1", {}, new AbortController().signal, {
        lookupPart: async () => samplePart({ lcsc: "C1", datasheet: null }),
        skipDnsCheck: true,
      }),
    ).rejects.toMatchObject({ status: 404, message: "The supplier's record for C1 links no datasheet." });
  });

  it("rejects HTTP 404, 429, and 5xx responses without caching failures", async () => {
    for (const [status, expectedStatus] of [
      [404, 404],
      [429, 429],
      [503, 502],
    ] as const) {
      clearDatasheetCacheForTests();
      const fetchFn = vi.fn<typeof fetch>(async () => new Response("err", { status }));
      await expect(
        fetchPartDatasheet("C6186", {}, new AbortController().signal, {
          lookupPart: async () => samplePart(),
          fetchFn,
          skipDnsCheck: true,
        }),
      ).rejects.toMatchObject({ status: expectedStatus });
    }
  });

  it("rejects invalid content types and non-PDF payloads", async () => {
    const htmlFetch = vi.fn<typeof fetch>(async () => {
      return new Response("<html><body>Not a PDF</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    });
    await expect(
      fetchPartDatasheet("C6186", {}, new AbortController().signal, {
        lookupPart: async () => samplePart(),
        fetchFn: htmlFetch,
        skipDnsCheck: true,
      }),
    ).rejects.toThrow(/text\/html instead of a PDF/);

    const badMagicFetch = vi.fn<typeof fetch>(async () => {
      return new Response("NOT-A-PDF-HEADER", {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      });
    });
    await expect(
      fetchPartDatasheet("C6186", {}, new AbortController().signal, {
        lookupPart: async () => samplePart(),
        fetchFn: badMagicFetch,
        skipDnsCheck: true,
      }),
    ).rejects.toThrow(/not a valid PDF document/);
  });

  it("rejects malformed PDFs that fail PDF parsing", async () => {
    const malformedFetch = vi.fn<typeof fetch>(async () => {
      return new Response("%PDF-1.4\ncorrupted-xref-and-objects", {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      });
    });
    await expect(
      fetchPartDatasheet("C6186", {}, new AbortController().signal, {
        lookupPart: async () => samplePart(),
        fetchFn: malformedFetch,
        skipDnsCheck: true,
      }),
    ).rejects.toThrow(/could not be parsed/i);
  });

  it("rejects oversized PDFs by Content-Length and by streamed byte count", async () => {
    const headerBigFetch = vi.fn<typeof fetch>(async () => {
      return new Response("", {
        status: 200,
        headers: {
          "Content-Type": "application/pdf",
          "Content-Length": String(20 * 1024 * 1024),
        },
      });
    });
    await expect(
      fetchPartDatasheet("C6186", {}, new AbortController().signal, {
        lookupPart: async () => samplePart(),
        fetchFn: headerBigFetch,
        skipDnsCheck: true,
      }),
    ).rejects.toThrow(/exceeds the 15 MB size limit/);

    const streamBigFetch = vi.fn<typeof fetch>(async () => {
      const chunk = new Uint8Array(6 * 1024 * 1024);
      chunk.set(Buffer.from("%PDF-1.4\n"), 0);
      let count = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (count < 3) {
            count++;
            controller.enqueue(chunk);
          } else {
            controller.close();
          }
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      });
    });
    await expect(
      fetchPartDatasheet("C6186", {}, new AbortController().signal, {
        lookupPart: async () => samplePart(),
        fetchFn: streamBigFetch,
        skipDnsCheck: true,
      }),
    ).rejects.toThrow(/exceeds the 15 MB size limit/);
  });

  it("rejects untrusted URLs and redirects to prohibited destinations", async () => {
    for (const badUrl of [
      "https://evil.example/datasheet.pdf",
      "http://127.0.0.1/secret.pdf",
      "http://localhost/secret.pdf",
      "http://169.254.169.254/latest/meta-data",
      "https://user:pass@atta.szlcsc.com/a.pdf",
      "file:///etc/passwd",
    ]) {
      clearDatasheetCacheForTests();
      const fetchFn = vi.fn<typeof fetch>();
      await expect(
        fetchPartDatasheet("C6186", {}, new AbortController().signal, {
          lookupPart: async () => samplePart({ datasheet: badUrl }),
          fetchFn,
          skipDnsCheck: true,
        }),
      ).rejects.toBeInstanceOf(DatasheetError);
      expect(fetchFn).not.toHaveBeenCalled();
    }

    for (const redirectTarget of [
      "http://169.254.169.254/latest/meta-data",
      "http://localhost:8080/internal",
      "https://evil.example/payload.pdf",
    ]) {
      clearDatasheetCacheForTests();
      const fetchFn = vi.fn<typeof fetch>(async () => {
        return new Response(null, { status: 302, headers: { Location: redirectTarget } });
      });
      await expect(
        fetchPartDatasheet("C6186", {}, new AbortController().signal, {
          lookupPart: async () => samplePart(),
          fetchFn,
          skipDnsCheck: true,
        }),
      ).rejects.toBeInstanceOf(DatasheetError);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    }
  });

  it("handles AbortSignal cancellation and network timeouts", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      fetchPartDatasheet("C6186", {}, preAborted.signal, {
        lookupPart: async () => samplePart(),
        skipDnsCheck: true,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    const midController = new AbortController();
    const slowFetch = vi.fn<typeof fetch>((_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });
    const pending = fetchPartDatasheet("C6186", {}, midController.signal, {
      lookupPart: async () => samplePart(),
      fetchFn: slowFetch,
      skipDnsCheck: true,
    });
    midController.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });

    clearDatasheetCacheForTests();
    const timeoutFetch = vi.fn<typeof fetch>(async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    await expect(
      fetchPartDatasheet("C6186", {}, new AbortController().signal, {
        lookupPart: async () => samplePart(),
        fetchFn: timeoutFetch,
        skipDnsCheck: true,
      }),
    ).rejects.toThrow(/Failed to download the datasheet PDF/);
  });

  it("returns explicit limitation when PDF has no extractable text (scanned PDF)", async () => {
    const blankPdf = buildPdf([[]]);
    const fetchFn = vi.fn<typeof fetch>(async () => {
      return new Response(new Uint8Array(blankPdf), {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      });
    });

    const res = await fetchPartDatasheet(
      "C6186",
      { section: "overview" },
      new AbortController().signal,
      { lookupPart: async () => samplePart(), fetchFn, skipDnsCheck: true },
    );
    expect(res.found).toBe(false);
    expect(res.pages).toEqual([]);
    expect(res.notes.join(" ")).toContain("no extractable text");
  });

  it("deduplicates concurrent requests for the same LCSC part", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return new Response(new Uint8Array(SAMPLE_PDF), {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      });
    });
    const lookupPart = vi.fn(async () => samplePart());

    const [a, b, c] = await Promise.all([
      fetchPartDatasheet("C6186", { section: "overview" }, new AbortController().signal, { lookupPart, fetchFn, skipDnsCheck: true }),
      fetchPartDatasheet("C6186", { section: "pins" }, new AbortController().signal, { lookupPart, fetchFn, skipDnsCheck: true }),
      fetchPartDatasheet("C6186", { section: "ratings" }, new AbortController().signal, { lookupPart, fetchFn, skipDnsCheck: true }),
    ]);

    expect(lookupPart).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(a.pages[0].page).toBe(1);
    expect(b.pages[0].page).toBe(2);
    expect(c.pages[0].page).toBe(3);
  });

  it("integrates with read_datasheet AI tool and API handlers", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => {
      return new Response(new Uint8Array(SAMPLE_PDF), {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      });
    });

    const parts = {
      search: async () => ({ query: "AMS1117", candidates: [], source: "easyeda" as const, fetchedAt: "", attribution: "" }),
      part: async () => samplePart(),
      datasheet: (lcsc: string, req: { section?: string; page?: number; offset?: number }, signal?: AbortSignal) =>
        fetchPartDatasheet(lcsc, req, signal, { lookupPart: async () => samplePart(), fetchFn, skipDnsCheck: true }),
    };

    const project = createProject("t");
    const out = await executeTool(project, () => project, "read_datasheet", { lcsc: "C6186", section: "pins" }, { parts });
    expect(out.result).toContain("Datasheet of C6186 AMS1117-3.3, 4 pages, section \"pins\".");
    expect(out.isError).toBe(false);
    expect(out.result).toContain("1 | GND/ADJ | Ground or adjust");
    expect(out.result).toContain("Cite as \"datasheet p.N\"");

    // Verify invalid LCSC & section at HTTP handler level
    const badCode = await handlePartDatasheetRequest("bad", new Request("http://127.0.0.1/api/v1/parts/bad/datasheet"));
    expect(badCode.status).toBe(400);

    const badSection = await vercelDatasheetGet(new Request("http://127.0.0.1/api/v1/parts/C6186/datasheet?section=nope"));
    expect(badSection.status).toBe(400);
  });
});
