import type { ReactNode } from 'react'
import { triggerHaptic } from '../haptics'
import { Icon } from '../home/Icon'
import { ShapeEmblem, type ShapeVariant } from '../shared/ExpressiveShapes'

/** M3 Expressive Floating Toolbar container (replaces legacy WebGL refraction). */
/** Pure-CSS translucent pill/surface over photography or video (replaces WebGL refraction). */
export function Lens({ children, className = '', dark = false }: { children: ReactNode; className?: string; dark?: boolean }) {
  return <div className={'lens ' + (dark ? 'lens-smoke ' : '') + className}>{children}</div>
}

export function MediaScene({ src, alt, children, className = '' }: { src?: string; alt: string; children: ReactNode; className?: string }) {
  return <div className={'media-scene ' + className}>
    {src ? <img className="scene-image" src={src} alt={alt} width={800} height={560} fetchPriority="high" /> : null}
    {children}
  </div>
}

/** M3 Expressive Editorial Page Header with geometric shape emblem & connected filter bar. */
/** Compact editorial page header: single-row title + metadata + actions, keeping first screen for content. */
export function Lead({
  title,
  icon,
  shape = 'clover',
  meta,
  actions,
  children,
}: {
  title: string
  icon: ReactNode
  shape?: ShapeVariant
  meta?: ReactNode
  actions?: ReactNode
  children?: ReactNode
}) {
  return <header className="scene-lead">
    <div className="lead-row">
      <div className="lead-title">
        <ShapeEmblem variant={shape} className="lead-emblem">{icon}</ShapeEmblem>
        <div>
          <h1>{title}</h1>
          {meta && <p className="lead-meta">{meta}</p>}
        </div>
      </div>
      {actions && <div className="lead-actions">{actions}</div>}
    </div>
    {children && <div className="lead-sub">{children}</div>}
  </header>
}

/** M3 Expressive Connected Button Group with shape-morphing active pill & check mark. */
export function Pills<T extends string>({ items, value, change, label }: { items: readonly T[]; value: T; change: (v: T) => void; label: string }) {
  return (
    <div className="glass-pills" role="group" aria-label={label}>
      {items.map(x => {
        const selected = x === value
        return (
          <button
            type="button"
            key={x}
            aria-pressed={selected}
            onClick={() => { if (!selected) triggerHaptic('toggle'); change(x) }}
          >
            {selected && <Icon name="check" size={14} />}
            <span>{x}</span>
          </button>
        )
      })}
    </div>
  )
}
