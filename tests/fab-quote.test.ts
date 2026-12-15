import type { FabQuoteBoard } from "@cherryblossom/api-contract"
import JSZip from "jszip"
import { describe, expect, it, vi } from "vitest"
import { oshParkQuote, pricedAs, quoteBoard } from "../src/export/fabQuote"
import { OSH_PARK_IMPORT_URL, oshParkFiles, oshParkPage, sendToOshPark } from "../src/export/oshPark"
import { pcbwayUpload } from "../src/export/pcbway"
import { built } from "./built"

// The Export dialog's prices: the board as a fab prices it, OSH Park's published prices, the upload that opens the board on OSH Park,
// and what the host is handed to send the board to PCBWay.

const board = (over: Partial<FabQuoteBoard> = {}): FabQuoteBoard => ({
  layers: 2,
  widthMm: 50,
  heightMm: 80,
  thicknessMm: 1.6,
  copperOz: 1,
  finish: "enig",
  maskColor: "purple",
  silkColor: "white",
  minTraceMm: 0.2,
  minSpaceMm: 0.2,
  minHoleMm: 0.3,
  ...over,
})

describe("the board as a fab prices it", () => {
  it("says what a price is for in the board's own settings", () => {
    expect(pricedAs(board())).toBe("2 layers, 1.6 mm, 1 oz copper, ENIG, purple mask")
    expect(pricedAs(board({ finish: "lf-hasl", maskColor: "green", layers: 4 }))).toBe("4 layers, 1.6 mm, 1 oz copper, Lead-free HASL, green mask")
  })

  it("reads every figure off the project", () => {
    const p = built("esp32-robot")
    const b = quoteBoard(p)
    expect(b.layers).toBe(2)
    expect(b.widthMm).toBeCloseTo(p.board.width, 2)
    expect(b.heightMm).toBeCloseTo(p.board.height, 2)
    expect(b.thicknessMm).toBe(p.board.thickness)
    expect(b.copperOz).toBe(1)
    expect(b.maskColor).toBe("green")
    expect(b.silkColor).toBe("white")
    expect(b.minTraceMm).toBe(Math.min(...p.traces.map((t) => t.width)))
    expect(b.minSpaceMm).toBeLessThanOrEqual(p.rules.clearance)
    expect(b.minHoleMm).toBeGreaterThan(0)
  })

  it("takes the rules' width for a board with no traces yet, and no hole for one with none", () => {
    const p = structuredClone(built("blinker"))
    p.traces = []
    p.vias = []
    p.components = []
    p.board.mountingHoles = null
    const b = quoteBoard(p)
    expect(b.minTraceMm).toBe(p.rules.traceWidth)
    expect(b.minHoleMm).toBeNull()
  })
})

describe("OSH Park's published prices", () => {
  it("prices each set of three by the bounding box's square inches", () => {
    const q = oshParkQuote(board(), 10)
    expect(q.ok).toBe(true)
    if (!q.ok) return
    // 1.969 by 3.150 inches.
    expect(q.squareInches).toBe(6.202)
    expect(q.options.map((o) => [o.service, o.quantity, o.price])).toEqual([
      ["Prototype", 12, 124.04],
      ["Super Swift", 12, 248.08],
    ])
    expect(q.differs).toEqual([])
  })

  it("offers Medium Run once the order is 100 square inches, by tens of boards", () => {
    const q = oshParkQuote(board(), 20)
    expect(q.ok && q.options[0]).toEqual({ service: "Medium Run", quantity: 20, price: 124.04, ships: "in 12 to 21 days" })
    expect(q.ok && q.options.map((o) => o.service)).toEqual(["Medium Run", "Prototype", "Super Swift"])
  })

  it("has a service and a price for each layer count it makes", () => {
    const four = oshParkQuote(board({ layers: 4 }), 3)
    expect(four.ok && four.options[0]).toMatchObject({ service: "Prototype", quantity: 3, price: 62.02 })
    const six = oshParkQuote(board({ layers: 6 }), 3)
    expect(six.ok && six.options.map((o) => [o.service, o.price])).toEqual([["Prototype", 93.03]])
    const thin = oshParkQuote(board({ thicknessMm: 0.8, copperOz: 2 }), 3)
    expect(thin.ok && thin.options.map((o) => o.service)).toEqual(["2oz 0.8mm"])
    expect(thin.ok && thin.differs).toEqual([])
    const one = oshParkQuote(board({ layers: 1 }), 3)
    expect(one.ok && one.options[0].service).toBe("Prototype")
  })

  it("says what it makes differently from the board", () => {
    const q = oshParkQuote(board({ maskColor: "green", finish: "hasl", thicknessMm: 1.2, minTraceMm: 0.1, minHoleMm: 0.2 }), 3)
    expect(q.ok && q.differs).toHaveLength(5)
  })

  it("refuses what it doesn't make", () => {
    expect(oshParkQuote(board({ layers: 8 }), 3).ok).toBe(false)
    expect(oshParkQuote(board({ widthMm: 5 }), 3).ok).toBe(false)
    expect(oshParkQuote(board({ widthMm: 600, heightMm: 600 }), 3).ok).toBe(false)
  })
})

describe("sending a board to OSH Park", () => {
  it("uploads the Gerbers and drill files alone", async () => {
    const p = built("blinker")
    const names = Object.keys(oshParkFiles(p))
    expect(names.some((n) => n.endsWith(".gtl"))).toBe(true)
    expect(names.some((n) => n.endsWith(".gm1"))).toBe(true)
    expect(names.some((n) => n.endsWith(".drl"))).toBe(true)
    expect(names.some((n) => /\.(csv|txt)$/.test(n))).toBe(false)
  })

  it("posts the zip as `file` and answers the page OSH Park made", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({ token: "abc123", url: "https://oshpark.com/uploads/abc123" }))
    const url = await sendToOshPark(built("blinker"), { fetch: fetch as unknown as typeof globalThis.fetch })
    expect(url).toBe("https://oshpark.com/uploads/abc123")
    const [to, init] = fetch.mock.calls[0]
    expect(to).toBe(OSH_PARK_IMPORT_URL)
    expect(init?.method).toBe("POST")
    const file = (init?.body as FormData).get("file") as File
    expect(file.name).toMatch(/\.zip$/)
    const zip = await JSZip.loadAsync(await file.arrayBuffer())
    expect(Object.keys(zip.files).some((n) => n.endsWith(".gtl"))).toBe(true)
  })

  it("reads the bare token OSH Park answers, as well as the documented JSON", async () => {
    // What import.json answers today: the token alone, as text under a JSON content type.
    const bare = (async () => new Response("2RqcXDnd", { headers: { "content-type": "application/json; charset=utf-8" } })) as unknown as typeof globalThis.fetch
    expect(await sendToOshPark(built("blinker"), { fetch: bare })).toBe("https://oshpark.com/uploads/2RqcXDnd")
    expect(oshParkPage('"2RqcXDnd"\n')).toBe("https://oshpark.com/uploads/2RqcXDnd")
    expect(oshParkPage('{"token":"abc123"}')).toBe("https://oshpark.com/uploads/abc123")
    expect(oshParkPage("https://oshpark.com/uploads/abc123")).toBe("https://oshpark.com/uploads/abc123")
    expect(oshParkPage("12345678")).toBe("https://oshpark.com/uploads/12345678")
    expect(oshParkPage("")).toBeNull()
    expect(oshParkPage("<html>error</html>")).toBeNull()
    expect(oshParkPage('{"url":"https://example.com/x"}')).toBeNull()
  })

  it("opens nothing but OSH Park's own page", async () => {
    const elsewhere = (async () => Response.json({ url: "https://example.com/x" })) as unknown as typeof globalThis.fetch
    await expect(sendToOshPark(built("blinker"), { fetch: elsewhere })).rejects.toThrow(/without a page/)
    const refused = (async () => new Response("no", { status: 422 })) as unknown as typeof globalThis.fetch
    await expect(sendToOshPark(built("blinker"), { fetch: refused })).rejects.toThrow(/422/)
  })
})

describe("sending a board to PCBWay", () => {
  it("hands the host the fabrication zip, with the outline's size and the copper layers, as PCBWay's KiCad plugin sends them", async () => {
    const p = built("blinker")
    const upload = await pcbwayUpload(p)
    expect(upload).toMatchObject({ filename: expect.stringMatching(/\.zip$/), widthMm: 40, heightMm: 26, layers: 2 })
    const names = Object.keys((await JSZip.loadAsync(await upload.zip.arrayBuffer())).files)
    for (const ext of [".gtl", ".gbl", ".gm1", ".drl"]) expect(names.some((n) => n.endsWith(ext))).toBe(true)
    expect(names).toEqual(expect.arrayContaining(["bom.csv", "pnp.csv"]))
  })
})
