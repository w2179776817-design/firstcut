import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { reducedMotion } from '../motion'

/** Words already played in this tab: a reply that comes back (a new price for the same plan, a reopened panel) is shown whole. */
const played = new Set<string>()

/** About how many characters appear per second, like a chat reply being written. */
const PACE = 46
/** A long reply speeds up so it never takes longer than this to appear. */
const LONGEST_MS = 3200
/** Each new piece fades in over this long; matches `stream-in` in studio.css. */
const FADE_MS = 480

const trailing = /^[\s，。、；：！？,.;:!?）)\]」』”’…—~～]+$/

/** Splits a reply into natural pieces: words, with punctuation and spaces kept on the piece before them. */
function pieces(text: string): string[] {
  const Segmenter = (Intl as typeof Intl & { Segmenter?: typeof Intl.Segmenter }).Segmenter
  const raw = Segmenter
    ? Array.from(new Segmenter('zh', { granularity: 'word' }).segment(text), part => part.segment)
    : Array.from(text)
  const out: string[] = []
  for (const part of raw) {
    const last = out.length - 1
    if (last >= 0 && (trailing.test(part) || Array.from(out[last]).length < 2)) out[last] += part
    else out.push(part)
  }
  return out
}

/** When each piece appears (ms from the start), with short breaths after sentences and clauses. */
function schedule(parts: string[]): number[] {
  const times: number[] = []
  let at = 0
  for (const part of parts) {
    times.push(at)
    at += (Array.from(part).length / PACE) * 1000
    if (/[。！？!?\n]\s*$/.test(part)) at += 150
    else if (/[，、；：,;:]\s*$/.test(part)) at += 55
  }
  const scale = at > LONGEST_MS ? LONGEST_MS / at : 1
  return times.map(t => t * scale)
}

/**
 * A reply that appears a few characters at a time, each new piece fading in, like ChatGPT or Claude writing.
 * It grows line by line; the unwritten rest stays in the page (hidden), so the paragraph's text is always complete.
 * Shown whole at once when it was already played, when `animate` is off (content present when the page opened)
 * and under "reduce motion".
 */
export default function StreamText({ text, animate, className, delay = 0, onDone }: {
  text: string
  animate: boolean
  className?: string
  /** Waits this long before writing, e.g. while the working line above dissolves. */
  delay?: number
  /** Runs once every word is visible (at once when nothing is animated). */
  onDone?: () => void
}) {
  const [stream] = useState(() => animate && !played.has(text) && !reducedMotion() && typeof requestAnimationFrame === 'function')
  const parts = useMemo(() => stream ? pieces(text) : [], [stream, text])
  const times = useMemo(() => schedule(parts), [parts])
  const [count, setCount] = useState(0)
  const [settled, setSettled] = useState(!stream)
  const finished = useRef(onDone)
  finished.current = onDone

  useLayoutEffect(() => { if (!stream) finished.current?.() }, [stream])
  useEffect(() => {
    if (!stream) return
    let frame = 0
    let start = 0
    let shown = 0
    let done = false
    let cleanup: number | undefined
    const tick = (now: number) => {
      if (!start) start = now
      const elapsed = now - start - delay
      let next = shown
      while (next < times.length && times[next] <= elapsed) next++
      if (next !== shown) { shown = next; setCount(next) }
      if (shown < times.length) { frame = requestAnimationFrame(tick); return }
      if (!done) {
        done = true
        played.add(text)
        finished.current?.()
        // Once the last pieces have faded in, the reply becomes plain text again.
        cleanup = window.setTimeout(() => setSettled(true), FADE_MS)
      }
    }
    frame = requestAnimationFrame(tick)
    return () => { cancelAnimationFrame(frame); clearTimeout(cleanup) }
  }, [stream, times, delay, text])

  if (settled) return <p className={className}>{text}</p>
  return <p className={className}>
    {parts.slice(0, count).map((part, i) => <span key={i} className="stream-in">{part}</span>)}
    <span className="stream-rest" aria-hidden="true">{parts.slice(count).join('')}</span>
  </p>
}
