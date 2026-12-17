import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { triggerHaptic } from '../haptics'
import { useEnterRef } from '../motion'
import { Icon } from '../home/Icon'
import type { ProjectMedia } from '../pages/projectData'
import AssetPicker from '../shared/AssetPicker'
import { ShapeEmblem } from '../shared/ExpressiveShapes'
import SelectField from '../shared/SelectField'
import type { ConfirmOptions, TrialColorGrade, TrialDirectorBible, TrialEndCard, TrialQuote, TrialReferenceMode, TrialShot, TrialState } from './api'
import { directorApproved, hasAllReferenceImages, needsReferenceReview } from './api'
import { cutReviewFee, referenceFees } from './directorFees'
import { colorGradeName, colorGrades, ratioNames, ratios, templateName, templates } from './brief'
import { roleLabel } from './Editors'
import { number, opText, seconds, ShotReferences, visibleSeconds } from './Media'
import { ActivityLine } from './DirectorActivity'
import StreamText from './StreamText'

function shotTimes(shots: TrialShot[]) {
  let cursor = 0
  return new Map(shots.map((shot, i) => {
    const start = cursor
    cursor += shot.timelineFrames ?? Math.round(shot.seconds * 24)
    return [shot.id, { index: i + 1, start, end: cursor, prompt: shot.prompt }] as const
  }))
}

function TimelineReview({ previous, next }: { previous: TrialShot[]; next: TrialShot[] }) {
  const before = shotTimes(previous), after = shotTimes(next)
  const changed = [...new Set([...after.keys(), ...before.keys()])].filter(id => {
    const a = before.get(id), b = after.get(id)
    return !a || !b || a.start !== b.start || a.end !== b.end
  })
  const at = (frame: number) => seconds(frame / 24)
  return <section className="trial-timing"><h3>时间线变动</h3>
    <ul>{changed.map(id => {
      const a = before.get(id), b = after.get(id)
      if (!b && a) return <li key={id}><b>原镜 {number(a.index)} · 移除</b><small>原起点 {at(a.start)}，原终点 {at(a.end)}</small></li>
      if (!b) return null
      if (!a) return <li key={id}><b>新镜 {number(b.index)} · 插入</b><small>新起点 {at(b.start)}，新终点 {at(b.end)}</small></li>
      return <li key={id}><b>原镜 {number(a.index)} → 新镜 {number(b.index)}</b>
        <small>起点 {at(a.start)} → {at(b.start)}{a.end !== b.end ? '，终点 ' + at(a.end) + ' → ' + at(b.end) : ''}</small></li>
    })}</ul>
    <p className="trial-muted">{changed.length ? '后续镜头的关联声轨随剪辑移动。' : '各镜头起止时间保持原位。'}锁定镜头会阻止改变其起点。</p>
  </section>
}

const shootingModeLabels: Record<TrialDirectorBible['shootingMode'], string> = {
  continuous: '长段连拍 · 人物光影与声音更连贯',
  shot_by_shot: '逐镜精控 · 分镜独立调度',
  local: '本地原片剪辑 · 0 积分',
}

function DirectorBibleCard({ bible }: { bible: TrialDirectorBible }) {
  return <section className="director-bible" aria-label="导演定调卡">
    <div className="director-bible-head">
      <strong>导演定调卡</strong>
      <span className="director-bible-tag">{shootingModeLabels[bible.shootingMode]}</span>
    </div>
    <dl className="director-bible-list">
      <div><dt>情绪走向</dt><dd>{bible.storyArc}</dd></div>
      {bible.characterLock && <div><dt>主体锁定</dt><dd>{bible.characterLock}</dd></div>}
      <div><dt>色调光线</dt><dd>{bible.visualTone}</dd></div>
      <div><dt>声音安排</dt><dd>{bible.soundDesign}</dd></div>
      {bible.forbidden && <div><dt>严禁事项</dt><dd>{bible.forbidden}</dd></div>}
    </dl>
  </section>
}

/** What a redone shot keeps and what it drops, so a full rewrite never looks like a small tweak. */
function RerollChanges({ original, next, assets }: { original: TrialShot; next?: TrialShot; assets: ProjectMedia[] }) {
  const name = (id: string) => assets.find(a => a.id === id)?.name ?? '文件失效'
  const after = next?.assetIds ?? []
  const kept = original.assetIds.filter(id => after.includes(id))
  const dropped = original.assetIds.filter(id => !after.includes(id))
  const added = after.filter(id => !original.assetIds.includes(id))
  return <div className="trial-reviewed-prompt">
    {next?.prompt === original.prompt ? <p>画面描述 · 沿用原描述重新生成</p> : <><p>原描述 · {original.prompt}</p><p>新描述 · {next?.prompt}</p></>}
    {next?.chainFromPrevious && <p><strong>无缝衔接 · 将自动提取上一镜的真实末帧作为起点</strong></p>}
    <p>参考素材 · {kept.length ? '沿用原参考 ' + kept.length + ' 份' : original.assetIds.length ? '不沿用原参考' : '原镜头没有参考素材'}{added.length ? '；新增 ' + added.map(name).join('、') : ''}</p>
    {dropped.length > 0 && <p><strong>不再使用 · {dropped.map(name).join('、')}</strong></p>}
  </div>
}

type Row = { key: string; prompt: string; seconds: number; ids: string[]; chainFromPrevious?: boolean }
export type Adjusted = {
  ratio: string
  templateId?: string
  bgmId?: string | null
  endCard?: TrialEndCard | null
  colorGrade?: TrialColorGrade | null
  shots: { prompt: string; seconds: number; assetIds: string[]; chainFromPrevious?: boolean }[]
}

/** Change the frame, style, color grade, music, endcard and shot list of a proposal, then ask for a new price. */
function Adjust({ quote, state, assets, busy, onSubmit, onCancel }: { quote: TrialQuote; state: TrialState; assets: ProjectMedia[]; busy: boolean; onSubmit: (next: Adjusted) => void; onCancel: () => void }) {
  const [ratio, setRatio] = useState(quote.ratio)
  const [templateId, setTemplateId] = useState(quote.templateId ?? 'auto')
  const [colorGrade, setColorGrade] = useState<TrialColorGrade>(quote.colorGrade ?? 'natural')
  const [bgmId, setBgmId] = useState(quote.bgmId ?? '')
  const [brand, setBrand] = useState(quote.endCard?.brand ?? '')
  const [endLine, setEndLine] = useState(quote.endCard?.endLine ?? '')
  const [rows, setRows] = useState<Row[]>(() => quote.shots.map(s => ({ key: s.id, prompt: s.prompt, seconds: s.seconds, ids: [...s.assetIds], chainFromPrevious: s.chainFromPrevious })))
  const patch = (key: string, values: Partial<Row>) => setRows(list => list.map(r => r.key === key ? { ...r, ...values } : r))
  const total = rows.reduce((n, r) => n + r.seconds, 0)
  const valid = rows.length > 0 && total >= .5 && total <= 120 && rows.every(r => r.prompt.trim() && Number.isFinite(r.seconds) && r.seconds >= .5 && r.seconds <= 14.5 && r.ids.length <= 8)
  const availableAssets = quote.assetIds.map(id => assets.find(a => a.id === id) ?? { id, name: '文件失效', kind: 'image', url: '' })
  const music = state.music ?? []
  // Opened by a tap, so it always eases in below the buttons that opened it.
  const attach = useEnterRef<HTMLDivElement>(true, 6)
  return <div ref={attach} className="trial-adjust">
    <div className="trial-pair">
      <div className="trial-label"><span>画幅</span>
        <SelectField title="选择画幅" ariaLabel="画幅" value={ratio} disabled={busy} onChange={setRatio}
          options={ratios.map(r => ({ value: r, label: r + ' ' + ratioNames[r] }))} /></div>
      <div className="trial-label"><span>成片风格</span>
        <SelectField title="选择成片风格" ariaLabel="成片风格" value={templateId} disabled={busy} onChange={setTemplateId}
          options={[{ value: 'auto', label: '自动匹配风格', description: '按你的描述自动匹配节奏与镜头语言' }, ...templates.map(t => ({ value: t.id, label: t.name, description: t.summary }))]} /></div>
    </div>
    <div className="trial-label"><span>全片统一调色</span>
      <SelectField title="选择全片调色" ariaLabel="全片统一调色" value={colorGrade} disabled={busy} onChange={v => setColorGrade(v as TrialColorGrade)}
        options={colorGrades.map(g => ({ value: g.id, label: g.name, description: g.summary }))} /></div>
    {music.length > 0 && <div className="trial-label"><span>背景配乐</span>
      <SelectField title="选择背景配乐" ariaLabel="背景配乐" value={bgmId} disabled={busy} onChange={setBgmId}
        options={[{ value: '', label: '不使用配乐（保留原声）' }, ...music.map(m => ({ value: m.id, label: m.name }))]} /></div>}
    <div className="trial-pair">
      <label className="trial-label">片尾店名或品牌<input type="text" maxLength={30} disabled={busy} placeholder="选填" value={brand} onChange={e => setBrand(e.target.value)} /></label>
      <label className="trial-label">片尾口号或信息<input type="text" maxLength={60} disabled={busy} placeholder="选填" value={endLine} onChange={e => setEndLine(e.target.value)} /></label>
    </div>
    {rows.map((r, i) => <div key={r.key} className="trial-plan-row"><label>镜头 {number(i + 1)}<textarea value={r.prompt} disabled={busy} rows={2} maxLength={1800} onChange={e => patch(r.key, { prompt: e.target.value })} /></label>
      <div className="trial-actions"><label>秒数<input className="trial-count" type="number" min={.5} max={14.5} step="any" disabled={busy} value={r.seconds || ''} onChange={e => patch(r.key, { seconds: Number(e.target.value) })} /></label>
        {rows.length > 1 && <button type="button" disabled={busy} className="trial-plain-btn" onClick={() => setRows(list => list.filter(row => row.key !== r.key))}>移除第 {i + 1} 镜</button>}</div>
      {i > 0 && <label className="trial-check"><input type="checkbox" disabled={busy} checked={Boolean(r.chainFromPrevious)} onChange={e => patch(r.key, { chainFromPrevious: e.target.checked })} />衔接上一镜真实末帧（同场连续演，防变脸跳戏）</label>}
      {availableAssets.length > 0 && <AssetPicker legend="此镜参考" items={availableAssets} selected={r.ids} max={8} disabled={busy} onChange={ids => patch(r.key, { ids })} />}
    </div>)}
    <div className="trial-actions">
      <button type="button" disabled={busy || rows.length >= 16} className="trial-soft-btn" onClick={() => setRows(list => [...list, { key: 'new-' + Date.now(), prompt: '', seconds: Math.min(14.5, Math.max(.5, total / Math.max(1, list.length) || 4)), ids: quote.assetIds.slice(0, 8) }])}><Icon name="plus" size={15} />添加镜头</button>
      <span className="trial-muted">共 {seconds(total)}</span>
    </div>
    <div className="trial-actions"><button type="button" className="trial-primary" disabled={busy || !valid} onClick={() => {
      triggerHaptic('confirm')
      const endCard = brand.trim() || endLine.trim() ? { ...(brand.trim() ? { brand: brand.trim() } : {}), ...(endLine.trim() ? { endLine: endLine.trim() } : {}) } : null
      onSubmit({
        ratio, templateId, colorGrade: colorGrade === 'natural' ? null : colorGrade,
        bgmId: bgmId || null, endCard,
        shots: rows.map((r, i) => ({ prompt: r.prompt.trim(), seconds: r.seconds, assetIds: r.ids, ...(i > 0 && r.chainFromPrevious ? { chainFromPrevious: true } : {}) })),
      })
    }}>按调整重新估价</button>
      <button type="button" className="trial-plain-btn" disabled={busy} onClick={onCancel}>取消调整</button></div>
  </div>
}

function DirectorChecks({ quote, offline, approved }: { quote: TrialQuote; offline: boolean; approved: boolean }) {
  const review = quote.directorReview!
  const progress = review.progress
  const index = quote.shots.findIndex(s => s.id === progress?.shotId)
  const shot = index >= 0 ? '第 ' + (index + 1) + ' 镜' : ''
  const checks = review.checks ?? []
  const offlineNote = offline && <p className="trial-muted">离线演示使用示意图，没有进行真实的画面比对。</p>
  const step = !offline && shot && progress && shot + ({ drawing: '绘图', reviewing: '画面比对', redrawing: '重画' }[progress.stage])
  const drawing = review.status === 'drawing'
  // A verdict that arrives while she watches is written out; one present when the page opened is shown whole.
  const [watched] = useState(!approved)
  let label = '导演正在准备参考图'
  if (shot && progress) {
    if (offline) label = '正在准备' + shot + '的离线演示'
    else if (progress.stage === 'reviewing') label = '导演正在比对' + shot + '的画面'
    else if (progress.stage === 'redrawing') label = '导演正在重画' + shot
    else label = '导演正在准备' + shot + '参考图'
  }
  const detail = progress?.reason || (checks.length ? '已完成 ' + checks.filter(c => c.verdict !== 'blocked').length + ' 镜' : undefined)
  let after: ReactNode = null
  if (review.status === 'paused') after = <p role="status" className="trial-muted">已暂停{step || '绘图和审图'}，完成的镜头会保留。{review.finishingCurrent && '已送出的这一步仍可能完成并计费。'}</p>
  else if (review.status === 'failed') after = <p role="alert" className="trial-error">{step && step + '中断。'}{review.error || '画图服务暂时中断，你可以重试，也可以跳过画图直接开拍。'}</p>
  else if (review.status === 'blocked') {
    const issues = checks.filter(c => c.verdict === 'blocked')
    after = <div role="alert" className="trial-error"><strong>导演提醒有画面瑕疵</strong>
      {issues.map(c => <p key={c.shotId}>第 {quote.shots.findIndex(s => s.id === c.shotId) + 1} 镜{c.redrawn ? '重画后仍有提醒' : '的画面提醒'} · {c.reason}</p>)}
      {review.error && !issues.some(c => c.reason === review.error) && <p>{review.error}</p>}
      <p>你可以调整描述重画，如果觉得画面没问题也可以直接放行开拍，或跳过参考图直接拍。</p></div>
  } else if (!drawing && approved) after = <>
    <StreamText className="trial-say" animate={watched} delay={180}
      text={offline ? '喜欢这个拍法，就可以继续演练。' : '这版参考图我已逐镜看过。你喜欢这个拍法吗？喜欢就可以开拍。'} />
    {!offline && checks.length > 0 && <details className="trial-drawer"><summary>导演逐镜检查记录（{checks.length} 镜）</summary>
      <ul className="trial-review-shots">{checks.map(c => <li key={c.shotId}><b>{number(quote.shots.findIndex(s => s.id === c.shotId) + 1)}</b>
        <div>{c.redrawn ? '重画后通过' : '已通过'}{c.reason && <p>{c.reason}</p>}</div></li>)}</ul>
    </details>}
  </>
  return <>
    <div className="trial-handoff">
      <ActivityLine show={drawing} label={label} detail={detail} />
      {after && <div className="trial-handoff-next">{after}</div>}
    </div>
    {review.status !== 'blocked' && offlineNote}
  </>
}

/**
 * The studio's reply to what she asked for: Director Bible + shot list + clear cost.
 * Never auto-burns image-drawing fees or deadlocks: creator can shoot directly OR draw/review keyframes on demand.
 */
export function Review({ state, quote, assets, busy, error, onConfirm, onClose, onAdjust, onRequote, onReferences, onStopReferences, onUpdateDraft, draftChanged = false, note, fromPanel = true, live = false, onSettled }: {
  state: TrialState; quote: TrialQuote; assets: ProjectMedia[]; busy: boolean; error: string
  onConfirm: (max: number, opts?: ConfirmOptions) => void; onClose: () => void
  onReferences?: () => void; onStopReferences?: () => void; onUpdateDraft?: () => void; draftChanged?: boolean
  /** A new price for a first cut with another frame or shot list. */
  onAdjust?: (next: Adjusted) => Promise<boolean>
  /** Price the same request again, for a proposal that expired. */
  onRequote?: () => void
  /** What the studio assumed because she did not say it. */
  note?: string
  /** The proposal has just arrived while she watches: the director's words are written out before the plan appears. */
  live?: boolean
  /** The whole proposal is on screen after the words were written, so the conversation can bring it into view. */
  onSettled?: () => void
  /** The change came from the edit panel, which stays open to go back to. */
  fromPanel?: boolean
}) {
  const [max, setMax] = useState(String(quote.estimatedCredits))
  const [adjusting, setAdjusting] = useState(false)
  const [imagesAvailable, setImagesAvailable] = useState(false)
  const [referenceMode, setReferenceMode] = useState<TrialReferenceMode>(quote.referenceMode ?? 'first_frame')
  const head = useId()
  // The director speaks first; the plan card follows once the last words are written.
  const [streaming] = useState(() => live && !!quote.directorMessage)
  const [spoken, setSpoken] = useState(!streaming)
  const settled = useRef(onSettled)
  settled.current = onSettled
  useLayoutEffect(() => { if (streaming && spoken) settled.current?.() }, [streaming, spoken])
  const create = quote.operation === 'create'
  const amount = Number(max)
  const changed = new Set(quote.affectedShotIds)
  const generates = needsReferenceReview(quote)
  const review = quote.directorReview
  const images = review?.images ?? []
  const base = state.versions.find(v => v.id === quote.versionId)
  const original = base?.shots.find(s => s.id === quote.shotId)
  const target = base?.shots.findIndex(s => s.id === quote.shotId)
  const [expired, setExpired] = useState(() => Date.now() >= Date.parse(quote.expiresAt))
  useEffect(() => {
    setExpired(Date.now() >= Date.parse(quote.expiresAt))
    const timer = setTimeout(() => setExpired(true), Math.max(0, Date.parse(quote.expiresAt) - Date.now()))
    return () => clearTimeout(timer)
  }, [quote.expiresAt])
  const missing = quote.assetIds.some(id => !assets.some(a => a.id === id))
  const shotSum = quote.shots.reduce((sum, s) => sum + visibleSeconds(s), 0)
  const endSec = quote.endCard?.seconds ?? 0
  const total = seconds(shotSum + endSec)
  const title = create ? (state.versions.length ? '重新做一版' : '我会这样做') : opText[quote.operation] + (target !== undefined && target >= 0 ? ' · 镜头 ' + number(target + 1) : '')
  const basedOn = base ? state.versions.indexOf(base) + 1 : 0
  const styleLabel = templateName(quote.templateId)
  const gradeLabel = quote.colorGrade ? colorGradeName(quote.colorGrade) : undefined
  const cardLabel = quote.endCard ? [quote.endCard.brand, quote.endCard.endLine].filter(Boolean).join(' · ') : ''
  // A new film counts the files its shots actually use; the director may set aside a screenshot or a duplicate.
  const usedFiles = create ? new Set(quote.shots.flatMap(s => s.assetIds)).size : quote.assetIds.length
  const approved = directorApproved(quote, state.offline)
  const allDrawn = hasAllReferenceImages(quote)
  const lacksCheck = review?.status === 'ready' && !approved
  const validBudget = !!max.trim() && Number.isSafeInteger(amount) && amount >= quote.estimatedCredits && amount <= 10000000
  const baseReady = !busy && !adjusting && !draftChanged && !expired && !missing && validBudget
  const canConfirmApproved = baseReady && (!generates || (approved && imagesAvailable))
  const canOverrideBlocked = baseReady && generates && review?.status === 'blocked' && allDrawn && imagesAvailable
  const canDrawOrResume = generates && (!review || lacksCheck || ['pending', 'failed', 'paused'].includes(review.status))
  const blocked = review?.status === 'blocked'
  const hasUploadedImages = quote.shots.some(s => changed.has(s.id) && !s.localVideoId &&
    s.assetIds.some(id => assets.find(a => a.id === id)?.kind === 'image' && s.roles[id] !== 'first_frame'))

  let primaryAction
  let secondaryAction
  if (draftChanged) {
    primaryAction = onUpdateDraft
      ? <button className="trial-primary" disabled={busy || adjusting} onClick={onUpdateDraft}>按当前需求更新方案</button>
      : <p className="trial-muted">修改内容已变动，请重新核对修改清单。</p>
  } else if (expired && review?.status !== 'drawing' && onRequote) {
    primaryAction = <button className="trial-primary" disabled={busy || adjusting} onClick={() => { triggerHaptic('tap'); onRequote() }}>重新估价</button>
  } else if (review?.status === 'drawing') {
    primaryAction = <button className="trial-primary" disabled>等导演准备好</button>
  } else if (blocked) {
    primaryAction = create && onAdjust && !adjusting
      ? <button className="trial-primary" disabled={busy} onClick={() => setAdjusting(true)}>调整分镜</button>
      : canOverrideBlocked
        ? <button className="trial-primary" onClick={() => { triggerHaptic('confirm'); onConfirm(amount, { approvedReferenceQuoteId: quote.id, overrideReferenceWarnings: true, referenceMode }) }}>
            照现有图开拍 · {quote.estimatedCredits} 积分
          </button>
        : <button className="trial-primary" disabled={!baseReady} onClick={() => { triggerHaptic('confirm'); onConfirm(amount, { skipReferenceReview: true }) }}>
            跳过参考图直接开拍 · {quote.estimatedCredits} 积分
          </button>
    secondaryAction = <>
      {create && canOverrideBlocked && <button type="button" className="trial-soft-btn" onClick={() => { triggerHaptic('confirm'); onConfirm(amount, { approvedReferenceQuoteId: quote.id, overrideReferenceWarnings: true, referenceMode }) }}>
        我看过没问题，照图开拍
      </button>}
      {baseReady && <button type="button" className="trial-soft-btn" onClick={() => { triggerHaptic('confirm'); onConfirm(amount, { skipReferenceReview: true }) }}>
        跳过参考图直接开拍
      </button>}
    </>
  } else if (canDrawOrResume) {
    const directLabel = create ? '直接开拍' : '确认直接修改'
    primaryAction = <button className="trial-primary" disabled={!baseReady} onClick={() => { triggerHaptic('confirm'); onConfirm(amount, { skipReferenceReview: true }) }}>
      {busy ? '正在提交…' : directLabel + ' · ' + quote.estimatedCredits + ' 积分'}
    </button>
    secondaryAction = onReferences && <button type="button" className="trial-soft-btn" disabled={busy || expired || missing || adjusting} onClick={onReferences}>
      {lacksCheck ? '请导演审阅已有参考图' : !review || review.status === 'pending' ? '先画分镜参考图再拍' : '继续准备与审图'}
    </button>
  } else {
    const label = quote.operation === 'erase_subtitle'
      ? '确认擦除画内字'
      : review && approved
        ? '确认参考图并开拍'
        : create ? '开始制作' : '确认本次修改'
    const costSuffix = quote.operation === 'erase_subtitle' ? '' : ' · ' + quote.estimatedCredits + ' 积分'
    primaryAction = <button className="trial-primary" disabled={!canConfirmApproved} onClick={() => {
      triggerHaptic('confirm')
      onConfirm(amount, review && approved ? { approvedReferenceQuoteId: quote.id, referenceMode } : undefined)
    }}>
      {busy ? '正在提交…' : label + costSuffix}
    </button>
  }

  const shotList = create && <ol className="trial-review-shots">{quote.shots.map((shot, i) => <li key={shot.id}><b>{number(i + 1)}</b><div><p>{shot.prompt}</p>
    <small>
      {seconds(visibleSeconds(shot))}
      {shot.chainFromPrevious ? ' · 衔接上镜真末帧' : ''}
      {shot.localVideoId ? ' · 本地原片 · ' + (assets.find(a => a.id === shot.localVideoId)?.name ?? '视频') : shot.assetIds.length ? ' · 参考 ' + shot.assetIds.map(id => assets.find(a => a.id === id)?.name ?? '文件失效').join('、') : ''}
    </small></div></li>)}</ol>

  return <section className="trial-proposal" aria-labelledby={head}>
    {quote.directorMessage && <StreamText key={quote.directorMessage} className="trial-say" text={quote.directorMessage} animate={streaming} onDone={() => setSpoken(true)} />}
    <div className="trial-proposal-card" hidden={!spoken} data-arriving={streaming && spoken ? '' : undefined}>
    <div className="trial-reply-head"><ShapeEmblem variant="clover" className="trial-proposal-emblem"><Icon name="film" size={16} /></ShapeEmblem><strong id={head}>{title}</strong></div>
    <p className="trial-proposal-line">
      {basedOn ? '基于版本 ' + number(basedOn) + ' · ' : ''}
      {quote.ratio} {ratioNames[quote.ratio] ?? ''} · {quote.shots.length} 个镜头 · {total}
      {styleLabel ? ' · ' + styleLabel : ''}
      {gradeLabel ? ' · 调色「' + gradeLabel + '」' : ''}
      {quote.bgmName ? ' · 配乐「' + quote.bgmName + '」' : ''}
      {cardLabel ? ' · 片尾「' + cardLabel + '」' : ''}
      {usedFiles ? ' · 用 ' + usedFiles + ' 份素材' : ''}
    </p>
    {note && <p className="trial-muted">{note}</p>}
    {quote.selfReview && <details className="trial-drawer trial-selfreview"><summary><span>导演自审</span>
      <span>{(quote.selfReview.rounds ? '改稿 ' + quote.selfReview.rounds + ' 轮' : '一次通过') + (quote.selfReview.score ? ' · 监制 ' + quote.selfReview.score + '/10' : '')}</span></summary>
      <div className="trial-drawer-body">{quote.selfReview.notes.length
        ? <><p className="trial-muted">监制审完草稿后，导演改了这些地方：</p><ul>{quote.selfReview.notes.map(n => <li key={n}>{n}</li>)}</ul></>
        : <p className="trial-muted">监制审过草稿，这版没有需要改的地方。</p>}</div>
    </details>}
    {quote.bible && <DirectorBibleCard bible={quote.bible} />}
    {review && (review.status !== 'pending' || images.length > 0) && <DirectorChecks quote={quote} offline={state.offline} approved={approved} />}
    {lacksCheck && <p className="trial-muted">这份方案还缺少本轮逐镜检查结果，可以请导演接着审图，或直接开拍。</p>}
    {images.length > 0 && <ShotReferences images={images} shots={quote.shots} ratio={quote.ratio} onAvailabilityChange={setImagesAvailable} />}
    {generates && (approved || canOverrideBlocked) && hasUploadedImages && (
      <div className="trial-label">
        <span>确认后的分镜图怎么送给 2.0 Fast</span>
        <SelectField
          title="选择分镜图使用方式"
          ariaLabel="分镜图使用方式"
          disabled={busy}
          value={referenceMode}
          onChange={v => setReferenceMode(v as TrialReferenceMode)}
          options={[
            { value: 'first_frame', label: '锁为每镜首帧（推荐，严格按分镜构图开拍）', description: '用确认过的分镜图作为开头第一帧，构图和人物最稳' },
            { value: 'reference', label: '连同原图一起参考（优先保留原产品/人物照片细节）', description: '把确认分镜图放在参考图第 1 位，同时附上你的原始素材' },
          ]}
        />
      </div>
    )}
    {create && shotList}
    {quote.operation === 'insert' && <p className="trial-reviewed-prompt">{quote.prompt}</p>}
    {original && quote.operation === 'delete' && <p className="trial-muted">将移除「{original.prompt}」。原版本仍可查看。</p>}
    {quote.operation === 'insert' && quote.at !== undefined && <p className="trial-muted">插在时间线的 {seconds(quote.at)} 处。</p>}
    {original && quote.operation === 'reroll' && <RerollChanges original={original} next={quote.shots.find(s => s.id === original.id)} assets={assets} />}
    {original && quote.operation === 'caption' && <div className="trial-reviewed-prompt"><p>原字幕 · {original.caption || '空'}</p><p>新字幕 · {quote.shots.find(s => s.id === original.id)?.caption || '空'}</p></div>}
    {base && quote.operation === 'music' && <div className="trial-reviewed-prompt"><p>原配乐 · {base.bgmName || '无（仅原声）'}</p><p>新配乐 · {quote.bgmName || '无（仅原声）'}</p></div>}
    {base && quote.operation === 'grade' && <div className="trial-reviewed-prompt"><p>原调色 · {colorGradeName(base.colorGrade) ?? '原色自然'}</p><p>新调色 · {gradeLabel ?? '原色自然'}</p></div>}
    {base && quote.operation === 'endcard' && <div className="trial-reviewed-prompt"><p>原片尾 · {base.endCard ? [base.endCard.brand, base.endCard.endLine].filter(Boolean).join(' · ') : '无'}</p><p>新片尾 · {cardLabel || '无'}</p></div>}
    {quote.operation === 'erase_subtitle' && <p className="trial-muted">调用小云雀擦字幕清除本镜画内乱加文字，保留原动作和原声，不重拍画面（按平台擦字幕实际计费）。</p>}
    {base && ['insert', 'delete', 'trim', 'reorder'].includes(quote.operation) && <TimelineReview previous={base.shots} next={quote.shots} />}
    {base && ['reroll', 'crop', 'caption'].includes(quote.operation) && <p className="trial-muted">{quote.operation === 'reroll' && quote.keepOriginalAudio === false ? '此次修改保留原时间线长度，该镜头将使用新生成的声音。' : '此次修改保留原时间线和原配音位置。'}</p>}
    {quote.operation === 'mute' && <p className="trial-muted">仅对指定镜头或区间静音，其他声画沿用原时间线。</p>}
    {quote.operation === 'music' && <p className="trial-muted">所有镜头画面保持不变，仅重新合成配乐与原声。</p>}
    {quote.operation === 'grade' && <p className="trial-muted">所有镜头内容与声音保持不变，仅统一全片调色（0 积分）。</p>}
    {quote.operation === 'endcard' && <p className="trial-muted">所有镜头保持不变，仅更新成片末尾落版画面。</p>}
    {!state.offline && generates && canDrawOrResume && <p className="trial-muted">{referenceFees} {cutReviewFee}</p>}
    {quote.operation !== 'erase_subtitle' && <p className="trial-cost">预计 <b key={quote.estimatedCredits} className="tick">{quote.estimatedCredits}</b> 积分{state.offline ? ' · 离线演练' : ''}</p>}
    {generates && <p className="trial-muted">{state.offline ? '本次演练不会扣费。正式制作时，' : ''}实际扣费可能超过预计积分上限，以供应商账单为准。</p>}
    {max !== '' && amount < quote.estimatedCredits && <p className="trial-error">报价高于预计积分上限，请调整清单或上限。</p>}
    {amount > 10000000 && <p className="trial-error">预计积分上限最多可填 1000 万。</p>}
    {missing && <p className="trial-error" role="alert">部分已选素材尚未读取，请重新打开这件作品核对。</p>}
    {(error || expired && !blocked && review?.status !== 'drawing') && <p role="alert" className="trial-error">{error || '这份方案的报价已过期，请重新估价。'}</p>}
    <div className="trial-proposal-actions">
      {primaryAction}
      {secondaryAction}
      {create && onAdjust && !blocked && !adjusting && <button className="trial-soft-btn" disabled={busy} onClick={() => { triggerHaptic('tap'); setAdjusting(true) }}>调整</button>}
      {review?.status === 'drawing'
        ? <button className="trial-plain-btn" disabled={busy || !onStopReferences} onClick={onStopReferences}>停止后续绘图和审图</button>
        : <button className="trial-plain-btn" disabled={busy} onClick={onClose}>{create || !fromPanel ? '取消' : '返回修改'}</button>}
    </div>
    {adjusting && onAdjust && <Adjust quote={quote} state={state} assets={assets} busy={busy} onSubmit={async next => { if (await onAdjust(next)) setAdjusting(false) }} onCancel={() => setAdjusting(false)} />}
    <details className="trial-drawer"><summary><span>明细与预计积分上限</span><span>{max.trim() ? max + ' 积分' : '未填写'}</span></summary><div className="trial-drawer-body">
      <p className="trial-kicker">{state.title} · {opText[quote.operation]}</p>
      <p className="trial-reviewed-prompt">{quote.prompt}</p>
      <dl className="trial-facts"><div><dt>成片</dt><dd>{quote.ratio} · {quote.shots.length} 镜 · {total}{endSec ? '（含 ' + seconds(endSec) + ' 片尾）' : ''}</dd></div>
        <div><dt>模型与画质</dt><dd>Seedance 2.0 Fast VIP · 720p</dd></div>
        {styleLabel && <div><dt>成片风格</dt><dd>{styleLabel}</dd></div>}
        {gradeLabel && <div><dt>统一调色</dt><dd>{gradeLabel}</dd></div>}
        {quote.bgmName && <div><dt>背景配乐</dt><dd>{quote.bgmName}</dd></div>}
        {cardLabel && <div><dt>片尾落版</dt><dd>{cardLabel}</dd></div>}
        {target !== undefined && target >= 0 && <div><dt>目标镜头</dt><dd>{number(target + 1)}{quote.range ? ' · ' + seconds(quote.range.start) + ' 至 ' + seconds(quote.range.end) : ''}</dd></div>}
        <div><dt>生成方式</dt><dd>{generates ? 'AI 视频生成（2.0 Fast，单镜 4～15 秒）' : quote.operation === 'erase_subtitle' ? '小云雀擦除画内字幕' : '本地剪辑（不消耗积分）'}</dd></div>
        <div><dt>预计消耗</dt><dd>{quote.estimatedCredits} 积分{generates ? ' · 每秒生成约 ' + state.creditsPerSecond + ' 积分' : ''}</dd></div></dl>
      <h3>本次选中的素材</h3>
      {quote.assetIds.length ? <ul className="trial-reviewed-assets">{quote.assetIds.map(id => {
        const a = assets.find(item => item.id === id)
        return <li key={id}>{a?.kind === 'image' && a.url && <img src={a.thumbUrl ?? a.url} alt="" className="trial-ref-thumb" loading="lazy" decoding="async" />}
          <span>{a?.name ?? '所选文件未读取'}{assets.some(x => x.id !== id && x.name === a?.name) ? ' · ' + id.slice(-6) : ''} <small>{a?.kind === 'video' ? (quote.roles[id] === 'local' ? '本地原片 · 保留原声，不上传' : '仅作参考 · 不上传画面') : roleLabel(quote.roles[id])}</small></span></li>
      })}</ul> : <p className="trial-muted">本次没有添加参考素材。</p>}
      {!create && <><h3>镜头清单</h3>
        <ol className="trial-review-shots">{quote.shots.map((shot, i) => <li key={shot.id}><b>{number(i + 1)}</b><div><p>{shot.prompt}</p>
          <small>{changed.has(shot.id) ? '本次处理' : '沿用原镜'} · {seconds(visibleSeconds(shot))}{quote.locks.includes(shot.id) ? ' · 已锁定' : ''}
            {shot.chainFromPrevious ? ' · 衔接上镜末帧' : ''}
            {generates && changed.has(shot.id) && !shot.localVideoId && shot.providerSeconds ? ' · 生成 ' + seconds(shot.providerSeconds) : ''}
            {shot.handleFrames ? ' · 前后预留 ' + Number((shot.handleFrames / 24).toFixed(2)) + ' 秒供剪辑' : ''}</small>
          {shot.localVideoId && <small>本地原片 · {assets.find(a => a.id === shot.localVideoId)?.name ?? '视频'} · 0 视频积分{shot.sourceFrames !== undefined ? ' · 可用 ' + seconds(shot.sourceFrames / 24) : ''}</small>}
          {!shot.localVideoId && shot.assetIds.length > 0 && <small>{generates && changed.has(shot.id) ? '本镜所选素材 · ' : '沿用版本记录 · '}{shot.assetIds.map(id => assets.find(a => a.id === id)?.name ?? '文件失效').join('、')}</small>}
        </div></li>)}</ol></>}
      {create && quote.shots.some(s => s.localVideoId) && <p className="trial-muted">本地原片镜头 · 0 视频积分{quote.shots.filter(s => s.localVideoId && s.sourceFrames !== undefined).map(s => ' · 可用 ' + seconds(s.sourceFrames! / 24)).join('')}</p>}
      <label className="trial-label">预计积分上限<input type="number" min={0} max={10000000} step={1} value={max} disabled={busy} onChange={e => setMax(e.target.value)} /></label>
      <p className="trial-muted">默认等于本次报价。报价高于你填写的积分数时，工作室会停止提交。</p>
    </div></details>
    </div>
  </section>
}
