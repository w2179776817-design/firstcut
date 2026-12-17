import { useRef, useState, type ReactNode } from 'react'
import { triggerHaptic } from '../haptics'
import { Icon } from '../home/Icon'
import Sheet from './Sheet'
import './shared.css'

export type SelectOption = {
  value: string
  label: string
  description?: string
}

type Props = {
  id?: string
  name?: string
  title: string
  ariaLabel?: string
  value: string
  options: readonly SelectOption[]
  onChange: (value: string) => void
  disabled?: boolean
  placeholder?: string
  className?: string
  compact?: boolean
  emptyNote?: ReactNode
}

/**
 * Unified Material 3 Expressive selector: renders a styled trigger button and opens a native
 * top-layer <dialog> sheet with single-choice options instead of legacy platform <select> popups.
 */
export default function SelectField({
  id,
  name,
  title,
  ariaLabel,
  value,
  options,
  onChange,
  disabled = false,
  placeholder = '请选择',
  className = '',
  compact = false,
  emptyNote,
}: Props) {
  const [open, setOpen] = useState(false)
  const closeRef = useRef<(() => void) | undefined>(undefined)
  const selected = options.find(opt => opt.value === value)
  const display = selected?.label ?? placeholder
  const triggerClass = ['ui-select-trigger', compact && 'is-compact', className].filter(Boolean).join(' ')

  return (
    <>
      {name && <input type="hidden" name={name} value={value} />}
      <button
        id={id}
        type="button"
        className={triggerClass}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-value={value}
        onClick={() => {
          triggerHaptic('tap')
          setOpen(true)
        }}
      >
        <span className="ui-select-value">{display}</span>
        <Icon name="chevronDown" size={compact ? 14 : 16} />
      </button>
      {open && (
        <Sheet title={title} closeRef={closeRef} onClose={() => setOpen(false)} className="ui-select-sheet">
          {emptyNote && <div className="ui-select-empty">{emptyNote}</div>}
          <div className="ui-select-list" role="listbox" aria-label={title}>
            {options.map(opt => {
              const isSelected = opt.value === value
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={'ui-select-option' + (isSelected ? ' is-selected' : '')}
                  onClick={() => {
                    triggerHaptic('toggle')
                    onChange(opt.value)
                    if (closeRef.current) closeRef.current()
                    else setOpen(false)
                  }}
                >
                  <span className="ui-select-copy">
                    <strong>{opt.label}</strong>
                    {opt.description && <small>{opt.description}</small>}
                  </span>
                  <span className="ui-select-mark" aria-hidden="true">
                    {isSelected ? <Icon name="check" size={16} /> : null}
                  </span>
                </button>
              )
            })}
          </div>
        </Sheet>
      )}
    </>
  )
}
