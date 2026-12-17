import type { ReactNode } from 'react'

/**
 * Official Material 3 Expressive geometric shapes & contained loading / wavy progress indicators.
 * Maintains >= 3:1 non-text contrast and honors prefers-reduced-motion.
 */

export type ShapeVariant = 'sunny' | 'clover' | 'arch' | 'pill-slant'

const shapePaths: Record<ShapeVariant, string> = {
  // 12-lobed M3 Expressive "Sunny / Cookie" scalloped burst
  sunny: 'M24 2C26.7 2 28.4 4.8 31 5.7C33.6 6.6 36.8 5.2 38.8 7.2C40.8 9.2 39.4 12.4 40.3 15C41.2 17.6 44 19.3 44 22C44 24.7 41.2 26.4 40.3 29C39.4 31.6 40.8 34.8 38.8 36.8C36.8 38.8 33.6 37.4 31 38.3C28.4 39.2 26.7 42 24 42C21.3 42 19.6 39.2 17 38.3C14.4 37.4 11.2 38.8 9.2 36.8C7.2 34.8 8.6 31.6 7.7 29C6.8 26.4 4 24.7 4 22C4 19.3 6.8 17.6 7.7 15C8.6 12.4 7.2 9.2 9.2 7.2C11.2 5.2 14.4 6.6 17 5.7C19.6 4.8 21.3 2 24 2Z',
  // 4-leaf M3 Expressive "Clover" soft quatrefoil
  clover: 'M24 6C28.5 6 32.5 8.8 33.6 12.4C37.2 13.5 40 17.5 40 22C40 26.5 37.2 30.5 33.6 31.6C32.5 35.2 28.5 38 24 38C19.5 38 15.5 35.2 14.4 31.6C10.8 30.5 8 26.5 8 22C8 17.5 10.8 13.5 14.4 12.4C15.5 8.8 19.5 6 24 6Z',
  // M3 Expressive "Arch" editorial portal
  arch: 'M24 4C34.5 4 42 11.5 42 22V36C42 39.3 39.3 42 36 42H12C8.7 42 6 39.3 6 36V22C6 11.5 13.5 4 24 4Z',
  // M3 Expressive "Slanted Pill / Gem"
  'pill-slant': 'M16 5H34C39.5 5 43 9.5 41.5 15L36 35C34.8 39.2 31 42 26.6 42H14C8.5 42 5 37.5 6.5 32L12 12C13.2 7.8 17 5 16 5Z',
}

export function ShapeEmblem({
  variant = 'clover',
  children,
  className = '',
  tone = 'primary',
}: {
  variant?: ShapeVariant
  children: ReactNode
  className?: string
  tone?: 'primary' | 'secondary' | 'tertiary'
}) {
  return (
    <span className={`m3-shape-emblem is-${tone}${className ? ' ' + className : ''}`} aria-hidden="true">
      <svg className="m3-shape-bg" viewBox="0 0 48 44" fill="currentColor">
        <path d={shapePaths[variant]} />
      </svg>
      <span className="m3-shape-fg">{children}</span>
    </span>
  )
}

/**
 * M3 Expressive Contained Loading Indicator.
 * Morphs through expressive organic geometry while active; static clover under reduced-motion.
 */
export function ExpressiveLoader({ label, size = 36 }: { label?: string; size?: number }) {
  return (
    <span
      className="m3-loader"
      style={{ width: size, height: size }}
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : 'true'}
    >
      <svg className="m3-loader-svg" viewBox="0 0 48 44" fill="currentColor" aria-hidden="true">
        <path d={shapePaths.sunny} />
      </svg>
    </span>
  )
}

/**
 * M3 Expressive Wavy Linear Progress Bar.
 * Keeps a genuine native <progress> element in the DOM for accessibility & automated tests,
 * paired with the signature M3 wavy active track + rounded remaining track + stop indicator dot.
 */
export function WavyProgress({ value, label = '上传进度' }: { value: number; label?: string }) {
  const clamped = Math.max(0, Math.min(100, Math.round(value)))
  return (
    <span className="m3-wavy-progress">
      <progress className="sr-only" value={clamped} max={100} aria-label={label} />
      <span className="m3-wavy-visual" aria-hidden="true">
        <span className="m3-wavy-active" style={{ width: `${clamped}%` }} />
        <span className="m3-wavy-rest" />
      </span>
    </span>
  )
}
