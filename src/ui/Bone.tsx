/**
 * A grey bar standing in for a line of text or a control while it loads, the piece every skeleton here is made of. It
 * imports nothing, so the editor's skeleton (`pages/EditorSkeleton.tsx`), which the website renders without starting the
 * editor, can use it too.
 *
 * Its corners are a prop of their own, not a class in `className`: of two rounding classes in one list the stylesheet's
 * order wins, not the list's, and this package has no class merger to settle it.
 */
export function Bone({ className, round = "rounded-full" }: { className: string; round?: string }) {
  return <div className={`${round} bg-chrome-2 motion-safe:animate-pulse ${className}`} />
}
