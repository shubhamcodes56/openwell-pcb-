import type { ForeignNote } from "../foreign/types"

// What did not come across as it was, gathered while converting: each kind of loss once, with how many things it touched, said in a sentence
// when the conversion is done.

interface Entry {
  count: number
  say: (n: number) => { object: string; why: string }
}

export class Notes {
  private readonly entries = new Map<string, Entry>()

  /** One more of `key`, which is said by `say` with the total once the conversion is done. */
  add(key: string, say: (n: number) => { object: string; why: string }, n = 1) {
    if (n <= 0) return
    const e = this.entries.get(key)
    if (e) e.count += n
    else this.entries.set(key, { count: n, say })
  }

  /** A note said as it is, once. */
  once(key: string, object: string, why: string) {
    if (!this.entries.has(key)) this.entries.set(key, { count: 1, say: () => ({ object, why }) })
  }

  list(): ForeignNote[] {
    return [...this.entries.values()].map((e) => {
      const { object, why } = e.say(e.count)
      return e.count > 1 ? { object, why, count: e.count } : { object, why }
    })
  }
}

/** `n thing` or `n things`. */
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
