import { describe, expect, it } from "vitest"
import { MAX_ZOOM_PER_EVENT, ZOOM_PER_NOTCH, wheelAction, type WheelAction, type WheelInput } from "../src/editor/wheel"

const event = (e: Partial<WheelInput>): WheelInput => ({ deltaMode: 0, deltaX: 0, deltaY: 0, ctrlKey: false, metaKey: false, ...e })

function factor(a: WheelAction): number {
  if (a.kind !== "zoom") throw new Error(`expected a zoom, got a pan of ${a.dx}, ${a.dy}`)
  return a.factor
}

/** Chrome on Windows: one notch is `lines` × 33⅓ px, a float32, with a wheelDeltaY of 120. Down is positive deltaY, negative wheelDeltaY. */
const windowsNotch = (lines: number, down: boolean): Partial<WheelInput> => {
  const px = Math.fround((lines * 100) / 3)
  return { deltaY: down ? px : -px, wheelDeltaY: down ? -120 : 120 }
}

/** Chrome's pinch: deltaY is 100·ln(1/scale), with a wheelDeltaY of ±120 and Ctrl. */
const chromePinch = (scale: number): Partial<WheelInput> => ({
  deltaY: Math.fround(-100 * Math.log(scale)),
  wheelDeltaY: scale > 1 ? 120 : -120,
  ctrlKey: true,
})

/** A Mac's trackpad in Chrome: whole pixels, and wheelDeltaY three times them, the other way. */
const macTrackpad = (dx: number, dy: number): Partial<WheelInput> => ({ deltaX: dx, deltaY: dy, wheelDeltaY: Math.trunc(-3 * dy) })

describe("a mouse wheel's notch", () => {
  it("is the report's: 166.67 px a notch at 5 lines zooms on a plain scroll", () => {
    expect(factor(wheelAction(event({ deltaY: 166.66665649414062, wheelDeltaY: -120 })))).toBeCloseTo(1 / ZOOM_PER_NOTCH, 12)
    expect(factor(wheelAction(event({ deltaY: -166.66665649414062, wheelDeltaY: 120 })))).toBeCloseTo(ZOOM_PER_NOTCH, 12)
  })

  for (const lines of [3, 4, 5, 2, 6, 1, 10]) {
    const px = ((lines * 100) / 3).toFixed(2)
    it(`zooms one notch at ${lines} lines (${px} px), with and without Ctrl, with and without wheelDeltaY`, () => {
      for (const ctrlKey of [false, true]) {
        for (const withWheelDelta of [true, false]) {
          const up = windowsNotch(lines, false)
          const down = windowsNotch(lines, true)
          if (!withWheelDelta) {
            delete up.wheelDeltaY
            delete down.wheelDeltaY
          }
          expect(factor(wheelAction(event({ ...up, ctrlKey })))).toBeCloseTo(ZOOM_PER_NOTCH, 12)
          expect(factor(wheelAction(event({ ...down, ctrlKey })))).toBeCloseTo(1 / ZOOM_PER_NOTCH, 12)
        }
      }
    })
  }

  it("zooms the same with Ctrl as without, where Ctrl used to zoom 2.7× (100 px) and 5.3× (166.67 px)", () => {
    for (const lines of [3, 4, 5]) {
      const plain = factor(wheelAction(event(windowsNotch(lines, false))))
      const ctrl = factor(wheelAction(event({ ...windowsNotch(lines, false), ctrlKey: true })))
      expect(ctrl).toBe(plain)
    }
  })

  it("zooms one notch on a Mac, whose notch is about 4 px", () => {
    expect(factor(wheelAction(event({ deltaY: 4.000244140625, wheelDeltaY: -120 })))).toBeCloseTo(1 / ZOOM_PER_NOTCH, 12)
    expect(factor(wheelAction(event({ deltaY: -12.0007, wheelDeltaY: 120 })))).toBeCloseTo(ZOOM_PER_NOTCH, 12)
  })

  it("zooms one notch in Firefox's lines, and its Ctrl the same", () => {
    for (const ctrlKey of [false, true]) {
      expect(factor(wheelAction(event({ deltaMode: 1, deltaY: 3, ctrlKey })))).toBeCloseTo(1 / ZOOM_PER_NOTCH, 12)
      expect(factor(wheelAction(event({ deltaMode: 1, deltaY: -5, ctrlKey })))).toBeCloseTo(ZOOM_PER_NOTCH, 12)
    }
  })

  it("zooms a notch over a high-resolution wheel's steps in Firefox's lines, not a notch a step", () => {
    // Firefox on Windows at 3 lines: a step of 15 of a notch's 120 is 0.375 lines, with a wheelDeltaY of its ticks × 120.
    for (const ctrlKey of [false, true]) {
      let zoom = 1
      for (let i = 0; i < 8; i++) zoom *= factor(wheelAction(event({ deltaMode: 1, deltaY: 0.375, wheelDeltaY: -15, ctrlKey })))
      expect(zoom).toBeCloseTo(1 / ZOOM_PER_NOTCH, 10)
    }
    // Firefox on a Mac: whole lines, and a wheelDeltaY of pixels × 3, still one notch.
    expect(factor(wheelAction(event({ deltaMode: 1, deltaY: -1, wheelDeltaY: 57 })))).toBeCloseTo(ZOOM_PER_NOTCH, 12)
  })

  it("pans sideways for a tilted wheel or Shift", () => {
    expect(wheelAction(event({ deltaX: 166.66665649414062 }))).toEqual({ kind: "pan", dx: 166.66665649414062, dy: 0 })
    expect(wheelAction(event({ deltaMode: 1, deltaX: 3 }))).toEqual({ kind: "pan", dx: 120, dy: 0 })
  })

  it("zooms no more than the cap for several notches in one event", () => {
    expect(factor(wheelAction(event({ deltaY: -333.3333, wheelDeltaY: 240 })))).toBeCloseTo(MAX_ZOOM_PER_EVENT, 12)
    expect(factor(wheelAction(event({ deltaY: 1000, wheelDeltaY: -720, ctrlKey: true })))).toBeCloseTo(1 / MAX_ZOOM_PER_EVENT, 12)
  })

  it("of a high-resolution wheel pans like a trackpad, and with Ctrl zooms a notch for each 120", () => {
    // An eighth of a notch at 5 lines.
    const eighth = { deltaY: Math.fround(166.66666 / 8), wheelDeltaY: -15 }
    expect(wheelAction(event(eighth))).toEqual({ kind: "pan", dx: 0, dy: eighth.deltaY })
    let zoom = 1
    for (let i = 0; i < 8; i++) zoom *= factor(wheelAction(event({ ...eighth, ctrlKey: true })))
    expect(zoom).toBeCloseTo(1 / ZOOM_PER_NOTCH, 10)
  })
})

describe("a trackpad's two fingers", () => {
  it("pan by their pixels on a Mac", () => {
    for (const [dx, dy] of [
      [0, 3],
      [0, -1],
      [2, 7],
      [-5, 0],
      [0, 40], // a flick's whole 40 px, which used to zoom
      [0, -120],
    ]) {
      expect(wheelAction(event(macTrackpad(dx, dy)))).toEqual({ kind: "pan", dx, dy })
    }
  })

  it("pan by fractional pixels, with a fraction of a notch or none for wheelDeltaY", () => {
    for (const e of [
      { deltaX: 0.5, deltaY: 2.25, wheelDeltaY: -6 },
      { deltaX: -1.75, deltaY: 0.25, wheelDeltaY: 0 },
      { deltaX: 0, deltaY: 3.5, wheelDeltaY: -10 },
      { deltaX: 0, deltaY: 7.5, wheelDeltaY: -9 },
      { deltaX: 0, deltaY: -12.25, wheelDeltaY: 14 },
      { deltaX: 0.333, deltaY: -1.5 },
      { deltaX: 0, deltaY: 4.75 },
    ]) {
      expect(wheelAction(event(e))).toEqual({ kind: "pan", dx: e.deltaX, dy: e.deltaY })
    }
  })

  it("zoom gently with ⌘", () => {
    const f = factor(wheelAction(event({ ...macTrackpad(0, -10), metaKey: true })))
    expect(f).toBeGreaterThan(1)
    expect(f).toBeLessThan(1.05)
  })
})

describe("a pinch", () => {
  it("zooms by its own scale in Chrome, whose pinch carries a notch's wheelDeltaY", () => {
    for (const scale of [1.01, 1.05, 1.1, 0.97, 0.9]) {
      expect(factor(wheelAction(event(chromePinch(scale))))).toBeCloseTo(scale, 5)
    }
  })

  it("zooms by its own scale in Firefox, and with no wheelDeltaY", () => {
    for (const scale of [1.02, 0.95]) {
      const deltaY = -100 * Math.log(scale)
      expect(factor(wheelAction(event({ deltaY, wheelDeltaY: Math.trunc(-3 * deltaY), ctrlKey: true })))).toBeCloseTo(scale, 5)
      expect(factor(wheelAction(event({ deltaY, ctrlKey: true })))).toBeCloseTo(scale, 5)
    }
  })

  it("adds up smoothly over many small events", () => {
    let zoom = 1
    for (let i = 0; i < 30; i++) zoom *= factor(wheelAction(event(chromePinch(1.02))))
    expect(zoom).toBeCloseTo(1.02 ** 30, 4)
    zoom = 1
    for (let i = 0; i < 30; i++) zoom *= factor(wheelAction(event(chromePinch(1 / 1.02))))
    expect(zoom).toBeCloseTo(1.02 ** -30, 4)
  })

  it("zooms no more than a notch in one very fast event", () => {
    expect(factor(wheelAction(event(chromePinch(1.6))))).toBeCloseTo(ZOOM_PER_NOTCH, 12)
  })
})

describe("the cap", () => {
  it("holds every event within 1.25× either way, whatever it sends", () => {
    const deltas = [-5000, -400, -166.67, -100, -40, -4, -0.5, 0.5, 4, 40, 100, 166.67, 400, 5000]
    const wheelDeltas = [undefined, 0, -1200, -240, -120, -15, 15, 120, 240, 1200]
    for (const deltaMode of [0, 1, 2]) {
      for (const deltaY of deltas) {
        for (const wheelDeltaY of wheelDeltas) {
          for (const ctrlKey of [false, true]) {
            for (const metaKey of [false, true]) {
              const a = wheelAction(event({ deltaMode, deltaY, wheelDeltaY, ctrlKey, metaKey }))
              if (a.kind !== "zoom") continue
              expect(a.factor).toBeLessThanOrEqual(MAX_ZOOM_PER_EVENT + 1e-12)
              expect(a.factor).toBeGreaterThanOrEqual(1 / MAX_ZOOM_PER_EVENT - 1e-12)
            }
          }
        }
      }
    }
  })
})
