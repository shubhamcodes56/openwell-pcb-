import { describe, expect, it } from "vitest"
import { boardSuggestions, STARTERS, type BoardState } from "../src/panels/suggestions"

const board = (over: Partial<BoardState> = {}): BoardState => ({ parts: 8, unplaced: [], open: 0, openNets: [], blocks: 2, findings: [], ...over })

describe("Sakura's suggestions", () => {
  it("starts an empty project with ideas, and one that attaches a sketch", () => {
    expect(boardSuggestions(board({ parts: 0 }))).toBe(STARTERS)
    expect(STARTERS.filter((s) => s.attach).map((s) => s.id)).toEqual(["sketch"])
  })

  it("routes what is open, naming its nets, then fixes the warning, then reviews and explains", () => {
    const got = boardSuggestions(
      board({ open: 8, openNets: ["AO1", "AO1", "AO2", "BO1", "BO2"], findings: [{ severity: "warning", message: "C3 sits 4.2 mm from U2.VM", count: 1 }] }),
    )
    expect(got.map((s) => [s.title, s.detail])).toEqual([
      ["Route the 8 open connections", "On AO1, AO2, BO1 and BO2"],
      ["Fix the warning", "C3 sits 4.2 mm from U2.VM"],
      ["Review it before ordering", "Rule checks plus a design review"],
      ["Explain this board", "Walk me through each block"],
    ])
  })

  it("lays out a board before routing it, and fixes errors before warnings", () => {
    const got = boardSuggestions(
      board({
        unplaced: ["U1", "C1"],
        open: 3,
        findings: [
          { severity: "error", message: "Short between GND and VCC", count: 2 },
          { severity: "warning", message: "U1 pin 4 (NC) isn't connected", count: 5 },
        ],
      }),
    )
    expect(got[0]).toMatchObject({ id: "layout", detail: "U1 and C1 aren't on the board yet" })
    expect(got[1]).toMatchObject({ id: "fix", icon: "error", title: "Fix the 2 errors", detail: "Short between GND and VCC" })
    expect(got).toHaveLength(4)
  })

  it("offers a tidy to a schematic with no blocks, and never more than four", () => {
    const got = boardSuggestions(board({ blocks: 0, open: 1, findings: [{ severity: "warning", message: "x", count: 1 }] }))
    expect(got.map((s) => s.id)).toEqual(["route", "fix", "tidy", "review"])
    expect(got[0].title).toBe("Route the open connection")
  })
})
