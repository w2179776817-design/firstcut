import { lazy, Suspense, useEffect, useRef, useState, type CSSProperties, type MutableRefObject, type ReactNode } from 'react'
import type { TrialDirectorReview, TrialShot, TrialVersion } from '../../../server/src/trialTypes'
import { triggerHaptic } from '../haptics'
import { Icon } from '../home/Icon'
import SharedSheet from '../shared/Sheet'

const OceanCanvas = lazy(() => import('../home/OceanCanvas'))
const ReferenceGallery = lazy(() => import('./ReferenceGallery'))

export function ShotReferences({ images, shots, ratio, onAvailabilityChange }: {
  images: TrialDirectorReview['images']; shots: TrialShot[]; ratio: string
  onAvailabilityChange?: (available: boolean) => void
}) {
  const frames = shots.flatMap((shot, index) => {
    const image = images.find(frame => frame.shotId === shot.id)
    return image ? [{ id: shot.id, shotNumber: index + 1, url: image.url, description: shot.prompt }] : []
  })
  return <Suspense fallback={<p className="trial-muted" role="status">正在打开参考图…</p>}>
    <ReferenceGallery images={frames} ratio={ratio} onAvailabilityChange={onAvailabilityChange} />
  </Suspense>
}

export const statusText = { queued: '排队中', working: '制作中', paused: '等待在线服务', submitting: '正在提交', generating: '正在生成', retrieving: '正在取回', ready: '已完成', failed: '失败', unknown: '待核对' }
export const opText = { create: '制作', reroll: '重做镜头', insert: '插入镜头', delete: '移除镜头', trim: '裁剪时长', caption: '修改字幕', reorder: '调整顺序', mute: '静音', crop: '拉近构图', music: '更换配乐', endcard: '修改片尾', grade: '全片调色', erase_subtitle: '擦除画内字' }
export const number = (n: number) => String(n).padStart(2, '0')
export const seconds = (value: number) => Number(value.toFixed(2)) + ' 秒'
export const visibleSeconds = (shot: TrialShot) => shot.timelineFrames === undefined ? shot.seconds : shot.timelineFrames / 24
export type Pick = { versionId: string; shotId?: string }
export type Anchor = { versionId: string; shotId: string; at: number; fromPlayer?: boolean }
export function Sheet({ title, children, onClose, busy = false, dark = false, closeRef }: { title: string; children: ReactNode; onClose: () => void; busy?: boolean; dark?: boolean; closeRef?: MutableRefObject<(() => void) | undefined> }) {
  return <SharedSheet title={title} onClose={onClose} busy={busy} dark={dark} wide={dark} closeRef={closeRef} className={'trial-sheet' + (dark ? ' trial-dark' : '')}>
    {children}
  </SharedSheet>
}

/** A whole thumbnail is a status window. Only a visible running task gets an animation loop. */
function FishWindow({ running }: { running: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const el = ref.current!
    let intersects = false
    const media = matchMedia('(prefers-reduced-motion: reduce)')
    const sync = () => setVisible(intersects && !document.hidden && !media.matches)
    const measure = () => { const box = el.getBoundingClientRect(); intersects = box.top < innerHeight && box.bottom > 0; sync() }
    const observer = typeof IntersectionObserver !== 'undefined' ? new IntersectionObserver(entries => {
      intersects = Boolean(entries[0]?.isIntersecting); sync()
    }) : undefined
    if (observer) observer.observe(el)
    else { measure(); window.addEventListener('scroll', measure, true); window.addEventListener('resize', measure) }
    document.addEventListener('visibilitychange', sync)
    media.addEventListener('change', sync)
    return () => { observer?.disconnect(); window.removeEventListener('scroll', measure, true); window.removeEventListener('resize', measure); document.removeEventListener('visibilitychange', sync); media.removeEventListener('change', sync) }
  }, [])
  return <div className="trial-fish" ref={ref} aria-hidden="true">
    {visible && running
      ? <Suspense fallback={<span className="trial-still-fish">{'><(((°>'}</span>}>
          <OceanCanvas mode="browse" playing speed={1.15} className="trial-fish-canvas" />
        </Suspense>
      : <span className="trial-still-fish">{'><(((°>'}</span>}
  </div>
}
function Surface({ poster, ready, live, label }: { poster?: string; ready: boolean; live: boolean; label: string }) {
  const [loaded, setLoaded] = useState(false)
  return <div className="trial-frame">
    {poster && <img src={poster} loading="lazy" decoding="async" onLoad={() => setLoaded(true)} className={loaded ? 'loaded' : ''} alt="" />}
    {!poster && !ready && <FishWindow running={live} />}
    {ready && <span className="trial-play" aria-hidden="true"><Icon name="play" filled size={20} /></span>}
    <small className="trial-frame-label">{label}</small>
  </div>
}
export function MediaGrid({ version, onOpen, onRevise, busy }: { version: TrialVersion; onOpen: (pick: Pick) => void; onRevise: (anchor: Anchor) => void; busy: boolean }) {
  const [w, h] = version.ratio.split(':').map(Number)
  // Width over height lets the shot strip size every tile from one row height, whatever the frame.
  return <div className="trial-grid" style={{ '--trial-aspect': version.ratio.replace(':', ' / '), '--trial-wh': w > 0 && h > 0 ? String(w / h) : '0.5625' } as CSSProperties}>
    <figure className="trial-final-tile"><button type="button" className="trial-tile" aria-label="预览完整成片" onClick={() => { triggerHaptic('tap'); onOpen({ versionId: version.id }) }}>
      <Surface key={version.finalPosterUrl || version.id} poster={version.finalPosterUrl} ready={!!version.finalUrl} live={version.status === 'working'} label={statusText[version.status]} />
    </button><figcaption><strong>完整成片</strong><small>{seconds(version.shots.reduce((n, s) => n + visibleSeconds(s), 0) + (version.endCard?.seconds ?? 0))}</small></figcaption></figure>
    {version.shots.map((shot, i) => <figure key={shot.id}>
      <button type="button" className="trial-tile" onClick={() => { triggerHaptic('tap'); onOpen({ versionId: version.id, shotId: shot.id }) }} aria-label={'预览镜头 ' + number(i + 1)}>
        <Surface key={shot.posterUrl || shot.id} poster={shot.posterUrl} ready={!!shot.url}
          live={['submitting', 'generating', 'retrieving'].includes(shot.status)} label={statusText[shot.status]} />
      </button>
      <figcaption><span>{number(i + 1)}</span><strong>{shot.caption || shot.prompt}</strong><small>{seconds(visibleSeconds(shot))}</small></figcaption>
      {version.status === 'ready' && <button type="button" className="trial-tile-edit" aria-label={'改这段 · 镜头 ' + number(i + 1)} disabled={busy}
        onClick={() => { triggerHaptic('tap'); onRevise({ versionId: version.id, shotId: shot.id, at: 0 }) }}>改这段</button>}
    </figure>)}
  </div>
}
function anchorAt(version: TrialVersion, shot: TrialShot | undefined, time: number): Anchor | undefined {
  if (shot) return { fromPlayer: true, versionId: version.id, shotId: shot.id, at: Math.min(Math.max(0, time), visibleSeconds(shot)) }
  let start = 0
  for (const [i, s] of version.shots.entries()) {
    const duration = visibleSeconds(s)
    if (time < start + duration || i === version.shots.length - 1) return { fromPlayer: true, versionId: version.id, shotId: s.id, at: Math.max(0, Math.min(duration, time - start)) }
    start += duration
  }
}
export function Player({ pick, versions, onClose, onRevise }: { pick: Pick; versions: TrialVersion[]; onClose: () => void; onRevise: (anchor: Anchor) => void }) {
  const version = versions.find(v => v.id === pick.versionId)!
  const parent = versions.find(v => v.id === version.parentId)
  const [compare, setCompare] = useState(false)
  const playback = useRef<HTMLVideoElement>(null)
  const seek = useRef(0)
  const [time, setTime] = useState(0)
  const show = compare && parent ? parent : version
  const target = pick.shotId ? show.shots.find(s => s.id === pick.shotId) : undefined
  const i = target ? show.shots.indexOf(target) : -1
  const src = pick.shotId ? target?.url : show.finalUrl
  const poster = pick.shotId ? target?.posterUrl : show.finalPosterUrl
  const status = target?.status ?? show.status
  const anchor = () => anchorAt(show, target, playback.current?.currentTime ?? time)
  const label = pick.shotId ? (i < 0 ? '原版无此镜头' : '镜头 ' + number(i + 1)) : '完整成片'
  function swap(old: boolean) { triggerHaptic('toggle'); seek.current = playback.current?.currentTime ?? 0; playback.current?.pause(); setCompare(old) }
  return <Sheet title={label} dark onClose={onClose}>
    {parent && <div className="trial-compare" role="group" aria-label="新旧版本对比">
      <button type="button" aria-pressed={compare} onClick={() => swap(true)}>原版</button>
      <button type="button" aria-pressed={!compare} onClick={() => swap(false)}>新版</button></div>}
    <div className="trial-screen" style={{ aspectRatio: show.ratio.replace(':', ' / ') }}>
      {src ? <video key={src} ref={playback} src={src} poster={poster} controls playsInline preload="metadata" aria-label={label}
        onLoadedMetadata={e => { const el = e.currentTarget; el.currentTime = Math.min(seek.current || 0, Number.isFinite(el.duration) ? el.duration : 0); setTime(el.currentTime) }}
        onTimeUpdate={e => setTime(e.currentTarget.currentTime)} /> :
        <><FishWindow running={['working', 'submitting', 'generating', 'retrieving'].includes(status)} />
          <p>{pick.shotId && !target ? '原版无此镜头' : statusText[status]}</p></>}
    </div>
    <p className="trial-play-prompt">{target?.prompt ?? show.prompt}</p>
    {(target?.error || show.error) && <p role="status">{target?.error || show.error}</p>}
    {src && <footer className="trial-player-actions">
      <a className="trial-soft-btn" href={src + '?download=1'} download><Icon name="download" size={18} />下载</a>
      <button type="button" className="trial-light-btn" disabled={show.status !== 'ready'} onClick={() => {
        const result = anchor(); if (result) { triggerHaptic('tap'); playback.current?.pause(); onRevise(result) }
      }}>改这段 · {seconds(time)}</button>
    </footer>}
  </Sheet>
}
