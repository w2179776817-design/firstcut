import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react'
import { Icon } from '../home/Icon'
import Sheet from '../shared/Sheet'
import './director.css'

export type ReferenceImage = {
  id: string
  shotNumber: number
  url: string
  description?: string
}

type GalleryProps = {
  images: readonly ReferenceImage[]
  ratio?: string
  onAvailabilityChange?: (available: boolean) => void
}
type LoadState = { status: 'ready' | 'failed' | 'loading'; attempt: number }

export default function ReferenceGallery(props: GalleryProps) {
  // Each proposal has its own URLs. Appending another frame must not close an open viewer.
  const group = props.images[0]?.url ?? ''
  return <Gallery key={group} {...props} />
}

function Gallery({ images, ratio, onAvailabilityChange }: GalleryProps) {
  const [index, setIndex] = useState(0)
  const [expanded, setExpanded] = useState(false)
  const [loads, setLoads] = useState<Record<string, LoadState>>({})
  const opener = useRef<HTMLButtonElement>(null)
  const touch = useRef<{ id: number; x: number; y: number } | null>(null)
  const swiped = useRef(false)
  const reported = useRef<boolean | undefined>(undefined)
  const visible = Math.min(index, images.length - 1)
  const current = images[visible]
  const many = images.length > 1
  // A director's correction keeps the shot ID and replaces the image URL.
  const ready = images.length > 0 && images.every(image => loads[image.url]?.status === 'ready')
  const failed = images.some(image => loads[image.url]?.status === 'failed')

  useLayoutEffect(() => {
    if (reported.current !== ready) {
      reported.current = ready
      onAvailabilityChange?.(ready)
    }
  }, [ready, onAvailabilityChange])

  if (!current) return null
  const name = '第 ' + current.shotNumber + ' 镜'
  const position = (visible + 1) + ' / ' + images.length
  const [w, h] = (ratio || '3:4').split(':').map(Number)
  const frameRatio = w > 0 && h > 0 && Number.isFinite(w / h) ? w / h : 0.75

  function updateLoad(id: string, status: 'ready' | 'failed', attempt: number) {
    setLoads(previous => {
      const before = previous[id]
      if ((before?.attempt ?? 0) !== attempt || before?.status === status) return previous
      return { ...previous, [id]: { status, attempt } }
    })
  }
  function reloadFailed() {
    setLoads(previous => Object.fromEntries(Object.entries(previous).map(([id, entry]) =>
      [id, entry.status === 'failed' ? { status: 'loading', attempt: entry.attempt + 1 } : entry])))
  }
  function step(delta: number) {
    setIndex(previous => (Math.min(previous, images.length - 1) + delta + images.length) % images.length)
  }
  function onArrow(event: KeyboardEvent<HTMLElement>) {
    if (!many || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key === 'ArrowLeft') step(-1)
    else if (event.key === 'ArrowRight') step(1)
    else if (event.key === 'Home') setIndex(0)
    else if (event.key === 'End') setIndex(images.length - 1)
    else return
    event.preventDefault()
    event.stopPropagation()
  }
  function pointerDown(event: PointerEvent<HTMLElement>) {
    if (!many || !event.isPrimary || event.button !== 0) return
    swiped.current = false
    touch.current = { id: event.pointerId, x: event.clientX, y: event.clientY }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  function pointerUp(event: PointerEvent<HTMLElement>) {
    const start = touch.current
    if (!start || start.id !== event.pointerId) return
    touch.current = null
    const dx = event.clientX - start.x, dy = event.clientY - start.y
    if (Math.abs(dx) < 34 || Math.abs(dx) < Math.abs(dy) * 1.3) return
    swiped.current = true
    step(dx < 0 ? 1 : -1)
  }
  const gesture = { onPointerDown: pointerDown, onPointerUp: pointerUp, onPointerCancel: () => { touch.current = null } }

  function controls() {
    return <div className="director-gallery-controls">
      <span className="director-gallery-position" aria-live="polite" aria-atomic="true">
        <span>{name}</span><span aria-hidden="true"> · </span>
        <span aria-hidden="true">{position}</span><span className="sr-only">，第 {visible + 1} 张，共 {images.length} 张</span>
      </span>
      {many && <span className="director-gallery-arrows">
        <button type="button" aria-label="上一张参考图" onClick={() => step(-1)}><Icon name="chevronLeft" size={16} /></button>
        <button type="button" aria-label="下一张参考图" onClick={() => step(1)}><Icon name="chevronRight" size={16} /></button>
      </span>}
    </div>
  }

  return <section className="director-gallery" aria-label="分镜参考图" onKeyDown={onArrow}
    style={{ '--director-frame-ratio': frameRatio } as CSSProperties}>
    <button ref={opener} type="button" className="director-deck" aria-haspopup="dialog" aria-label={'放大' + name + '参考图'}
      {...gesture} onClick={event => {
        if (event.detail && swiped.current) { swiped.current = false; return }
        if (loads[current.url]?.status === 'ready') setExpanded(true)
      }}>
      {images.map((image, i) => {
        const depth = (i - visible + images.length) % images.length
        const load = loads[image.url], attempt = load?.attempt ?? 0
        return <span key={image.id} className="director-card" data-depth={depth} hidden={depth > 2} aria-hidden="true">
          <img key={image.url + ':' + attempt} src={image.url} alt="" draggable={false} decoding="async"
            onLoad={() => updateLoad(image.url, 'ready', attempt)} onError={() => updateLoad(image.url, 'failed', attempt)}
            data-failed={load?.status === 'failed' || undefined} />
          {load?.status === 'failed' && <span className="director-card-unavailable">参考图暂不可读</span>}
        </span>
      })}
    </button>
    {controls()}
    {failed && <div className="director-gallery-retry">
      <small role="status">部分参考图未能读取。</small>
      <button type="button" className="trial-plain-btn" onClick={reloadFailed}>重新读取图片</button>
    </div>}
    {expanded && <Sheet title={name + '参考图'} closeLabel="关闭参考图" className="director-viewer"
      onClose={() => { setExpanded(false); opener.current?.focus({ preventScroll: true }) }}>
      <div className="director-viewer-stage" {...gesture}>
        {loads[current.url]?.status === 'ready' ? <img src={current.url} alt={current.description || name + '参考画面'} draggable={false}
          onError={() => updateLoad(current.url, 'failed', loads[current.url]?.attempt ?? 0)} /> :
          <p role="status">{loads[current.url]?.status === 'failed' ? '参考图暂不可读' : '正在读取参考图…'}</p>}
      </div>
      {controls()}
      {loads[current.url]?.status === 'failed' && <button type="button" className="trial-soft-btn" onClick={reloadFailed}>重新读取图片</button>}
    </Sheet>}
  </section>
}
