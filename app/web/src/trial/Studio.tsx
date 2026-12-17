import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { req } from '../api'
import { triggerHaptic } from '../haptics'
import { enter, leave, resizeFrom, scrollPane, useEnterRef } from '../motion'
import { Icon } from '../home/Icon'
import type { ProjectMedia } from '../pages/projectData'
import { ExpressiveLoader, ShapeEmblem } from '../shared/ExpressiveShapes'
import StatusBadge, { statusTone } from '../shared/StatusBadge'
import { UploadProgress, useUpload } from '../shared/Upload'
import { getThemeScheme, getThemeSeed, setThemeScheme, setThemeSeed, THEME_CHANGE_EVENT, THEME_SCHEMES, THEME_SEEDS, type ThemeScheme, type ThemeSeed } from '../theme'
import { directorApproved, hasAllReferenceImages, needsReferenceReview, trialApi, type ConfirmOptions, type QuoteInput, type TrialColorGrade, type TrialEndCard, type TrialQuote, type TrialScope, type TrialState, type TrialVersion } from './api'
import { colorGradeName, readBrief, requestOf, templateName, wantsLocalVideo } from './brief'
import { readStudioDraft, saveStudioDraft } from './createDraft'
import { matchesEditTarget, readEditDraft, saveEditDraft, type EditDraft } from './editDraft'
import { choiceFromVersion, Composer, emptyChoice, type Choice, type Fresh } from './Editors'
import { MediaGrid, number, opText, Player, seconds, Sheet, ShotReferences, statusText, visibleSeconds, type Anchor, type Pick } from './Media'
import type { Adjusted } from './Review'
import DirectorActivity, { ActivityLine, useLinger } from './DirectorActivity'
import StreamText from './StreamText'
import { readTrialRoute } from './route'
import './studio.css'
import { editBase, namesShot, rootPrompt, shotAnswer, understand } from './talkEdit'

const Review = lazy(() => import('./Review').then(module => ({ default: module.Review })))
const EditComposer = lazy(() => import('./EditComposer').then(module => ({ default: module.EditComposer })))

/** initialPrompt and initialFiles are what she typed and attached on the home page for this new work. */
type Props = { scope: TrialScope; id: string; initialPrompt?: string; initialFiles?: File[]; onBack?: () => void }
type Dialog = { type: 'adopt' | 'reject'; versionId: string } | { type: 'archive' } | { type: 'menu' }
/** What a new version after a cut starts from: the brief, frame, length and packaging of the version it replaces. */
type Basis = { brief: string; ratio: string; seconds: number; templateId?: string; bgmId?: string; endCard?: TrialEndCard; colorGrade?: TrialColorGrade }
const ongoing = (v: TrialVersion) => v.status === 'working' || v.status === 'queued'
const canRecover = (v: TrialVersion) => v.retryableLocal || (v.status === 'unknown' && v.providerRecovery !== 'verify')

const studioStarters = [
  ['咖啡馆晨光探店', '咖啡馆早晨开门，暖阳洒在桌面，手冲浓缩特写，探店种草，两个镜头 10 秒'],
  ['新品桌面大片', '新品饮品摆在木桌中央，镜头缓慢推近，光影质感，竖屏 10 秒'],
  ['旅行慢镜纪实', '海边黄昏散步，电影感柔和调色，远景衔接人物背影，15 秒'],
] as const

function CutReview({ result, ready, busy, onRefresh, onRescueCut }: {
  result: NonNullable<TrialVersion['cutReview']>
  ready: boolean
  busy: boolean
  onRefresh: () => void
  onRescueCut?: (from: number, to: number, note: string) => void
}) {
  const progress = '已检查 ' + result.checked + ' / ' + result.total + ' 个切点'
  const summary = {
    checking: '导演正在查看相邻镜头切换前后的画面。',
    passed: '已检查的切点没有发现明显问题。',
    attention: '导演发现了值得回看的切点。',
    unavailable: '这次切点抽查没有完成。',
    offline: '离线演示没有检查真实成片画面。',
  }[result.status]
  return <section className="trial-timing" aria-label="成片切点抽查"><h3>成片切点抽查</h3>
    <p role="status">{summary}{result.status !== 'offline' && result.total > 0 && ' ' + progress + '。'}</p>
    {result.note && <p className="trial-muted">{result.note}</p>}
    {result.findings.length > 0 && <ul>{result.findings.map(finding =>
      <li key={finding.from + '-' + finding.to}>
        <b>第 {finding.from} 镜 → 第 {finding.to} 镜</b>
        <p>{finding.note}</p>
        {ready && onRescueCut && <button type="button" className="trial-soft-btn" disabled={busy} onClick={() => onRescueCut(finding.from, finding.to, finding.note)}>
          拿第 {finding.from} 镜末帧重拍第 {finding.to} 镜
        </button>}
      </li>)}</ul>}
    {result.status === 'unavailable' && result.retryable && <><p className="trial-muted">重试只检查现有成片，在线审查可能另行计费。</p>
      <button type="button" className="trial-soft-btn" disabled={busy} onClick={onRefresh}>重试切点检查</button></>}
  </section>
}

function VersionMessage({ v, index, totalCount, isLatest, current, events, onOpen, onRevise, onRescueCut, onAdopt, onReject, onRefresh, onReuse, busy, animateIn }: {
  v: TrialVersion; index: number; totalCount: number; isLatest: boolean; current: boolean; events: TrialState['events']; onOpen: (p: Pick) => void
  onRevise: (anchor: Anchor) => void; onRescueCut: (from: number, to: number, note: string) => void; onAdopt: () => void; onReject: () => void; onRefresh: () => void; onReuse: () => void; busy: boolean
  animateIn: boolean
}) {
  const [expanded, setExpandedState] = useState(false)
  const [referencesOpen, setReferencesOpen] = useState(false)
  // Expanding or folding a version animates between its two heights instead of jumping.
  const card = useRef<HTMLElement | null>(null)
  const heightBefore = useRef<number | undefined>(undefined)
  const attach = useEnterRef<HTMLElement>(animateIn, 8, el => { card.current = el })
  const setExpanded = (next: boolean) => { heightBefore.current = card.current?.offsetHeight; setExpandedState(next) }
  useLayoutEffect(() => { resizeFrom(card.current, heightBefore.current); heightBefore.current = undefined }, [expanded])
  const done = v.shots.filter(s => s.status === 'ready').length
  const changes = events.filter(e => e.versionId === v.id)
  const ready = v.status === 'ready'
  const lastDecision = changes.filter(e => ['adopt', 'rollback', 'reject'].includes(e.kind)).at(-1)
  const rejected = !current && lastDecision?.kind === 'reject'
  const styleLabel = templateName(v.templateId)
  const gradeLabel = v.colorGrade ? colorGradeName(v.colorGrade) : undefined
  const endSec = v.endCard?.seconds ?? 0
  const totalSec = seconds(v.shots.reduce((sum, s) => sum + visibleSeconds(s), 0) + endSec)
  const collapsible = totalCount > 2 && !current && !isLatest && ready
  const collapsed = collapsible && !expanded
  const summaryLine = [v.shots.length + ' 个镜头', totalSec, v.ratio, styleLabel, gradeLabel && '调色「' + gradeLabel + '」', v.bgmName && '配乐「' + v.bgmName + '」', v.endCard && '含片尾'].filter(Boolean).join(' · ')
  if (collapsed) {
    const posters = [v.finalPosterUrl, ...v.shots.map(s => s.posterUrl)].filter((p): p is string => Boolean(p)).slice(0, 4)
    return <article ref={attach} className="trial-message is-compact" id={'trial-v-' + v.id} tabIndex={-1} aria-label={'版本 ' + (index + 1) + ' · ' + statusText[v.status]}>
      <div className="trial-compact-head">
        <div className="trial-compact-copy">
          <div className="trial-reply-head">
            <strong>{opText[v.operation]} · 版本 {number(index + 1)}</strong>
            <StatusBadge label={rejected ? '暂不采用' : statusText[v.status]} tone={rejected ? 'neutral' : statusTone(v.status)} />
          </div>
          <p className="trial-compact-prompt">{v.prompt}</p>
          <p className="trial-muted">{summaryLine}</p>
          {v.cutReview?.status === 'attention' && <p className="trial-muted">成片切点抽查 · {v.cutReview.findings.length} 处建议回看</p>}
        </div>
        {posters.length > 0 && <div className="trial-compact-thumbs" aria-hidden="true">{posters.map((src, i) => <img key={i} src={src} alt="" loading="lazy" decoding="async" />)}</div>}
      </div>
      <div className="trial-result-actions">
        <button type="button" className="trial-soft-btn" aria-expanded={false} onClick={() => setExpanded(true)}>展开镜头</button>
        <button type="button" className="trial-soft-btn" disabled={busy} onClick={onAdopt}>采用此版本</button>
        {!rejected && <button type="button" className="trial-plain-btn" disabled={busy} onClick={onReject}>暂不采用</button>}
        {v.parentId && v.finalUrl && <button type="button" className="trial-plain-btn" onClick={() => onOpen({ versionId: v.id })}>对比原版</button>}
      </div>
    </article>
  }
  return <article ref={attach} className={'trial-message is-card' + (current ? ' is-adopted' : '')} id={'trial-v-' + v.id} tabIndex={-1} aria-label={'版本 ' + (index + 1) + ' · ' + statusText[v.status]}>
    <p className="trial-user-bubble">{v.prompt}</p>
    <div className="trial-card-surface">
      <div className="trial-reply-head">
        <ShapeEmblem variant="clover" tone="secondary" className="trial-version-emblem"><Icon name="film" size={16} /></ShapeEmblem>
        <strong>{opText[v.operation]} · 版本 {number(index + 1)}</strong>
        <StatusBadge label={current ? '已采用' : rejected ? '暂不采用' : statusText[v.status]} tone={current ? 'ok' : rejected ? 'neutral' : statusTone(v.status)} />
        {current && <span className="sr-only"><Icon name="checkCircle" size={14} /></span>}
        {collapsible && <button type="button" className="trial-plain-btn trial-collapse-btn" aria-expanded={true} onClick={() => setExpanded(false)}>收起</button>}
      </div>
      {v.directorMessage && <p className="trial-reply-text">{v.directorMessage}</p>}
      {!!v.reviewedImages?.length && <details className="trial-drawer" open={referencesOpen} onToggle={e => setReferencesOpen(e.currentTarget.open)}>
        <summary>已确认的参考图（{v.reviewedImages.length} 张）</summary>
        {referencesOpen && <ShotReferences images={v.reviewedImages} shots={v.shots} ratio={v.ratio} />}
      </details>}
      <p className="trial-summary">{summaryLine}</p>
      <ActivityLine show={ongoing(v) && v.cutReview?.status !== 'checking'} label={statusText[v.status]} detail={changes.at(-1)?.detail} />
      <details className="trial-progress"><summary><i className={'trial-dot is-' + v.status} /> {statusText[v.status]}<span><span key={done} className="tick">{done}</span> / {v.shots.length} 镜就绪</span></summary>
        <ol>{changes.slice(-16).map((event, i) => <li key={event.at + i}><time>{new Date(event.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</time> {event.detail}</li>)}</ol>
        <p>预计 {v.estimatedCredits} 积分 · {typeof v.actualCredits === 'number' ? '实耗 ' + v.actualCredits + ' 积分' : v.estimatedCredits === 0 ? '本地剪辑 · 0 积分' : '最终以平台实际账单为准'}</p>
      </details>
      {v.cutReview && <CutReview result={v.cutReview} ready={ready} busy={busy} onRefresh={onRefresh} onRescueCut={onRescueCut} />}
      <MediaGrid version={v} onOpen={onOpen} onRevise={onRevise} busy={busy} />
      {v.error && <p className="trial-error" role="status">{v.error}</p>}
      {canRecover(v) && <button className="trial-soft-btn" type="button" disabled={busy} onClick={onRefresh}>
        {v.retryableLocal && v.providerRecovery !== 'query' ? '继续本地处理' : '核对原任务状态'}
      </button>}
      {v.status === 'unknown' && v.providerRecovery === 'verify' && <p className="trial-muted">请先核对这条原任务的状态。</p>}
      {v.status === 'failed' && !v.retryableLocal && <div><button className="trial-soft-btn" type="button" disabled={busy} onClick={onReuse}>以原需求重新起草</button></div>}
      {ready && <div className="trial-result-actions">
        {!current && !rejected && <button className="trial-plain-btn" disabled={busy} onClick={onReject}>暂不采用</button>}
        {!current && <button className="trial-soft-btn" disabled={busy} onClick={onAdopt}>采用此版本</button>}
        {v.parentId && v.finalUrl && <button className="trial-plain-btn" onClick={() => onOpen({ versionId: v.id })}>对比原版</button>}
      </div>}
    </div>
  </article>
}

/** One of her messages; a newly sent one rises from the message box below. */
function Bubble({ text, animateIn }: { text: string; animateIn: boolean }) {
  const attach = useEnterRef<HTMLParagraphElement>(animateIn, 14)
  return <p ref={attach} className="trial-user-bubble">{text}</p>
}

export default function Studio(props: Props) { return <Session key={props.scope + '/' + props.id} {...props} /> }
function Session({ scope, id, initialPrompt, initialFiles, onBack }: Props) {
  const api = useMemo(() => trialApi(scope, id), [scope, id])
  const uploader = useUpload()
  const [state, setState] = useState<TrialState>()
  const [assets, setAssets] = useState<ProjectMedia[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const [quote, setQuote] = useState<TrialQuote>()
  const drawing = useRef(false)
  useEffect(() => {
    drawing.current = quote?.directorReview?.status === 'drawing' || !!quote?.directorReview?.finishingCurrent
  }, [quote])
  const [settingsEdited, setSettingsEdited] = useState(false)
  function markDraftChanged() {
    if (!quote) return
    setSettingsEdited(true)
    try { sessionStorage.setItem('trial-edited-' + quote.id, '1') } catch { /* editing still blocks this page */ }
  }
  const [dialog, setDialog] = useState<Dialog>()
  // Closes the open sheet with its exit animation; the sheet clears `dialog` once it has slid away.
  const sheetClose = useRef<() => void>(undefined)
  const closeSheet = useCallback(() => { if (sheetClose.current) sheetClose.current(); else setDialog(undefined) }, [])
  const [playing, setPlaying] = useState<Pick>()
  const [anchor, setAnchor] = useState<Anchor>()
  const [group, setGroup] = useState('')
  const [visibleVersions, setVisibleVersions] = useState(8)
  const [pinnedVersion, setPinnedVersion] = useState('')
  const [fresh, setFresh] = useState<Fresh>()
  // What she just sent while the studio drafts its reply: shown as her message at once, returned to the box if drafting fails.
  const [pending, setPending] = useState<string>()
  const [seed, setSeedState] = useState<ThemeSeed>(getThemeSeed)
  const [scheme, setSchemeState] = useState<ThemeScheme>(getThemeScheme)
  const seeded = useRef(false)
  // The conversation before a cut: what she said since the last confirmation, and what the next proposal will use.
  const [talk, setTalk] = useState<string[]>([])
  const [note, setNote] = useState('')
  // After a cut: the studio's own reply when it needs to ask or cannot do what she said,
  // and the brief a whole new version starts from.
  const [reply, setReply] = useState<{ text: string; error?: boolean; pending?: string; shot?: number; versionId?: string }>()
  const [basis, setBasis] = useState<Basis>()
  const [savedDraft] = useState(() => readStudioDraft(scope, id))
  const [restoredEdit, setRestoredEdit] = useState<EditDraft>()
  const [draftText, setDraftText] = useState(savedDraft?.text ?? initialPrompt ?? '')
  const [choice, setChoice] = useState<Choice>(savedDraft?.choice ?? emptyChoice)
  const choiceTouched = useRef(false)
  function handleChoice(next: Choice) {
    choiceTouched.current = true
    markDraftChanged()
    setChoice(next)
  }
  const [ratio, setRatio] = useState(savedDraft?.ratio ?? '9:16')
  const [ratioSaid, setRatioSaid] = useState(!!savedDraft && savedDraft.ratio !== '9:16')
  const [length, setLength] = useState<number | undefined>(savedDraft?.length)
  const [templateId, setTemplateId] = useState(savedDraft?.templateId ?? 'auto')
  const [bgmId, setBgmId] = useState(savedDraft?.bgmId ?? '')
  const [bgmSaid, setBgmSaid] = useState(!!savedDraft?.bgmId)
  const [endCard, setEndCard] = useState<TrialEndCard>(savedDraft?.endCard ?? {})
  const [endCardSaid, setEndCardSaid] = useState(!!(savedDraft?.endCard.brand || savedDraft?.endCard.endLine))
  const [brandHint, setBrandHint] = useState<{ brand?: string; endLine?: string; visualTone?: string }>()
  const brandApplied = useRef(false)

  useEffect(() => {
    let alive = true
    req<{ brand?: string; slogan?: string; endLine?: string; visualTone?: string }>('GET', '/api/brand-memory')
      .then(mem => {
        if (!alive || !mem) return
        const endLine = mem.endLine?.trim() || mem.slogan?.trim() || undefined
        const brand = mem.brand?.trim() || undefined
        const visualTone = mem.visualTone?.trim() || undefined
        if (brand || endLine || visualTone) setBrandHint({ brand, endLine, visualTone })
      })
      .catch(() => {})
    return () => { alive = false }
  }, [])

  useEffect(() => {
    if (!state || !brandHint || brandApplied.current || endCardSaid || state.versions.length) return
    if (!brandHint.brand && !brandHint.endLine) return
    brandApplied.current = true
    setEndCard({ ...(brandHint.brand ? { brand: brandHint.brand } : {}), ...(brandHint.endLine ? { endLine: brandHint.endLine } : {}) })
  }, [state, brandHint, endCardSaid])

  useEffect(() => {
    const sync = () => { setSeedState(getThemeSeed()); setSchemeState(getThemeScheme()) }
    window.addEventListener(THEME_CHANGE_EVENT, sync)
    return () => window.removeEventListener(THEME_CHANGE_EVENT, sync)
  }, [])

  useEffect(() => {
    saveStudioDraft(scope, id, { text: draftText || pending || '', choice, ratio, length, templateId, bgmId, endCard })
  }, [scope, id, draftText, pending, choice, ratio, length, templateId, bgmId, endCard])
  // When reopening an existing work in a fresh session, restore the selected assets from the pending quote or latest cut
  // so "本次素材" stays accurate and "再做一版" keeps the original photos.
  useEffect(() => {
    if (!state || !assets.length || choiceTouched.current || choice.ids.length) return
    if (quote?.operation === 'create' && quote.assetIds.length) {
      const roles: Record<string, string> = {}
      const ids = quote.assetIds.filter(aid => {
        if (!assets.some(a => a.id === aid)) return false
        roles[aid] = quote.roles?.[aid] ?? 'reference'
        return true
      })
      if (ids.length) { setChoice({ ids, roles }); return }
    }
    if (!state.versions.length) return
    const latest = editBase(state) ?? state.versions.at(-1)
    if (!latest) return
    const restored = choiceFromVersion(latest, assets)
    if (restored.ids.length) setChoice(restored)
  }, [state, assets, quote, choice.ids.length])
  const proposal = useRef<HTMLDivElement>(null)
  // The conversation scrolls inside its own pane; the top bar and the message box stay on screen.
  const scroller = useRef<HTMLDivElement>(null)
  const scrollContent = useRef<HTMLDivElement>(null)
  const editPanel = useRef<HTMLDivElement | null>(null)
  const followEnd = useRef(true)
  // Content present when the studio opens stays still; what arrives afterwards eases in.
  const liveThread = useRef(false)
  // Only her own scrolling (finger, wheel, keys) hides or reveals the top bar; following new content never does.
  const userScrollUntil = useRef(0)
  const lastScrollTop = useRef(0)
  const replyRef = useEnterRef<HTMLElement>(liveThread.current)
  const editRef = useEnterRef<HTMLDivElement>(liveThread.current, 8, el => { editPanel.current = el })
  const scrollToEnd = useCallback((smooth = false) => {
    const el = scroller.current
    if (!el) return
    scrollPane(el, el.scrollHeight, smooth)
  }, [])
  /** Shows a new reply whole when it fits on screen; a taller one is shown from its start. */
  const reveal = useCallback((card: HTMLElement | null | undefined) => {
    const view = scroller.current
    if (!view || !card) return
    const smooth = liveThread.current
    if (card.offsetHeight > view.clientHeight) { followEnd.current = false; card.scrollIntoView?.({ block: 'start', behavior: smooth ? 'smooth' : 'auto' }) }
    else { followEnd.current = true; scrollToEnd(smooth) }
  }, [scrollToEnd])
  // While she reads the newest message, growing content (progress, a new reply) keeps it in view.
  const hasState = !!state
  useEffect(() => {
    const content = scrollContent.current
    if (!content || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => { if (followEnd.current) scrollToEnd(liveThread.current) })
    observer.observe(content)
    return () => observer.disconnect()
  }, [hasState, scrollToEnd])
  useEffect(() => { if (hasState) requestAnimationFrame(() => { liveThread.current = true }) }, [hasState])
  const scrollTarget = useRef<{ id: string; top?: number } | undefined>(undefined)
  useLayoutEffect(() => {
    const target = scrollTarget.current
    if (!target) return
    scrollTarget.current = undefined
    const node = document.getElementById('trial-v-' + target.id)
    if (!node) return
    if (target.top === undefined) {
      node.focus({ preventScroll: true }); node.scrollIntoView({ block: 'start' })
    } else {
      const distance = node.getBoundingClientRect().top - target.top
      if (distance && scroller.current) scroller.current.scrollTop += distance
    }
  }, [visibleVersions, pinnedVersion])
  const current = useRef<TrialState | undefined>(undefined)
  const active = useRef(false)
  const locked = useRef(false)
  const sequence = useRef(0)
  const boxSequence = useRef(0)
  const recovery = useRef<{ versionId: string; until: number }>(undefined)
  const root = useRef<HTMLElement>(null)
  const inputZone = useRef<HTMLDivElement>(null)
  const accept = useCallback((next: TrialState) => {
    if (!active.current || next.scope !== scope || next.ownerId !== id || next.revision < (current.current?.revision ?? -1)) return false
    current.current = next; setState(next); return true
  }, [id, scope])
  const read = useCallback(async () => {
    const n = ++sequence.current
    const next = await api.read()
    if (n !== sequence.current || !accept(next)) return
    setQuote(shown => {
      if (!shown) return shown
      if (next.versions.some(v => v.quoteId === shown.id)) return undefined
      if (next.quote?.id === shown.id) return next.quote
      return next.quote ? undefined : shown
    })
  }, [api, accept])
  const readAssets = useCallback(async () => {
    const n = ++boxSequence.current
    const box = await api.box()
    if (active.current && n === boxSequence.current) setAssets(box.assets)
  }, [api])
  useEffect(() => {
    active.current = true
    let polling = false
    function fail(e: Error) { if (active.current) setError(e.message) }
    void Promise.all([read(), readAssets()]).catch(fail)
    async function tick(force: boolean) {
      const attempt = recovery.current
      const watchingRecovery = attempt && Date.now() < attempt.until &&
        current.current?.versions.some(v => v.id === attempt.versionId && canRecover(v))
      if (polling || locked.current || document.hidden || (!force && !drawing.current && !watchingRecovery && !current.current?.versions.some(v => ongoing(v) || v.cutReview?.status === 'checking'))) return
      polling = true; try { await read() } catch (e) { fail(e as Error) } finally { polling = false }
    }
    const visible = () => { if (!document.hidden) { void tick(true); void readAssets().catch(fail) } }
    const timer = setInterval(() => void tick(false), 1200)
    document.addEventListener('visibilitychange', visible)
    const viewport = window.visualViewport
    const resize = () => root.current?.style.setProperty('--trial-height', (viewport?.height ?? window.innerHeight) + 'px')
    resize(); viewport?.addEventListener('resize', resize)
    return () => { active.current = false; sequence.current++; boxSequence.current++; clearInterval(timer); document.removeEventListener('visibilitychange', visible); viewport?.removeEventListener('resize', resize) }
  }, [read, readAssets])
  async function perform(label: string, work: () => Promise<void>) {
    const route = readTrialRoute(location.hash.slice(1))
    if (locked.current || !active.current || !route || route.scope !== scope || route.id !== id) return false
    locked.current = true; sequence.current++; setBusy(label); setError(''); setNotice('')
    try { await work(); return true }
    catch (e) { if (active.current) setError((e as Error).message); return false }
    finally { locked.current = false; if (active.current) setBusy('') }
  }
  /** Uploads into this work; the new files are selected wherever she is choosing files. */
  async function sendFiles(files: File[]): Promise<ProjectMedia[] | undefined> {
    if (!files.length) return
    if (files.length > 64) { setError('每次最多 64 份文件。'); return }
    let added: ProjectMedia[] = []
    const done = await perform('正在上传本次素材…', async () => {
      const result = await uploader.run(api.uploadUrl, files)
      added = result.assets
      if (!active.current) return
      setNotice(result.summary)
      if (added.length) setFresh(f => ({ ids: added.map(a => a.id), n: (f?.n ?? 0) + 1 }))
      await readAssets()
    })
    return done && added.length === files.length ? added : undefined
  }
  const upload = async (files: File[]) => !!await sendFiles(files)

  /** Saves the confirmation of one proposal; a lost reply is recovered from the receipt. */
  async function commit(q: TrialQuote, maxCredits: number, opts?: ConfirmOptions) {
    let next: TrialState
    try {
      const confirmOpts: ConfirmOptions | undefined = opts ?? (q.directorReview ? { approvedReferenceQuoteId: q.id } : undefined)
      next = await api.confirm(q.id, maxCredits, confirmOpts)
    } catch (problem) {
      // An HTTP reply can disappear after the server reserves the charge. Read the receipt first.
      const receipt = await api.read().catch(() => undefined)
      if (!receipt?.versions.some(v => v.quoteId === q.id)) throw problem
      next = receipt
    }
    if (!accept(next)) return
    if (q.operation !== 'create' && anchor) {
      const edit = readEditDraft(scope, id)
      if (!edit || edit.quoteId === q.id) {
        saveEditDraft(scope, id, undefined); setRestoredEdit(undefined); setAnchor(undefined)
      }
    }
    setQuote(undefined); setTalk([]); setReply(undefined)
    if (q.operation === 'create') { setNote(''); setBasis(undefined) }
    const version = next.versions.find(v => v.quoteId === q.id)
    if (version) requestAnimationFrame(() => reveal(document.getElementById('trial-v-' + version.id)))
  }
  function accepted(next: TrialQuote) { return active.current && next.scope === scope && next.ownerId === id }
  function showProposal(next: TrialQuote, assumed = '') {
    setQuote(next); setNote(assumed); setSettingsEdited(false)
    requestAnimationFrame(() => { if (liveThread.current) enter(proposal.current); reveal(proposal.current) })
  }

  async function prepareReferences(q: TrialQuote) {
    const status = q.directorReview?.status
    if (!needsReferenceReview(q) || status === 'blocked' || status === 'drawing' || directorApproved(q, !!state?.offline)) return
    let updated: TrialQuote
    try { updated = await api.references(q.id) }
    catch (problem) {
      // The draw may already be running after a lost response. Read once; never submit again here.
      const receipt = await api.read().catch(() => undefined)
      if (!receipt?.quote || receipt.quote.id !== q.id ||
          (receipt.quote.directorReview?.status !== 'drawing' && !directorApproved(receipt.quote, receipt.offline))) throw problem
      updated = receipt.quote
    }
    if (accepted(updated)) setQuote(shown => shown?.id === updated.id ? updated : shown)
  }
  function stopReferences(q: TrialQuote) {
    return perform('正在暂停绘图和审图…', () => pauseDraw(q))
  }
  async function pauseDraw(q?: TrialQuote) {
    if (q?.directorReview?.status !== 'drawing') return
    const updated = await api.stopReferences(q.id)
    if (accepted(updated)) setQuote(shown => shown?.id === updated.id ? updated : shown)
  }
  async function presentQuote(q: TrialQuote, note = '') {
    // Show the director's text plan & Director Bible right away (~3-5s) without auto-burning image drawing fees!
    // Creator can shoot directly OR click "先画分镜参考图再拍" on demand.
    showProposal(q, note)
  }

  /**
   * She said what she wants: the studio drafts the shots, prices them and replies with a proposal.
   * Everything she said since the last cut counts, so a follow-up such as "改成横屏" refines it.
   */
  function send(text: string, picked = choice, cardOverride?: TrialEndCard) {
    const s = current.current
    const refining = quote?.operation === 'create'
    if (s?.versions.length && (!refining || namesShot(text) || reply)) {
      setDraftText('')
      return void talkEdit(text)
    }
    propose(text, picked, basis, refining && !talk.length ? [quote.prompt] : talk, cardOverride)
  }
  /** A sentence about a finished cut: one change to the newest version she has not set aside. */
  async function talkEdit(text: string, asked = reply) {
    if (quote?.directorReview?.status === 'drawing' && !await stopReferences(quote)) { setDraftText(text); return }
    // An answer stays under the sentence it completes; anything else starts a new exchange.
    setTalk(list => asked ? [...list, text] : [text]); setReply(undefined); setNote('')
    if (quote) { setQuote(undefined); setBasis(undefined) }
    // The page may not have seen the last version finish yet; ask the server before saying it is still being made.
    if (current.current?.versions.some(ongoing)) await read().catch(() => {})
    const s = current.current
    if (!active.current || !s) return
    if (s.versions.some(ongoing)) return setReply({ text: '上一版还在制作，做好以后再告诉我要改哪里。', error: true })
    const base = (asked?.versionId && s.versions.find(v => v.id === asked.versionId)) || editBase(s)
    if (!base) return setReply({ text: '还没有做好的版本可以改。可以说想要什么，我重新做一版。', error: true })
    // An answer to the studio's question completes the sentence she started.
    let sentence = text
    const named = shotAnswer(text)
    if (asked?.pending && named !== undefined) sentence = '第' + named + '镜' + asked.pending
    else if (asked?.shot && !namesShot(text)) sentence = '第' + asked.shot + '镜' + text
    const understood = understand(sentence, base, assets, s.music ?? [])
    const index = s.versions.indexOf(base) + 1
    if (understood.kind === 'edit') return review(understood.input, '已按你说的改好（' + understood.label + '），基于版本 ' + number(index) + '，新版本稍后出现在下方。')
    if (understood.kind === 'ask') return setReply({ text: understood.question, shot: understood.shot, pending: understood.shot ? undefined : sentence, versionId: base.id })
    if (understood.kind === 'error') return setReply({ text: understood.message, error: true })
    renew(base, text)
  }
  /** A whole new version, from the brief of the version it replaces and what she just said. */
  function renew(base: TrialVersion, text: string) {
    const from: Basis = {
      brief: rootPrompt(current.current!.versions, base), ratio: base.ratio,
      seconds: Number(base.shots.reduce((n, r) => n + visibleSeconds(r), 0).toFixed(2)),
      templateId: base.templateId, bgmId: base.bgmId, endCard: base.endCard, colorGrade: base.colorGrade,
    }
    const inherited = !choice.ids.length && !choiceTouched.current ? choiceFromVersion(base, assets) : choice
    if (inherited !== choice && inherited.ids.length) setChoice(inherited)
    setBasis(from); setReply(undefined)
    propose(text, inherited, from, [])
  }
  function propose(text: string, picked = choice, from = basis, earlier = talk, cardOverride?: TrialEndCard) {
    const musicList = current.current?.music ?? []
    const said = readBrief(text, musicList)
    // After a cut, unstated settings keep those of the version being replaced.
    const nextRatio = said.ratio ?? (from && !ratioSaid ? from.ratio : ratio)
    const nextTpl = said.templateId ?? (templateId !== 'auto' ? templateId : from?.templateId ?? 'auto')
    const nextBgm = said.bgmId !== undefined ? (said.bgmId ?? '') : (bgmSaid ? bgmId : from?.bgmId ?? bgmId)
    const nextGrade = said.colorGrade ?? from?.colorGrade
    const cleanCard = (c?: TrialEndCard | null) => c && (c.brand?.trim() || c.endLine?.trim()) ? { ...(c.brand?.trim() ? { brand: c.brand.trim() } : {}), ...(c.endLine?.trim() ? { endLine: c.endLine.trim() } : {}) } : undefined
    const nextCard = said.endCard !== undefined ? cleanCard(said.endCard) : (endCardSaid ? cleanCard(endCard) : cleanCard(cardOverride ?? from?.endCard ?? endCard))
    const explicitSeconds = said.seconds ?? length ?? from?.seconds
    if (from && !said.ratio && !ratioSaid) setRatio(from.ratio)
    if (said.ratio) { setRatio(said.ratio); setRatioSaid(true) }
    if (said.seconds) setLength(said.seconds)
    if (said.templateId) setTemplateId(said.templateId)
    if (said.bgmId !== undefined) { setBgmId(said.bgmId ?? ''); setBgmSaid(true) }
    if (said.endCard !== undefined) { setEndCard(said.endCard ?? {}); setEndCardSaid(true) }
    const texts = [...earlier, text]
    // A new version after a cut starts from the brief of the version it replaces.
    const prompt = requestOf(from ? [from.brief, ...texts] : texts, musicList)
    // Auto-recognize "原样剪原片 / 不要生成新画面" for uploaded videos that haven't been manually assigned another role.
    let effectivePicked = picked
    if (wantsLocalVideo(prompt) && picked.ids.length) {
      const nextRoles = { ...picked.roles }
      let changed = false
      for (const aid of picked.ids) {
        const asset = assets.find(a => a.id === aid)
        if (asset?.kind === 'video' && (!nextRoles[aid] || nextRoles[aid] === 'reference')) {
          nextRoles[aid] = 'local'
          changed = true
        }
      }
      if (changed) { effectivePicked = { ids: picked.ids, roles: nextRoles }; setChoice(effectivePicked) }
    }
    setPending(text)
    setDraftText(unsent => unsent.trim() === text.trim() ? '' : unsent)
    followEnd.current = true
    // The proposal view loads while the director thinks, so the reply can be written out the moment it arrives.
    void import('./Review').catch(() => {})
    void perform('导演正在思考怎么拍…', async () => {
      await pauseDraw(quote)
      // The director drafts, a reviewer critiques and the director rewrites; each step shows in the working line.
      const plan = await api.plan({
        prompt,
        ...(explicitSeconds !== undefined ? { seconds: explicitSeconds } : {}),
        ratio: nextRatio, assetIds: effectivePicked.ids, roles: effectivePicked.roles,
        ...(nextTpl !== 'auto' ? { templateId: nextTpl } : {}),
        hasBgm: Boolean(nextBgm),
      }, label => { if (active.current) setBusy(label) })
      if (!active.current) return
      if (!plan.shots?.length) throw new Error('导演还没有给出分镜，请重新发送这条需求。')
      const resolvedTemplateId = nextTpl !== 'auto' ? nextTpl : plan.templateId
      const shots = plan.shots.map(r => ({
        prompt: r.prompt, seconds: r.seconds, assetIds: r.assetIds.filter(i => effectivePicked.ids.includes(i)),
        ...(r.chainFromPrevious ? { chainFromPrevious: true } : {}),
      }))
      setBusy('正在估算积分…')
      const next = await api.quote({
        operation: 'create', prompt, assetIds: effectivePicked.ids, roles: effectivePicked.roles, ratio: nextRatio,
        ...(resolvedTemplateId ? { templateId: resolvedTemplateId } : {}),
        ...(nextGrade ? { colorGrade: nextGrade } : {}),
        bgmId: nextBgm || null, endCard: nextCard ?? null,
        seconds: shots.reduce((n, r) => n + r.seconds, 0), shots,
        directorMessage: plan.directorMessage, bible: plan.bible,
        ...(plan.selfReview ? { selfReview: plan.selfReview } : {}),
      })
      if (!accepted(next)) return
      setTalk(texts)
      setDraftText(unsent => unsent.trim() === text.trim() ? '' : unsent)
      const total = Number(next.shots.reduce((n, r) => n + r.seconds, 0).toFixed(2))
      const assumed = from ? [!(ratioSaid || said.ratio) && '画幅沿用上一版 ' + from.ratio, said.seconds === undefined && length === undefined && '时长沿用上一版 ' + from.seconds + ' 秒'].filter(Boolean).join('，') :
        [!(ratioSaid || said.ratio) && '画幅先按竖屏 9:16', said.seconds === undefined && length === undefined && '时长先按 ' + total + ' 秒'].filter(Boolean).join('，')
      setPending(undefined)
      await presentQuote(next, assumed ? assumed + '。' : '')
    }).then(done => {
      if (!active.current) return
      setPending(undefined)
      if (!done) setDraftText(unsent => unsent.trim() ? unsent : text)
    })
  }
  /** Prices the same request again: after adjusting its frame, style, music, endcard, quality, grade or shots, or once the earlier price expired. */
  function requote(base: TrialQuote, adjusted?: Adjusted) {
    const originalShots = base.shots.map(r => ({ prompt: r.prompt, seconds: r.seconds, assetIds: r.assetIds, ...(r.chainFromPrevious ? { chainFromPrevious: true } : {}) }))
    const sameVisuals = !adjusted || (adjusted.ratio === base.ratio &&
      (adjusted.templateId || 'auto') === (base.templateId || 'auto') && JSON.stringify(adjusted.shots) === JSON.stringify(originalShots))
    if (adjusted && sameVisuals && Date.parse(base.expiresAt) > Date.now() &&
        (adjusted.colorGrade ?? null) === (base.colorGrade ?? null) &&
        (adjusted.bgmId ?? null) === (base.bgmId ?? null) &&
        (adjusted.endCard?.brand ?? '') === (base.endCard?.brand ?? '') &&
        (adjusted.endCard?.endLine ?? '') === (base.endCard?.endLine ?? '')) return Promise.resolve(true)
    if (adjusted) {
      if (adjusted.ratio !== ratio) { setRatio(adjusted.ratio); setRatioSaid(true) }
      if (adjusted.templateId !== undefined) setTemplateId(adjusted.templateId)
      if (adjusted.bgmId !== undefined) { setBgmId(adjusted.bgmId ?? ''); setBgmSaid(true) }
      if (adjusted.endCard !== undefined) { setEndCard(adjusted.endCard ?? {}); setEndCardSaid(true) }
    }
    const shots = adjusted?.shots ?? originalShots
    const nextTpl = adjusted?.templateId !== undefined ? adjusted.templateId : base.templateId
    const nextBgm = adjusted?.bgmId !== undefined ? adjusted.bgmId : (base.bgmId ?? null)
    const nextCard = adjusted?.endCard !== undefined ? adjusted.endCard : (base.endCard ?? null)
    const nextGrade = adjusted?.colorGrade !== undefined ? adjusted.colorGrade : (base.colorGrade ?? null)
    return perform('正在估算积分…', async () => {
      const next = await api.quote({
        operation: 'create', prompt: base.prompt, assetIds: base.assetIds, roles: base.roles, ratio: adjusted?.ratio ?? base.ratio,
        ...(nextTpl && nextTpl !== 'auto' ? { templateId: nextTpl } : {}),
        colorGrade: nextGrade, bgmId: nextBgm, endCard: nextCard,
        seconds: shots.reduce((n, r) => n + r.seconds, 0), shots,
        directorMessage: sameVisuals ? base.directorMessage : undefined,
        ...(sameVisuals && base.selfReview ? { selfReview: base.selfReview } : {}),
        bible: base.bible,
      })
      if (accepted(next)) await presentQuote(next)
    })
  }
  function renewReview(q: TrialQuote) {
    if (q.operation === 'create') return void requote(q)
    // An inserted shot has its own duration. The quote's total also includes all the existing footage.
    const inserted = q.operation === 'insert' ? q.shots.find(s => q.affectedShotIds.includes(s.id)) : undefined
    review({ operation: q.operation, versionId: q.versionId, shotId: q.shotId, at: q.at, range: q.range,
      locks: q.locks, prompt: q.prompt, assetIds: q.assetIds, roles: q.roles, ratio: q.ratio,
      seconds: inserted?.seconds, keepOriginalAudio: q.keepOriginalAudio, directorMessage: q.directorMessage,
      colorGrade: q.colorGrade, chainFromPrevious: q.chainFromPrevious })
  }
  /** A change to one shot. Local edits cost nothing and are applied at once; regenerating or erasing subtitles is confirmed first. */
  function review(input: QuoteInput, done?: string) {
    void perform('正在核对修改…', async () => {
      const next = await api.quote(input)
      if (!accepted(next)) return
      if (anchor && !done) {
        const edit = readEditDraft(scope, id)
        if (edit) saveEditDraft(scope, id, { ...edit, quoteId: next.id })
      }
      if (next.operation !== 'create' && next.operation !== 'erase_subtitle' && next.estimatedCredits === 0 && !next.directorReview) {
        setBusy('正在应用修改…')
        await commit(next, 0)
        if (active.current) setNotice(done ?? '已提交「' + opText[next.operation] + '」，新版本稍后出现在下方。')
        return
      }
      await presentQuote(next)
    })
  }
  function confirm(maxCredits: number, opts?: ConfirmOptions) {
    const q = quote
    if (!q || q.scope !== scope || q.ownerId !== id || maxCredits < q.estimatedCredits || settingsEdited || (!anchor && draftText.trim())) return
    if (needsReferenceReview(q) && !opts?.skipReferenceReview) {
      const ok = opts?.overrideReferenceWarnings ? hasAllReferenceImages(q) : directorApproved(q, !!state?.offline)
      if (!ok) return
    }
    void perform('正在提交确认单…', () => commit(q, maxCredits, opts))
  }
  function dismiss() {
    // A proposal she set aside does not come back when the page reloads (per tab; the server keeps it until it expires).
    if (quote) { try { sessionStorage.setItem('trial-dismissed-' + quote.id, '1') } catch { /* per-tab convenience only */ } }
    setTalk([]); setNote(''); setReply(undefined); setBasis(undefined)
    setQuote(undefined); setError('')
  }
  // On first opening: a proposal left unconfirmed comes back; words from the home box are sent, with any files attached there.
  useEffect(() => {
    if (!state || seeded.current) return
    seeded.current = true
    const savedEdit = readEditDraft(scope, id)
    if (savedEdit) {
      const targetVersion = state.versions.find(v => v.id === savedEdit.anchor.versionId)
      const submitted = savedEdit.quoteId && state.versions.some(v => v.quoteId === savedEdit.quoteId)
      if (!submitted && matchesEditTarget(savedEdit, targetVersion)) { setRestoredEdit(savedEdit); setAnchor(savedEdit.anchor) }
      else saveEditDraft(scope, id, undefined)
    }
    const pending = state.quote
    let left = false
    try { left = !!pending && sessionStorage.getItem('trial-dismissed-' + pending.id) === '1' } catch { /* ignore */ }
    if (pending && !left && !state.versions.some(v => v.quoteId === pending.id)) {
      try { setSettingsEdited(sessionStorage.getItem('trial-edited-' + pending.id) === '1') } catch { /* optional storage */ }
      if (pending.operation === 'create' && !savedDraft) {
        setRatio(pending.ratio); setRatioSaid(true); setLength(pending.seconds)
        setTemplateId(pending.templateId ?? 'auto'); setBgmId(pending.bgmId ?? '')
        setEndCard(pending.endCard ?? {}); setEndCardSaid(true); setBgmSaid(true)
      }
      setQuote(pending)
      return
    }
    void (async () => {
      const [added, mem] = await Promise.all([
        initialFiles?.length ? sendFiles(initialFiles) : Promise.resolve([]),
        !endCardSaid && !savedDraft?.endCard.brand && !savedDraft?.endCard.endLine
          ? req<{ brand?: string; slogan?: string; endLine?: string; visualTone?: string }>('GET', '/api/brand-memory').catch(() => undefined)
          : Promise.resolve(undefined),
      ])
      if (!active.current || !added || !initialPrompt?.trim() || current.current?.versions.length) return
      let brandCard: TrialEndCard | undefined
      if (mem) {
        const b = mem.brand?.trim() || undefined
        const l = mem.endLine?.trim() || mem.slogan?.trim() || undefined
        if (b || l) {
          brandApplied.current = true
          brandCard = { ...(b ? { brand: b } : {}), ...(l ? { endLine: l } : {}) }
          setEndCard(brandCard)
        }
      }
      const preferLocal = wantsLocalVideo(initialPrompt.trim())
      const picked: Choice = {
        ids: added.slice(0, 64).map(a => a.id),
        roles: Object.fromEntries(added.slice(0, 64).map(a => [a.id, preferLocal && a.kind === 'video' ? 'local' : 'reference'])),
      }
      if (picked.ids.length) setChoice(picked)
      send(initialPrompt.trim(), picked, brandCard)
    })()
  }, [state])
  async function revise(next: Anchor) {
    if (quote?.directorReview?.status === 'drawing' && !await stopReferences(quote)) return
    setRestoredEdit(undefined)
    setPlaying(undefined); setAnchor(next); setError(''); setNotice('')
    if (quote && quote.operation !== 'create') setQuote(undefined)
    followEnd.current = false
    requestAnimationFrame(() => editPanel.current?.scrollIntoView({ block: 'start' }))
  }
  const base = state?.versions.find(v => v.id === anchor?.versionId)
  const editing = anchor && base && base.shots.some(s => s.id === anchor.shotId)
  const waiting = state?.versions.some(ongoing) ?? false
  const onFresh = useCallback((ids: string[]) => setFresh(f => ({ ids, n: (f?.n ?? 0) + 1 })), [])
  // The director thinking under her message, and the studio working above the message box: each line
  // dissolves when its work is done, while what replaces it appears in the same spot.
  const thinking = useLinger(!!pending && !!busy, busy)
  const working = useLinger(!!busy && !pending && !quote?.directorReview, busy)
  const zoneNotice = !pending && !!notice
  const actions = { scope, ownerId: id, title: state?.title ?? '', assets, music: state?.music ?? [], busy: !!busy, offline: state?.offline ?? false, upload, update: readAssets, review, fresh, onFresh }
  const versions = state?.versions ?? []
  // Her words before this proposal; a proposal restored after a reload shows the request it was made from.
  const said = talk.length ? talk : quote?.operation === 'create' ? [quote.prompt] : []
  const shownTalk = pending && said.at(-1) !== pending ? [...talk, pending] : said
  const firstVisible = Math.max(0, versions.length - visibleVersions)
  const adoptedIndex = versions.findIndex(v => v.id === state?.currentVersionId)
  const pinnedIndex = versions.findIndex(v => v.id === pinnedVersion)
  function versionMessage(v: TrialVersion, i: number) {
    if (!state) return null
    return <VersionMessage key={v.id} animateIn={liveThread.current} v={v} index={i} totalCount={versions.length} isLatest={i === versions.length - 1} current={state.currentVersionId === v.id} events={state.events}
      busy={!!busy || waiting} onOpen={setPlaying} onRevise={revise}
      onRescueCut={(from, to, findingNote) => {
        const targetShot = v.shots[to - 1]
        if (!targetShot) return
        const validIds = targetShot.assetIds.filter(aid => assets.some(a => a.id === aid))
        const roles = Object.fromEntries(validIds.map(aid => [aid, targetShot.roles[aid] ?? 'reference']))
        review({
          operation: 'reroll',
          versionId: v.id,
          shotId: targetShot.id,
          ratio: v.ratio,
          seconds: visibleSeconds(targetShot),
          assetIds: validIds,
          roles,
          locks: v.shots.filter(s => s.locked && s.id !== targetShot.id).map(s => s.id),
          chainFromPrevious: from === to - 1,
          prompt: `从第 ${from} 镜真实结尾无缝衔接并修正切点问题（${findingNote}）。原镜头安排：${targetShot.prompt}`,
        })
      }}
      onAdopt={() => { triggerHaptic('tap'); setDialog({ type: 'adopt', versionId: v.id }) }} onReject={() => { triggerHaptic('tap'); setDialog({ type: 'reject', versionId: v.id }) }}
      onReuse={() => { setDraftText(v.prompt); setAnchor(undefined); setNotice('原需求已放回输入框，可以修改后发送。') }}
      onRefresh={() => void perform(v.cutReview?.status === 'unavailable' && v.cutReview.retryable ? '正在重新检查成片切点…' : '正在恢复此版本…', async () => {
        accept(await api.refresh(v.id))
        recovery.current = { versionId: v.id, until: Date.now() + 30_000 }
      })} />
  }
  return <main className="trial-studio" ref={root} id="main-content">
    <div className="trial-top">
      <button type="button" className="trial-round" aria-label="返回" onClick={() => { triggerHaptic('tap'); onBack ? onBack() : (location.hash = scope === 'work' ? '#/' : '#/projects') }}><Icon name="arrowLeft" size={20} /></button>
      <h1>{state?.title ?? (initialPrompt?.trim().replace(/\s+/g, ' ').slice(0, 30) || '创作工作室')}</h1>
      <button type="button" className="trial-round" aria-label="工作室菜单" onClick={() => { triggerHaptic('tap'); setDialog({ type: 'menu' }) }}><Icon name="dots" size={22} /></button>
    </div>
    {state ? <div className="trial-body">
      <div className="trial-scroll" ref={scroller} onScroll={event => {
        const el = event.currentTarget, top = el.scrollTop, studio = root.current
        followEnd.current = el.scrollHeight - top - el.clientHeight < 96
        const moved = top - lastScrollTop.current
        lastScrollTop.current = top
        if (!studio) return
        const scrolled = top > 4 ? '1' : ''
        if ((studio.dataset.scrolled ?? '') !== scrolled) studio.dataset.scrolled = scrolled
        // The bar steps aside while she reads down and comes back as soon as she scrolls up.
        if (performance.now() > userScrollUntil.current || Math.abs(moved) < 6) return
        const bar = moved > 0 && top > 56 ? 'hidden' : 'shown'
        if (studio.dataset.bar !== bar) studio.dataset.bar = bar
      }}
        onTouchStart={() => { userScrollUntil.current = Infinity }}
        onTouchEnd={() => { userScrollUntil.current = performance.now() + 1200 }}
        onTouchCancel={() => { userScrollUntil.current = performance.now() + 1200 }}
        onWheel={() => { userScrollUntil.current = performance.now() + 400 }}
        onKeyDown={() => { userScrollUntil.current = performance.now() + 600 }}
        onPointerDown={event => { if (event.pointerType === 'mouse') userScrollUntil.current = Infinity }}
        onPointerUp={event => { if (event.pointerType === 'mouse') userScrollUntil.current = performance.now() + 400 }}><div className="trial-scroll-content" ref={scrollContent}>
      <div className="trial-thread">
        {!state.versions.length && !shownTalk.length && <header className="trial-opening">
          <ShapeEmblem variant="sunny"><Icon name="film" size={22} /></ShapeEmblem>
          <h2>想拍一段什么？</h2>
          <p>{state.offline ? '离线演练 · ' : ''}告诉导演你想拍什么，先看分镜和参考图，再决定要不要开拍。</p>
          {!draftText && !busy && <div className="trial-opening-chips" aria-label="灵感起草">
            {studioStarters.map(([label, sample]) => (
              <button key={label} type="button" className="trial-soft-btn" onClick={() => { triggerHaptic('tap'); setDraftText(sample) }}>{label}</button>
            ))}
          </div>}
        </header>}
        {firstVisible > 0 && <nav className="trial-history-nav" aria-label="历史版本">
          <button type="button" className="trial-soft-btn" onClick={() => {
            const first = versions[firstVisible]
            const node = document.getElementById('trial-v-' + first.id)
            if (node) scrollTarget.current = { id: first.id, top: node.getBoundingClientRect().top }
            followEnd.current = false
            setVisibleVersions(n => n + 8)
          }}>查看更早版本</button>
          {adoptedIndex >= 0 && adoptedIndex < firstVisible && <button type="button" className="trial-plain-btn" onClick={() => {
            const adopted = versions[adoptedIndex].id
            followEnd.current = false
            if (pinnedVersion === adopted) document.getElementById('trial-v-' + adopted)?.scrollIntoView({ block: 'start' })
            else { scrollTarget.current = { id: adopted }; setPinnedVersion(adopted) }
          }}>定位已采用版本</button>}
        </nav>}
        {pinnedIndex >= 0 && pinnedIndex < firstVisible && versionMessage(versions[pinnedIndex], pinnedIndex)}
        {versions.slice(firstVisible).map((v, i) => versionMessage(v, firstVisible + i))}
        {shownTalk.length > 0 && <article className="trial-message trial-talk" aria-label="你说的">{shownTalk.map((t, i) => <Bubble key={i} text={t} animateIn={liveThread.current} />)}</article>}
        {reply && <article ref={replyRef} className={'trial-message trial-reply' + (reply.error ? ' is-error' : '')} aria-label="工作室的回复">
          <StreamText key={reply.text} className="trial-reply-text trial-say" text={reply.text} animate={liveThread.current} />
          {reply.pending && <div className="trial-reply-options">{(versions.find(v => v.id === reply.versionId)?.shots ?? []).map((s, i) =>
            <button key={s.id} type="button" className="trial-soft-btn" disabled={!!busy} title={s.prompt} onClick={() => void talkEdit('第 ' + (i + 1) + ' 镜', reply)}>
              <b>{number(i + 1)}</b><span>{s.prompt}</span></button>)}
            <button type="button" className="trial-plain-btn" disabled={!!busy} onClick={() => {
              const s = current.current!, base = s.versions.find(v => v.id === reply.versionId) ?? editBase(s)
              if (base) renew(base, reply.pending!)
            }}>整条重新做一版</button>
          </div>}
        </article>}
      </div>
        {editing && <div ref={editRef} className="trial-edit-slot"><Suspense fallback={<DirectorActivity label="正在打开修改面板…" />}><EditComposer key={anchor.versionId + anchor.shotId + anchor.at} {...actions} anchor={anchor} version={base} onDraftChange={markDraftChanged}
          initialDraft={restoredEdit && restoredEdit.anchor.versionId === anchor.versionId && restoredEdit.anchor.shotId === anchor.shotId ? restoredEdit : undefined}
          onClose={async () => {
            if (quote?.operation !== 'create' && quote?.directorReview?.status === 'drawing' && !await stopReferences(quote)) return
            saveEditDraft(scope, id, undefined); setRestoredEdit(undefined); setAnchor(undefined)
            if (quote && quote.operation !== 'create') dismiss()
          }} /></Suspense></div>}
        <div className="trial-turn">
        {thinking.mounted && <DirectorActivity label={thinking.label} leaving={thinking.leaving} />}
        {quote && !pending && <div ref={proposal} className="trial-proposal-slot"><Suspense fallback={thinking.mounted ? null : <DirectorActivity label="正在打开分镜方案…" />}><Review key={quote.id} state={state} quote={quote} assets={assets} busy={!!busy} error={error} note={quote.operation === 'create' ? note : undefined} fromPanel={!!editing}
          live={liveThread.current} onSettled={() => reveal(proposal.current)}
          draftChanged={settingsEdited || (!editing && !!draftText.trim())}
          onUpdateDraft={quote.operation === 'create' ? () => propose(draftText.trim() || '按当前选择的素材与设置调整', choice, basis, said) : undefined}
          onReferences={() => void perform('正在读取参考图进度…', () => prepareReferences(quote))}
          onStopReferences={() => stopReferences(quote)}
          onConfirm={confirm} onClose={() => leave(proposal.current, dismiss)} onAdjust={next => requote(quote, next)} onRequote={quote.operation === 'create' || needsReferenceReview(quote) ? () => renewReview(quote) : undefined} /></Suspense></div>}
        </div>
      </div></div>
      <div ref={inputZone} className="trial-draft-zone">
        {!quote && error && <p role="alert" className="trial-error">{error}</p>}
        <div className={'trial-handoff' + (working.mounted || zoneNotice ? '' : ' is-idle')}>
          {working.mounted && <DirectorActivity label={working.label} leaving={working.leaving} />}
          <p role="status" className="trial-notice">{zoneNotice && (working.leaving || !working.mounted) && <span key={notice} className="appear">{notice}</span>}</p>
        </div>
        <UploadProgress progress={uploader.progress} onCancel={uploader.cancel} />
        <Composer {...actions} suspended={!!editing} choice={choice} onChoice={handleChoice} ratio={ratio} onRatio={r => { markDraftChanged(); setRatio(r); setRatioSaid(true) }}
          length={length} onLength={v => { markDraftChanged(); setLength(v) }} templateId={templateId} onTemplateId={v => { markDraftChanged(); setTemplateId(v) }}
          bgmId={bgmId} onBgmId={v => { markDraftChanged(); setBgmId(v); setBgmSaid(true) }} endCard={endCard} onEndCard={v => { markDraftChanged(); setEndCard(v); setEndCardSaid(true) }} brandHint={brandHint}
          pickLibrary={draft => api.pickLibrary({ prompt: [...talk, draft].filter(Boolean).join('\n'), templateId, ratio, max: 12 })}
          onSend={text => send(text)} hasVersions={versions.length > 0} text={draftText} onTextChange={setDraftText} />
      </div>
    </div> : <div className="trial-loading" role="status">{!error && <ExpressiveLoader size={30} />}<span>{error || '正在读取制作空间…'}</span>{error && <button className="trial-soft-btn" onClick={() => void perform('重新读取…', async () => { await Promise.all([read(), readAssets()]) })}>重新读取</button>}</div>}
    {playing && state?.versions.some(v => v.id === playing.versionId) && <Player key={playing.versionId + (playing.shotId ?? 'final')} pick={playing} versions={state.versions} onClose={() => setPlaying(undefined)} onRevise={revise} />}
    {dialog?.type === 'menu' && <Sheet title="工作室菜单" closeRef={sheetClose} onClose={() => setDialog(undefined)}>
      <nav className="trial-menu" aria-label="工作室导航"><a href="#/">首页</a><a href="#/projects">项目管理</a>
        {scope === 'projects' ? <a href={'#/p/' + encodeURIComponent(id)}>项目资料与历史制作</a> : <button type="button" onClick={() => { setGroup(state?.archive?.group ?? ''); setDialog({ type: 'archive' }) }}>归档对话</button>}
      </nav>
      <div className="trial-theme-box">
        <p className="trial-kicker">主题与明暗</p>
        <div className="trial-menu-schemes" role="group" aria-label="明暗外观">
          {THEME_SCHEMES.map(item => (
            <button key={item.id} type="button" aria-pressed={scheme === item.id} onClick={() => { triggerHaptic('toggle'); setThemeScheme(item.id) }}>{item.label}</button>
          ))}
        </div>
        <div className="trial-menu-seeds" role="group" aria-label="动态色彩">
          {THEME_SEEDS.map(item => (
            <button key={item.id} type="button" className={'is-' + item.id} aria-pressed={seed === item.id} onClick={() => { triggerHaptic('toggle'); setThemeSeed(item.id) }}>
              <i className="trial-seed-dot" aria-hidden="true" /><span>{item.label}</span>
            </button>
          ))}
        </div>
      </div>
      {!!state?.ledger.length && <details className="trial-progress"><summary>本空间费用记录</summary>
        {state.ledger.map(line => <p key={line.quoteId}>版本 {number(state.versions.findIndex(v => v.id === line.versionId) + 1)} · 预计 {line.estimatedCredits} 积分 · {line.actualCredits === null ? (line.estimatedCredits === 0 ? '本地 0 积分' : '以平台账单为准') : '实耗 ' + line.actualCredits + ' 积分'}{line.overBudget && line.approvedMaxCredits !== undefined && <strong className="trial-budget-warning">超过已确认的预计积分上限（{line.approvedMaxCredits} 积分），待核查</strong>}</p>)}</details>}{state?.offline && <p className="trial-muted">离线演练 · 合成媒体</p>}
    </Sheet>}
    {dialog?.type === 'archive' && <Sheet title="归档对话" busy={!!busy} closeRef={sheetClose} onClose={() => setDialog(undefined)}>
      <p>将「{state?.title}」归入指定分组。</p><label className="trial-label">归档分组<input value={group} disabled={!!busy} maxLength={40} onChange={e => setGroup(e.target.value)} /></label>
      {error && <p role="alert" className="trial-error">{error}</p>}
      <button className="trial-primary" disabled={!!busy || !group.trim()} onClick={() => void perform('正在归档…', async () => { if (accept(await api.archive(group.trim()))) { triggerHaptic('confirm'); closeSheet(); setNotice('已归档到「' + group.trim() + '」。') } })}>确认归档</button>
    </Sheet>}
    {dialog?.type === 'reject' && <Sheet title="暂不采用这版？" busy={!!busy} closeRef={sheetClose} onClose={() => setDialog(undefined)}>
      <p>记录本次选择，仍可在对话中预览、比较或采用。</p>
      {error && <p role="alert" className="trial-error">{error}</p>}
      <button className="trial-primary" disabled={!!busy} onClick={() => void perform('正在记录选择…', async () => { if (accept(await api.reject(dialog.versionId))) { triggerHaptic('confirm'); closeSheet(); setNotice('已记录暂不采用。') } })}>确认暂不采用</button>
    </Sheet>}
    {dialog?.type === 'adopt' && <Sheet title="采用此版本？" busy={!!busy} closeRef={sheetClose} onClose={() => setDialog(undefined)}>
      <p>{'版本 ' + number((state?.versions.findIndex(v => v.id === dialog.versionId) ?? -1) + 1)} 将成为当前版本。可以从对话中的制作记录重新选择。</p>
      {error && <p role="alert" className="trial-error">{error}</p>}<footer className="trial-sheet-actions"><button className="trial-plain-btn" disabled={!!busy} onClick={closeSheet}>保留当前选择</button>
        <button className="trial-primary" disabled={!!busy} onClick={() => void perform('正在采用版本…', async () => { if (accept(await api.adopt(dialog.versionId))) { triggerHaptic('confirm'); closeSheet(); setNotice('当前版本已更新。') } })}>确认采用</button></footer>
    </Sheet>}
  </main>
}
