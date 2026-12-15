import { describe, expect, it } from "vitest"
import { placeLoose, placeTip, TIP_GAP, TIP_MARGIN } from "../src/ui/tipPlacement"

// The editor below its top bar, and a first-time tip's card.
const area = { left: 0, top: 48, width: 1280, height: 752 }
const card = { width: 280, height: 140 }

describe("placeTip", () => {
  it("sits on the preferred side, centred on the control, with the caret on its middle", () => {
    // The Parts search box in the right panel: the card to its left.
    const search = { left: 924, top: 70, width: 340, height: 32 }
    const p = placeTip(search, card, area, "left")
    expect(p.side).toBe("left")
    expect(p.left).toBe(search.left - TIP_GAP - card.width)
    // Centred on the box would put its top above the area: it is pulled down, and the caret follows the box.
    expect(p.top).toBe(area.top + TIP_MARGIN)
    expect(p.top + p.caret).toBe(search.top + search.height / 2)
  })

  it("goes under a toolbar button and stays inside the area's left edge", () => {
    // The Wire button near the canvas's top-left corner.
    const wire = { left: 48, top: 60, width: 32, height: 32 }
    const p = placeTip(wire, card, area, "bottom")
    expect(p.side).toBe("bottom")
    expect(p.top).toBe(wire.top + wire.height + TIP_GAP)
    expect(p.left).toBe(area.left + TIP_MARGIN)
    expect(p.left + p.caret).toBe(wire.left + wire.width / 2)
  })

  it("goes above the Sakura pill at the canvas's bottom", () => {
    const pill = { left: 12, top: 744, width: 180, height: 44 }
    const p = placeTip(pill, card, area, "top")
    expect(p.side).toBe("top")
    expect(p.top + card.height + TIP_GAP).toBe(pill.top)
  })

  it("takes the opposite side when the preferred one has no room", () => {
    const nearLeftEdge = { left: 100, top: 300, width: 40, height: 40 }
    expect(placeTip(nearLeftEdge, card, area, "left").side).toBe("right")
  })

  it("takes the side with the most room when neither the preferred nor its opposite fits", () => {
    const wide = { left: 0, top: 100, width: 1280, height: 40 }
    expect(placeTip(wide, card, area, "left").side).toBe("bottom")
  })

  it("keeps the caret clear of the card's corners", () => {
    const corner = { left: 0, top: 48, width: 8, height: 8 }
    const p = placeTip(corner, card, area, "bottom")
    expect(p.caret).toBeGreaterThanOrEqual(16)
    expect(p.caret).toBeLessThanOrEqual(card.width - 16)
  })
})

describe("placeLoose", () => {
  it("puts a card with nothing to point at in the area's middle, a little low", () => {
    const p = placeLoose(card, area)
    expect(p.left).toBe(area.left + (area.width - card.width) / 2)
    expect(p.top).toBeGreaterThan(area.top + (area.height - card.height) / 2)
    expect(p.top + card.height).toBeLessThanOrEqual(area.top + area.height)
  })
})
