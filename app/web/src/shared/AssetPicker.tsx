import type { ReactNode } from 'react'
import { triggerHaptic } from '../haptics'
import { Icon } from '../home/Icon'
import './shared.css'

export type PickItem = {
  id: string
  name: string
  kind: string
  /** A small still from the server. Without one the tile shows the file type. */
  thumbUrl?: string
  /** Secondary text under the name, such as the file size. */
  meta?: string
}

type Props = {
  items: PickItem[]
  selected: string[]
  onChange: (ids: string[]) => void
  legend: ReactNode
  /** Read before each file name by screen readers, e.g. "本次使用 ". */
  prefix?: string
  max?: number
  disabled?: boolean
  empty?: ReactNode
  /** Extra controls under a tile, such as a purpose selector or a preview link. */
  extra?: (item: PickItem, checked: boolean) => ReactNode
  /** Class for each tile, kept for callers that style or locate their tiles. */
  itemClassName?: string
}

/**
 * The one way to choose media: a grid of thumbnails with a real checkbox in each tile, so a tap,
 * a click or Space toggles it. The counter says how many are chosen; at the limit, the rest are
 * disabled with a note instead of failing later.
 */
export default function AssetPicker({ items, selected, onChange, legend, prefix = '', max, disabled = false, empty, extra, itemClassName = '' }: Props) {
  const full = max !== undefined && selected.length >= max
  const toggle = (id: string, on: boolean) => {
    triggerHaptic('toggle')
    onChange(on ? [...selected, id] : selected.filter(x => x !== id))
  }
  return <fieldset className="asset-picker" disabled={disabled}>
    <legend><span>{legend}</span>{items.length > 0 && <span className="asset-picker-count">已选 <span key={selected.length} className="tick">{selected.length}</span>{max !== undefined ? ' / ' + max : ''}</span>}</legend>
    {items.length === 0 ? (empty && <p className="asset-picker-empty">{empty}</p>) : <>
      {full && <p className="asset-picker-note" role="status">已选满 {max} 份，取消一份后可以换选。</p>}
      <div className="asset-picker-grid">
        {items.map(item => {
          const checked = selected.includes(item.id)
          const twin = items.some(other => other.id !== item.id && other.name === item.name)
          return <div key={item.id} className={'asset-pick ' + itemClassName + (checked ? ' is-checked' : '')}>
            <label title={item.name}>
              <input className="sr-only" type="checkbox" checked={checked} disabled={!checked && full} onChange={e => toggle(item.id, e.target.checked)} />
              <span className="asset-pick-thumb">
                {item.thumbUrl ? <img src={item.thumbUrl} alt="" loading="lazy" decoding="async" /> :
                  item.kind === 'video' ? <Icon name="video" size={26} /> : <Icon name="assets" size={26} />}
                <span className="asset-pick-check" aria-hidden="true">{checked ? <Icon name="check" size={14} /> : null}</span>
                {item.kind === 'video' && <span className="asset-pick-badge">视频</span>}
              </span>
              <span className="asset-pick-name"><span className="sr-only">{prefix}</span>{item.name}{twin ? ' · ' + item.id.slice(-6) : ''}</span>
              {item.meta && <small className="asset-pick-meta">{item.meta}</small>}
            </label>
            {extra?.(item, checked)}
          </div>
        })}
      </div>
    </>}
  </fieldset>
}

export function sizeText(size?: number) {
  if (typeof size !== 'number') return undefined
  return size >= 1048576 ? (size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.ceil(size / 1024)) + ' KB'
}
