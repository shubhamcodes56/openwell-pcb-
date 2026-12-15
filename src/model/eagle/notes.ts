import type { ForeignNote } from "../foreign/types"

// What did not come across, gathered as the writers go: one note per kind of thing, counted, so a
// board with 300 dimension lines says so once. The words are built when the notes are read, from the
// count, so the object reads "1 dimension" or "12 dimensions" as it should.

export class Notes {
  private readonly byKey = new Map<string, { count: number; make: (n: number) => { object: string; why: string } }>()

  /** Counts one more of a kind; `make` says it for the final count. */
  add(key: string, make: (n: number) => { object: string; why: string }, count = 1) {
    const hit = this.byKey.get(key)
    if (hit) hit.count += count
    else this.byKey.set(key, { count, make })
  }

  /** A note said once, whatever the count. */
  once(key: string, object: string, why: string) {
    if (!this.byKey.has(key)) this.byKey.set(key, { count: 1, make: () => ({ object, why }) })
  }

  /** Notes another writer gathered, kept as they are. */
  extend(list: ForeignNote[]) {
    for (const n of list) this.byKey.set(`${n.object}\u0000${n.why}`, { count: n.count ?? 1, make: () => ({ object: n.object, why: n.why }) })
  }

  list(): ForeignNote[] {
    return [...this.byKey.values()].map(({ count, make }) => {
      const { object, why } = make(count)
      return count > 1 ? { object, why, count } : { object, why }
    })
  }
}

/** "1 hole", "3 holes"; `plural` for words that do not take an s. */
export const counted = (n: number, singular: string, plural = `${singular}s`) => `${n} ${n === 1 ? singular : plural}`
