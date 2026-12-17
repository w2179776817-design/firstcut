import { loadSettings } from './config.js'

export function slots(limit: number) {
  const waiting: (() => void)[] = []
  let running = 0
  return async function withSlot<T>(work: () => Promise<T>) {
    if (running >= limit) await new Promise<void>(resolve => waiting.push(resolve))
    else running++
    try { return await work() }
    finally {
      const next = waiting.shift()
      if (next) next()
      else running--
    }
  }
}

// Classic productions, revisions and trial versions share the same provider account.
export const withVideoProvider = slots(loadSettings().xyq.concurrency)
