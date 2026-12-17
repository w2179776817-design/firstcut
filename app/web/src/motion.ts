import { useCallback, useRef } from 'react'

/**
 * Script-driven motion for things CSS cannot express on its own (an element that has just been
 * inserted, a height that changes, a list that should glide to its newest entry).
 * Timings and curves come from the same tokens as the stylesheets (tokens.css → "06. Motion"),
 * so script and CSS speak one language. Everything is skipped under "reduce motion" and where the
 * Web Animations API is missing.
 */

const fallback = { base: 240, exit: 180, enter: 'cubic-bezier(0.16, 1, 0.3, 1)', leave: 'cubic-bezier(0.4, 0, 1, 1)' }
let cached: typeof fallback | undefined

function tokens() {
  if (cached) return cached
  if (typeof document === 'undefined') return fallback
  const css = getComputedStyle(document.documentElement)
  const ms = (name: string, value: number) => { const n = parseFloat(css.getPropertyValue(name)); return Number.isFinite(n) ? n : value }
  const curve = (name: string, value: string) => css.getPropertyValue(name).trim() || value
  cached = {
    base: ms('--motion-base', fallback.base),
    exit: ms('--motion-exit', fallback.exit),
    enter: curve('--ease-enter', fallback.enter),
    leave: curve('--ease-exit', fallback.leave),
  }
  return cached
}

export function reducedMotion() {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
}

function animatable(el: Element | null | undefined): el is HTMLElement {
  return !!el && typeof (el as HTMLElement).animate === 'function' && !reducedMotion()
}

/** A new element settles into place: it fades in while rising a few pixels from where it came from. */
export function enter(el: Element | null | undefined, rise = 8) {
  if (!animatable(el)) return
  const t = tokens()
  el.animate([{ opacity: 0, transform: `translateY(${rise}px)` }, { opacity: 1, transform: 'none' }], { duration: t.base, easing: t.enter })
}

/** An element leaves before the page removes it; `done` runs when it has gone (at once without motion). */
export function leave(el: Element | null | undefined, done: () => void) {
  if (!animatable(el)) { done(); return }
  const t = tokens()
  const run = el.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(4px)' }], { duration: t.exit, easing: t.leave, fill: 'forwards' })
  run.finished.then(done, done)
}

/** Animates an element from a height measured before a re-render to its new height. */
export function resizeFrom(el: HTMLElement | null | undefined, from: number | undefined) {
  if (from === undefined || !animatable(el)) return
  const to = el.offsetHeight
  if (Math.abs(to - from) < 2) return
  const t = tokens()
  el.animate([{ height: from + 'px', overflow: 'clip' }, { height: to + 'px', overflow: 'clip' }], { duration: t.base, easing: t.enter })
}

/**
 * A stable ref callback that plays `enter` each time a new element is attached while `enabled`.
 * Content present when a screen first opens stays still; only what arrives afterwards moves.
 */
export function useEnterRef<T extends HTMLElement>(enabled: boolean, rise = 8, onElement?: (el: T | null) => void) {
  const last = useRef<T | null>(null)
  const on = useRef(enabled)
  on.current = enabled
  const forward = useRef(onElement)
  forward.current = onElement
  return useCallback((el: T | null) => {
    if (el && el !== last.current && on.current) enter(el, rise)
    last.current = el
    forward.current?.(el)
  }, [rise])
}

/** Scrolls a pane to a position, gliding when motion is allowed. */
export function scrollPane(el: HTMLElement, top: number, smooth: boolean) {
  const glide = smooth && !reducedMotion() && typeof el.scrollTo === 'function' && 'scrollBehavior' in document.documentElement.style
  if (glide) el.scrollTo({ top, behavior: 'smooth' })
  else el.scrollTop = top
}
