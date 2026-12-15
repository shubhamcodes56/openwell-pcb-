/** The Openwell Labs horizontal-split ring mark, tinted to match current text colour. */
export function OpenwellMark({ className = "h-[18px] w-[22px]" }: { className?: string }) {
  return (
    <svg viewBox="0 0 120 100" fill="currentColor" aria-hidden="true" className={`shrink-0 ${className}`}>
      <path d="M 4.27 45.50 A 56 46 0 1 1 115.73 45.50 L 88.56 45.50 A 29 26 0 1 0 31.44 45.50 Z" />
      <path d="M 115.73 54.50 A 56 46 0 1 1 4.27 54.50 L 31.44 54.50 A 29 26 0 1 0 88.56 54.50 Z" />
    </svg>
  )
}

/** Stacked "Openwell / LABS" wordmark matching the brand emblem. */
export function OpenwellWordmark({ compact = false }: { compact?: boolean }) {
  return (
    <span className="flex flex-col leading-none">
      <span className={compact ? "text-[14px] font-[750] tracking-[-0.02em] leading-none" : "text-[15.5px] font-[750] tracking-[-0.02em] leading-none"}>
        Openwell
      </span>
      <span
        className={
          compact
            ? "mt-[1.5px] text-[7.5px] font-medium uppercase tracking-[0.3em] text-ink-2"
            : "mt-[2px] text-[8px] font-medium uppercase tracking-[0.34em] text-ink-2"
        }
      >
        LABS
      </span>
    </span>
  )
}
