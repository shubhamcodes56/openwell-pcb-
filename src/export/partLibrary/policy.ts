import type { DownloadRules, PartLibrarySource } from "./types"

// Which parts may be downloaded. A download is the part's data passed on, so it may only carry what its sources allow to be passed
// on and changed: KiCad's libraries are CC-BY-SA 4.0 with KiCad's exception for designs, which allows both with the credit and the
// same licence kept; a supplier's records (EasyEDA's library) ask for a credit when used outside its editor. A source whose licence is
// non-commercial or no-derivatives allows neither a converted copy nor one offered beside a commercial product, and one that reserves
// all rights allows no copy, so a part that has only such a source gets no download at all (the board pages treat those boards the
// same way: listed, never shown).

/** A licence that forbids commercial use (`CC-BY-NC-4.0`, `CC-BY-NC-SA-4.0`, "NonCommercial"). */
export const nonCommercial = (license: string | null | undefined) => !!license && /(^|[-\s])NC([-\s]|$)|Non-?Commercial/i.test(license)

/** A licence that forbids changed copies (`CC-BY-ND-4.0`, `CC-BY-NC-ND-4.0`, "NoDerivatives"). */
export const noDerivatives = (license: string | null | undefined) => !!license && /(^|[-\s])ND([-\s]|$)|No-?Deriv/i.test(license)

/** A licence that allows no copies at all (`All-Rights-Reserved`, as the board corpus writes it for a repository that says so). */
export const allRightsReserved = (license: string | null | undefined) => !!license && /All[-\s]?Rights[-\s]?Reserved|^Proprietary$/i.test(license)

export type DownloadPolicy = { allowed: true } | { allowed: false; reason: string }

// ---------- Decisions (November 28, 2026), each a one-line change ----------

/**
 * A piece whose source states no licence is not passed on. A page may show such a board in full with credit, which is showing,
 * not licensing anyone to reuse it; a download is the latter.
 */
export const DOWNLOAD_WITHOUT_LICENCE = false

/** A piece under a non-commercial, no-derivatives or all-rights-reserved licence is not passed on. */
export const DOWNLOAD_RESTRICTED_LICENCES = false

/**
 * Without rules, only the licences decide (the editor's own tests, any caller that decides elsewhere). The website passes
 * its own.
 */
export const ANY_SOURCE: DownloadRules = { easyeda: true, kicad: true }

/**
 * What one licence says about passing a piece on: a refusal with its reason (`what` says how the reason names the piece: "Its symbol is",
 * "Its symbol's source reserves"), or null when the licence allows it (or when restricted ones are allowed, `DOWNLOAD_RESTRICTED_LICENCES`).
 */
function checkLicence(license: string, what: { is: string; reserves: string }): DownloadPolicy | null {
  if (DOWNLOAD_RESTRICTED_LICENCES) return null
  if (nonCommercial(license)) return { allowed: false, reason: `${what.is} under ${license}, which does not allow commercial use.` }
  if (noDerivatives(license)) return { allowed: false, reason: `${what.is} under ${license}, which does not allow changed copies.` }
  if (allRightsReserved(license)) return { allowed: false, reason: `${what.reserves} all rights (${license}): it may be shown, not copied.` }
  return null
}

/** Whether the part may be offered as a download, and why not when it may not. */
export function downloadPolicy(source: PartLibrarySource, rules: DownloadRules = ANY_SOURCE): DownloadPolicy {
  if (source.origin) return originPolicy(source.origin, rules)
  if (source.part.source === "easyeda" && !rules.easyeda) {
    return { allowed: false, reason: "Its pins and land are EasyEDA's (LCSC's) records, which are not offered as downloads yet." }
  }
  if (source.part.source === "kicad" && !rules.kicad) return { allowed: false, reason: "Parts from KiCad's libraries are not offered as downloads." }
  const licences = [
    source.part.provenance.licence,
    source.kicad?.symbol?.license,
    source.kicad?.base?.license,
    source.kicad?.footprint?.license,
  ].filter((l): l is string => !!l)
  for (const l of licences) {
    const refused = checkLicence(l, { is: "Its only source is", reserves: "Its only source reserves" })
    if (refused) return refused
  }
  if (!licences.length && !DOWNLOAD_WITHOUT_LICENCE) return { allowed: false, reason: "Its source states no licence, so it is shown, not passed on." }
  return { allowed: true }
}

/** The same rules for a symbol and footprint taken from elsewhere than the record: each piece's own licence, and its source's switch. */
function originPolicy(origin: NonNullable<PartLibrarySource["origin"]>, rules: DownloadRules): DownloadPolicy {
  for (const [what, piece] of [["symbol", origin.symbol], ["footprint", origin.footprint]] as const) {
    if (piece.kicad && !rules.kicad) return { allowed: false, reason: `Its ${what} is from KiCad's libraries, which are not offered as downloads.` }
    const l = piece.license
    if (!l) {
      if (DOWNLOAD_WITHOUT_LICENCE) continue
      return { allowed: false, reason: `Its ${what}'s source states no licence, so it is shown, not passed on.` }
    }
    const refused = checkLicence(l, { is: `Its ${what} is`, reserves: `Its ${what}'s source reserves` })
    if (refused) return refused
  }
  return { allowed: true }
}
