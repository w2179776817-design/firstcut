import { useEffect, useRef, useState } from 'react'
import { reducedMotion } from '../motion'
import './director.css'

type ActivityProps = {
  label: string
  detail?: string
  /** The work is over: the line dissolves (blurs, spreads, fades) before the page removes it. */
  leaving?: boolean
}

/** How long a finished working line takes to dissolve; matches `director-dissolve` in director.css. */
export const DISSOLVE_MS = 420

/**
 * The small grey line under the conversation while the studio is working: three orbiting dots and a
 * label with a soft sheen. It fades in when work starts, a new step's label fades in over the old one,
 * and when the work is done it dissolves so whatever replaces it can take its place.
 */
export default function DirectorActivity({ label, detail, leaving = false }: ActivityProps) {
  // Waiting notes belong to one step; a new label starts them over without a stale frame.
  const [wait, setWait] = useState({ label, followup: false, elapsed: '' })
  const shown = wait.label === label ? wait : { label, followup: false, elapsed: '' }
  useEffect(() => {
    const note = (patch: Partial<typeof wait>) => setWait(w => ({ ...(w.label === label ? w : { label, followup: false, elapsed: '' }), ...patch }))
    // Until the plan arrives, describe the same ongoing task without claiming a shot is ready.
    const followup = label.includes('正在思考') ? window.setTimeout(() => note({ followup: true }), 5200) : undefined
    const first = window.setTimeout(() => note({ elapsed: '已等待超过 15 秒' }), 15_000)
    const second = window.setTimeout(() => note({ elapsed: '已等待超过 1 分钟' }), 60_000)
    return () => { clearTimeout(followup); clearTimeout(first); clearTimeout(second) }
  }, [label])
  const caption = shown.followup ? '我还在想，这条片的镜头该怎么接。' : label
  const note = [detail, shown.elapsed].filter(Boolean).join(' · ')

  return <div className="director-activity" data-leaving={leaving ? '' : undefined}
    role="status" aria-live="polite" aria-atomic="true" aria-hidden={leaving || undefined}>
    <span className="director-orbit" aria-hidden="true"><i /><i /><i /></span>
    <div className="director-activity-copy">
      <span key={caption} className="director-activity-label">{caption}</span>
      {note && <small key={note}>{note}</small>}
    </div>
  </div>
}

/**
 * Keeps a working line on screen while it dissolves after `working` turns off, with the last words it showed.
 * `mounted` stays true until the dissolve has finished.
 */
export function useLinger(working: boolean, label = '', detail?: string) {
  const kept = useRef({ label, detail })
  if (working && label) kept.current = { label, detail }
  const [gone, setGone] = useState(!working)
  useEffect(() => {
    if (working) { setGone(false); return }
    if (reducedMotion()) { setGone(true); return }
    const timer = window.setTimeout(() => setGone(true), DISSOLVE_MS)
    return () => clearTimeout(timer)
  }, [working])
  return { mounted: working || !gone, leaving: !working, label: kept.current.label, detail: kept.current.detail }
}

/** A working line that appears while `show` is on and dissolves once it turns off. */
export function ActivityLine({ show, label, detail }: { show: boolean; label: string; detail?: string }) {
  const line = useLinger(show, label, detail)
  return line.mounted ? <DirectorActivity label={line.label} detail={line.detail} leaving={line.leaving} /> : null
}
