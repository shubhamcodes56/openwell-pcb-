import { describe, expect, it } from "vitest"
import { parseRot, parseLength } from "../src/model/eagle/read"
import { eagleText } from "../src/model/eagle/text"
import { decodeEntities, parseXml, XmlError } from "../src/model/eagle/xml"

// The EAGLE converter's own XML reader (a web worker has no DOMParser) and the small readers of EAGLE's values.

describe("the XML reader", () => {
  it("reads elements, attributes, text and the declarations around them", () => {
    const root = parseXml(`﻿<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE eagle SYSTEM "eagle.dtd" [ <!ENTITY x "y"> ]>
<!-- a comment with <tags> in it -->
<eagle version="9.6.2">
  <text x='1' y="2" note="a &gt; b">R&amp;D &lt;1&gt; &#x41;&#66; &nbsp;</text>
  <description><![CDATA[<b>bold</b> & raw]]></description>
  <wire a="1"/>
</eagle>`)
    expect(root.name).toBe("eagle")
    expect(root.attrs.version).toBe("9.6.2")
    const [text, description, wire] = root.children
    expect(text.attrs).toEqual({ x: "1", y: "2", note: "a > b" })
    expect(text.text).toBe("R&D <1> AB &nbsp;")
    expect(description.text).toBe("<b>bold</b> & raw")
    expect(wire.children).toEqual([])
  })

  it("keeps a > inside a quoted attribute", () => {
    expect(parseXml('<a title="x > y"><b/></a>').children[0].name).toBe("b")
  })

  it("says where a file is not well formed", () => {
    expect(() => parseXml("<a><b></a>")).toThrow(XmlError)
    expect(() => parseXml("<a><b>")).toThrow(/cut short/)
    expect(() => parseXml("<a x=1/>")).toThrow(/not quoted/)
    expect(() => parseXml("")).toThrow(XmlError)
    expect(() => parseXml("<a/><b/>")).toThrow(/more than one root/)
  })

  it("decodes numeric and named references, and leaves unknown ones", () => {
    expect(decodeEntities("&#176;C &apos;x&apos; &quot;&unknown;")).toBe("°C 'x' \"&unknown;")
  })
})

describe("EAGLE's values", () => {
  it("reads rotations with their mirror and spin flags", () => {
    expect(parseRot("R90")).toEqual({ angle: 90, mirror: false, spin: false })
    expect(parseRot("MR180")).toEqual({ angle: 180, mirror: true, spin: false })
    expect(parseRot("SR45.5")).toEqual({ angle: 45.5, mirror: false, spin: true })
    expect(parseRot("SMR270")).toEqual({ angle: 270, mirror: true, spin: true })
    expect(parseRot(undefined)).toEqual({ angle: 0, mirror: false, spin: false })
  })

  it("reads the design rules' lengths in any unit", () => {
    expect(parseLength("8mil")).toBeCloseTo(0.2032, 9)
    expect(parseLength("0.25mm")).toBe(0.25)
    expect(parseLength("0.01inch")).toBeCloseTo(0.254, 9)
    expect(parseLength("100mic")).toBeCloseTo(0.1, 9)
    expect(parseLength("1.5")).toBe(1.5)
    expect(parseLength("wide")).toBeNull()
  })

  it("writes EAGLE's overbars as KiCad's", () => {
    expect(eagleText("!RESET")).toBe("~{RESET}")
    expect(eagleText("!CS!/SCK")).toBe("~{CS}/SCK")
    expect(eagleText("Hello\\!")).toBe("Hello!")
    expect(eagleText("plain")).toBe("plain")
    // a `!` before a space, a closing bracket or a quote, or at the end, is a plain `!`, and a comma ends an overbar
    expect(eagleText("Hello!")).toBe("Hello!")
    expect(eagleText("WARNING! 230V")).toBe("WARNING! 230V")
    expect(eagleText("(!)")).toBe("(!)")
    expect(eagleText("!WR,!RD")).toBe("~{WR},~{RD}")
  })
})
