/**
 * Progressive-enhancement tactile feedback for coarse touch pointers (M3 Expressive micro-interaction).
 * Silently no-ops on desktop pointers, reduced-motion users, iOS/JSDOM, or without user activation.
 */
export type HapticKind = 'tap' | 'confirm' | 'toggle' | 'warn'

const patterns: Record<HapticKind, number | number[]> = {
  tap: 8,
  toggle: 10,
  confirm: [10, 28, 14],
  warn: [16, 36, 16],
}

export function triggerHaptic(kind: HapticKind = 'tap') {
  if (typeof navigator === 'undefined' || typeof window === 'undefined') return
  if (typeof navigator.vibrate !== 'function') return
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
  if (!window.matchMedia?.('(pointer: coarse)').matches) return
  try { navigator.vibrate(patterns[kind]) } catch { /* ignore */ }
}
