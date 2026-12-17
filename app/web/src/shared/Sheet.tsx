import { useEffect, useId, useRef, type MutableRefObject, type ReactNode } from 'react'
import { Icon } from '../home/Icon'
import { afterExit } from '../transitions'
import './shared.css'

export type SheetProps = {
  title: string
  children: ReactNode
  onClose: () => void
  busy?: boolean
  dark?: boolean
  wide?: boolean
  closeLabel?: string
  className?: string
  /** Receives a function that closes the sheet with its exit animation (for closes the page decides, such as after a confirmation). */
  closeRef?: MutableRefObject<(() => void) | undefined>
}

/**
 * Unified modal dialog / mobile bottom sheet primitive.
 * Desktop renders centered; mobile docks cleanly to the bottom edge with sticky header & footer.
 * Every close (button, Esc, backdrop, or the page through closeRef) plays the exit animation first and
 * tells the page afterwards, so the sheet slides away instead of vanishing.
 */
export default function Sheet({
  title,
  children,
  onClose,
  busy = false,
  dark = false,
  wide = false,
  closeLabel = '关闭窗口',
  className = '',
  closeRef,
}: SheetProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const unmounting = useRef(false)
  const closing = useRef(false)
  const pressedOutside = useRef(false)
  const latestClose = useRef(onClose)
  latestClose.current = onClose
  const headingId = useId()

  /** Starts the exit animation once; the page learns about the close when it has finished. */
  function requestClose() {
    const dialog = ref.current
    if (!dialog || closing.current || unmounting.current) return
    closing.current = true
    if (dialog.open) dialog.close()
    afterExit(dialog, () => { if (!unmounting.current) latestClose.current() })
  }

  useEffect(() => {
    const dialog = ref.current!
    unmounting.current = false
    closing.current = false
    dialog.showModal()
    return () => {
      unmounting.current = true
      if (dialog.open) dialog.close()
    }
  }, [])

  const requestCloseRef = useRef<() => void>(() => {})
  requestCloseRef.current = requestClose

  useEffect(() => {
    if (!closeRef) return
    const close = () => requestCloseRef.current()
    closeRef.current = close
    return () => { if (closeRef.current === close) closeRef.current = undefined }
  }, [closeRef])

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (!busy) dialog.setAttribute('closedby', 'any')
    else dialog.removeAttribute('closedby')
  }, [busy])

  function isOutside(x: number, y: number, el: HTMLDialogElement) {
    const r = el.getBoundingClientRect()
    return x < r.left || x > r.right || y < r.top || y > r.bottom
  }
  const classes = ['ui-sheet', dark && 'is-dark', wide && 'is-wide', className].filter(Boolean).join(' ')
  return (
    <dialog
      className={classes}
      ref={ref}
      aria-labelledby={headingId}
      onCancel={e => { e.preventDefault(); if (!busy) requestClose() }}
      onClose={() => {
        // A light dismiss (backdrop tap) closes the dialog natively; finish the exit before telling the page.
        if (unmounting.current || closing.current || busy) return
        closing.current = true
        afterExit(ref.current!, () => { if (!unmounting.current) latestClose.current() })
      }}
      onPointerDown={e => {
        if (!busy && !('closedBy' in HTMLDialogElement.prototype)) {
          pressedOutside.current = isOutside(e.clientX, e.clientY, e.currentTarget)
        }
      }}
      onPointerCancel={() => { pressedOutside.current = false }}
      onPointerUp={e => {
        if (!busy && pressedOutside.current && isOutside(e.clientX, e.clientY, e.currentTarget)) requestClose()
        pressedOutside.current = false
      }}
    >
      <header className="ui-sheet-head">
        <h2 id={headingId}>{title}</h2>
        <button
          className="ui-icon-btn"
          autoFocus
          disabled={busy}
          type="button"
          aria-label={closeLabel}
          onClick={requestClose}
        >
          <Icon name="close" size={18} />
        </button>
      </header>
      {children}
    </dialog>
  )
}
