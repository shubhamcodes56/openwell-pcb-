import { TOOLS_WIDTH } from "../store/settings"
import { Bone } from "../ui/Bone"
import { OpenwellMark } from "../ui/OpenwellBrand"

/** A thin rule between groups of the top bar's buttons, as the top bar draws it. */
const Rule = () => <span className="mx-1 hidden h-4 w-px shrink-0 bg-line sm:block" />

/**
 * What the editor shows while it gets ready: the sign-in check and the editor's code arriving (the website's
 * `editor-mount.tsx`), then the project loading (`App`). It is one picture from the first paint to the open project, where
 * those three waits each showed an empty page.
 *
 * Shaped like the editor it precedes: the top bar, the canvas, the right panel as it starts (`TOOLS_WIDTH`), and Sakura's
 * pill. It is markup and nothing else, because the website renders it on the server and imports it without starting the
 * editor (`@cherryblossom/editor/skeleton`): no store, and nothing that reads the browser.
 */
export function EditorSkeleton() {
  return (
    <div role="status" className="flex h-full flex-col bg-chrome">
      <span className="sr-only">Opening the project…</span>
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-line bg-surface px-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="flex h-8 shrink-0 items-center px-1.5 text-ink">
            <OpenwellMark className="h-[18px] w-[22px]" />
          </span>
          <span className="mx-1 h-4 w-px shrink-0 bg-line" />
          <Bone className="h-4 w-32 min-w-0" />
        </div>
        <Bone className="h-8 w-[172px] shrink-0" round="rounded-[8px]" />
        <div className="flex flex-1 items-center justify-end gap-1.5">
          <Bone className="hidden h-7 w-14 shrink-0 sm:block" round="rounded-[6px]" />
          <Bone className="hidden size-8 shrink-0 sm:block" round="rounded-[6px]" />
          <Bone className="hidden size-8 shrink-0 sm:block" round="rounded-[6px]" />
          <Rule />
          <Bone className="hidden size-8 shrink-0 sm:block" round="rounded-[6px]" />
          <Bone className="hidden size-8 shrink-0 sm:block" round="rounded-[6px]" />
          <Rule />
          <Bone className="h-8 w-[72px] shrink-0" />
          <Bone className="size-7 shrink-0" />
        </div>
      </header>
      <div className="relative min-h-0 flex-1">
        <div className="absolute bottom-3 left-3 flex h-11 items-center gap-2.5 rounded-full border border-line bg-surface pl-3.5 pr-1.5 shadow-float">
          <Bone className="size-4" />
          <Bone className="h-3 w-20" />
          <Bone className="size-8" />
        </div>
        <aside
          aria-hidden
          className="absolute inset-y-0 right-0 hidden max-w-[45%] flex-col border-l border-line bg-surface shadow-float md:flex"
          style={{ width: TOOLS_WIDTH.initial }}
        >
          <div className="flex h-9 shrink-0 items-center gap-4 border-b border-line bg-chrome px-3">
            <Bone className="h-3 w-14" />
            <Bone className="h-3 w-10" />
            <Bone className="h-3 w-[72px]" />
          </div>
          <div className="flex flex-col gap-4 p-4">
            <Bone className="h-3 w-20" />
            {["w-28", "w-20", "w-24", "w-16", "w-22"].map((label) => (
              <div key={label} className="flex items-center justify-between gap-4">
                <Bone className={`h-3 ${label}`} />
                <Bone className="h-7 w-40" round="rounded-[6px]" />
              </div>
            ))}
          </div>
        </aside>
      </div>
    </div>
  )
}
