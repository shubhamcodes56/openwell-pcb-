// `@cherryblossom/editor/part-library`: a part of the parts index as a library of KiCad, Altium or EAGLE, for the website's part pages
// (`/api/v1/catalog/parts/{slug}/download`). Server-safe: it touches no page and no store. Each library is made in a scope
// of its own (`model/scope.ts`), since making one registers the part and its land pattern by name, and one server makes many at once.

import { AsyncLocalStorage } from "node:async_hooks"
import { inScope, useScopeStorageOnce, type Scope } from "./model/scope"
import { partLibraryFormats as formatsInScope, partLibraryZip as zipInScope, type DownloadRules, type PartLibraryFormat, type PartLibrarySource } from "./export/partLibrary"

useScopeStorageOnce(() => new AsyncLocalStorage<Scope>())

export {
  ANY_SOURCE,
  DOWNLOAD_RESTRICTED_LICENCES,
  DOWNLOAD_WITHOUT_LICENCE,
  DRAWN_SYMBOL_WORDS,
  KICAD_CREDIT,
  downloadPolicy,
  libraryName,
  nonCommercial,
  noDerivatives,
  PART_LIBRARY_FORMATS,
  PartLibraryError,
  type DownloadPolicy,
  type DownloadRules,
  type KicadLibraryFile,
  type ModelLink,
  type PartLibrary,
  type PartLibraryFormat,
  type PartLibrarySource,
  type Piece,
  type PieceOrigin,
} from "./export/partLibrary"

/** The part's library in one format, zipped: `<name>-<format>/` with the README. Throws a `PartLibraryError` for a part that can't be offered. */
export const partLibraryZip = (source: PartLibrarySource, format: PartLibraryFormat, rules?: DownloadRules) => inScope(() => zipInScope(source, format, rules))

/** The formats a part can be downloaded in, or why it can't be in any. */
export const partLibraryFormats = (source: PartLibrarySource, rules?: DownloadRules) => inScope(() => formatsInScope(source, rules))
