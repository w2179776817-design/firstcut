import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { api as studioApi, EditConflictError, previewPath, productionApi, type Asset, type EndCard as EndCardView, type ProjectView, type RevisionPlan, type Shot, type TemplateInfo } from '../api'
import { askConfirm } from '../confirmDialog'
import { Icon } from '../home/Icon'
import { KIND_TEXT, STAGE_TEXT, STEPS } from '../labels'
import { go } from '../navigation'
import { ExpressiveLoader } from '../shared/ExpressiveShapes'
import StatusBadge from '../shared/StatusBadge'
import { Lens } from '../workspace/Materials'
import ProjectModal from './ProjectModal'
import RevisionDialog from './RevisionDialog'
import { useStoryboardDraft } from './useStoryboardDraft'
import './project-mobile.css'

const activeStages = new Set(['analyzing', 'storyboarding', 'generating', 'assembling'])
type Update = () => Promise<ProjectView>
/** `images` lists what this step may send to a model; omitted means every image in the batch. */
type ConfirmStep = (label: string, detail: string, update: Update, images?: Asset[]) => void
type EditorApi = { busy: boolean; confirmStep: ConfirmStep; run: (update: Update) => Promise<ProjectView | undefined>; dirty: (id: string, value: boolean) => void }
const Production = createContext<ReturnType<typeof productionApi> | null>(null)
const Owner = createContext<string | undefined>(undefined)
function useProduction(id: string) {
  const api = useContext(Production)!
  return { api, fileUrl: (path?: string) => api.projectFile(id, path) }
}
const Editors = createContext<EditorApi | null>(null)
function useEditor(id: string, changed = false) {
  const { busy, run, dirty, confirmStep } = useContext(Editors)!
  useEffect(() => {
    if (changed) { dirty(id, true); return () => dirty(id, false) }
  }, [changed, id, dirty])
  return { busy, run, confirmStep }
}
function references(s: Shot, byId: Map<string, Asset>) {
  const ids = new Set([s.frameAssetId, s.endFrameAssetId, s.source?.assetId, ...s.refAssetIds])
  return Array.from(ids).map(id => id ? byId.get(id) : undefined).filter((a): a is Asset => Boolean(a))
}

function jumpToSection(id: string) {
  const section = document.getElementById(id)
  if (!section) return
  if (section instanceof HTMLDetailsElement) section.open = true
  section.scrollIntoView({ block: 'start' })
  const target = section.querySelector<HTMLElement>('summary, h2, input')
  target?.focus({ preventScroll: true })
}

export type ProjectControls = { project: ProjectView; locked: boolean; apply: EditorApi['run']; revise?: (request: string) => void }
type ProjectProps = {
  id: string
  ownerProjectId?: string
  initialShot?: string | null
  onCreditsChanged: () => void
  onDeleted?: () => void
  renderComposer?: (controls: ProjectControls) => ReactNode
  onStageChange?: (stage: ProjectView['stage']) => void
  onRevisionAccepted?: (plan: RevisionPlan, project: ProjectView) => void
}
export default function ProjectPage(props: ProjectProps) {
  const scoped = useMemo(() => productionApi(props.ownerProjectId), [props.ownerProjectId])
  return <Owner.Provider value={props.ownerProjectId}><Production.Provider value={scoped}>
    <ProductionDetail key={props.id} {...props} />
  </Production.Provider></Owner.Provider>
}

function ProductionDetail({ id, ownerProjectId, initialShot, onCreditsChanged, onDeleted, renderComposer, onStageChange, onRevisionAccepted }: ProjectProps) {
  const { api, fileUrl } = useProduction(id)
  const deliveryNoticeId = useId()
  const [p, setP] = useState<ProjectView>()
  const [assets, setAssets] = useState<Asset[]>([])
  const [assetsReady, setAssetsReady] = useState(false)
  const [assetAttempt, setAssetAttempt] = useState(0)
  const [templates, setTemplates] = useState<TemplateInfo[]>([])
  const [err, setErr] = useState('')
  const [loadError, setLoadError] = useState('')
  const [saving, setBusy] = useState(false)
  const [revisionRequest, setRevisionRequest] = useState<string | null>(null)
  const revisionRunning = p?.revision?.status === 'running'
  const deleteBusy = saving || revisionRunning
  const busy = deleteBusy || !assetsReady
  const [decision, setDecision] = useState<{ label: string; detail: string; update: Update; from: string; images?: Asset[] }>()
  const confirmStep: ConfirmStep = (label, detail, update, images) => {
    if (!busy && ownerProjectId) setDecision({ label, detail, update, from: location.href, images })
  }
  const [dirtyIds, setDirtyIds] = useState<string[]>([])
  const serial = useRef(0), lock = useRef(false)
  const reading = useRef<AbortController | null>(null)
  const fetchProject = useCallback(async () => {
    if (lock.current || reading.current) return
    const controller = new AbortController()
    reading.current = controller
    const token = ++serial.current
    try { const next = await api.project(id, controller.signal); if (token === serial.current) { setP(next); setLoadError('') } }
    catch (e) { if (token === serial.current) setLoadError((e as Error).message) }
    finally { if (reading.current === controller) reading.current = null }
  }, [api, id])
  useEffect(() => {
    void fetchProject()
    let mounted = true
    api.projectAssets(id).then(items => { if (mounted) { setAssets(items); setAssetsReady(true) } }).catch(e => { if (mounted) setErr(e.message) })
    studioApi.templates().then(items => { if (mounted) setTemplates(items) }).catch(() => {})
    return () => {
      mounted = false; serial.current++
      reading.current?.abort()
      reading.current = null
    }
  }, [api, id, fetchProject, assetAttempt])
  const shotStage = p?.stage
  useEffect(() => { if (shotStage) onStageChange?.(shotStage) }, [shotStage, onStageChange])
  useEffect(() => {
    if (initialShot && shotStage === 'storyboard') {
      const target = document.getElementById('sheet-' + initialShot)
      if (target instanceof HTMLDetailsElement) {
        target.open = true
        target.querySelector('summary')?.focus({ preventScroll: true })
        target.scrollIntoView({ block: 'start' })
      }
    }
  }, [initialShot, shotStage])
  const drawing = !!p?.storyboard?.shots.some(s => s.keyframeStatus === 'running')
  const chosen = p?.stage === 'concepts' && !!p.conceptId
  const active = !!p && ((!!ownerProjectId && p.stage === 'created') || activeStages.has(p.stage) || drawing || chosen || revisionRunning)
  useEffect(() => {
    if (!active) return
    const tick = () => { if (!document.hidden) void fetchProject() }
    const timer = setInterval(tick, 2000)
    document.addEventListener('visibilitychange', tick)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', tick) }
  }, [active, fetchProject])
  useEffect(() => { if (!revisionRunning && (p?.stage === 'done' || p?.stage === 'review_shots')) onCreditsChanged() }, [p?.stage, revisionRunning, onCreditsChanged])
  const dirty = useCallback((key: string, value: boolean) => {
    setDirtyIds(prev => value ? prev.includes(key) ? prev : [...prev, key] : prev.filter(i => i !== key))
  }, [])
  const byId = useMemo(() => new Map(assets.map(a => [a.id, a])), [assets])
  const run = async (update: Update, reportToCaller = false) => {
    if (lock.current || revisionRunning) return
    lock.current = true; const token = ++serial.current; setBusy(true); setErr('')
    reading.current?.abort()
    try { const next = await update(); if (token === serial.current && next.id === id) { setP(next); setLoadError(''); return next } }
    catch (e) {
      if (e instanceof EditConflictError && token === serial.current && e.project.id === id) setP(e.project)
      if (reportToCaller) throw e
      setErr((e as Error).message)
    }
    finally { lock.current = false; setBusy(false) }
  }
  const remove = async () => {
    if (!p || lock.current) return
    if (!await askConfirm({ title: '删除这个创作？', message: '「' + p.title + '」和它生成的视频都会被删除。', confirmLabel: '删除创作' })) return
    if (lock.current) return
    lock.current = true; serial.current++; setBusy(true)
    reading.current?.abort()
    try { await api.deleteProject(id); if (onDeleted) onDeleted(); else go('/projects') }
    catch (e) { setErr((e as Error).message); lock.current = false; setBusy(false) }
  }
  if (!p) return <div className="card row" role="status">{!loadError && <ExpressiveLoader size={26} />}<span>{loadError || '正在读取项目…'}</span> {loadError && <button className="btn small" onClick={() => void fetchProject()}>重新读取</button>}</div>
  const index = STEPS.findIndex(step => step.stages.includes(p.stage))
  const board = p.storyboard
  const delivery = p.delivery
  const clips = board ? [...board.shots, ...board.montages] : []
  const canAssemble = delivery?.ready ?? (clips.length > 0 && clips.every(clip => clip.status === 'done' && !!clip.output))
  const canRepairLocal = !!ownerProjectId && !!delivery?.canRepairLocal &&
    (p.stage === 'review_shots' || p.stage === 'error' || p.stage === 'done')
  const publishedFinal = (delivery?.published ?? p.stage === 'done') ? p.final : undefined
  const finalLabel = p.stage === 'done' ? '成片' : '上一版完整成片'
  const recoveryBusy = busy || drawing || dirtyIds.length > 0
  const editingBlocked = !!p.revision?.blocksEdits
  const locked = recoveryBusy || editingBlocked
  const reviewGeneration = () => {
    const reviewedToken = p.storyboardApprovalToken
    if (!reviewedToken || !p.estimate) return
    confirmStep('确认生成视频', '按当前分镜生成镜头，预计 ' + p.estimate.credits + ' 积分。', async () => {
      try {
        return await api.approve(id, reviewedToken)
      } catch (error) {
        setErr((error as Error).message)
        return api.project(id)
      }
    })
  }
  const detail = drawing ? '正在绘制分镜图，完成后即可生成。' : dirtyIds.length ? '有尚未保存的修改，请在对应镜头或片尾保存后继续。' : ''
  const cover = board?.shots.find(s => s.keyframe)?.keyframe || p.brief.assetIds.map(assetId => previewPath(byId.get(assetId))).find(Boolean)
  const showBoard = p.stage === 'storyboard' && board
  const showShotReview = board && (['generating', 'review_shots', 'assembling'].includes(p.stage) ||
    (p.stage === 'error' && (delivery?.problem || canRepairLocal || board.shots.some(s => s.recovery))))
  const canRevise = !!ownerProjectId && !!board && !editingBlocked &&
    (p.stage === 'storyboard' || p.stage === 'review_shots' || p.stage === 'done')
  const revise = canRevise ? (request: string) => { if (!locked) setRevisionRequest(request) } : undefined
  const revision = p.revision
  const progress = p.stage !== 'error' && <ol className="steps" aria-label="制作进度">{STEPS.map((s, i) => <li key={s.name} className={'step ' + (i < index || p.stage === 'done' ? 'done' : i === index ? 'now' : '')} aria-current={i === index ? 'step' : undefined}>{i + 1} · {s.name}</li>)}</ol>
  return <Editors.Provider value={{ busy: busy || editingBlocked, run, dirty, confirmStep }}><div className="interior project-workspace">
    {renderComposer ? <details className="chat-project-info"><summary><strong>{p.title}</strong><span>{STAGE_TEXT[p.stage]}</span></summary>
      <p>{p.brief.prompt}</p><p>{p.brief.ratio} · {p.brief.mode === 'review' ? '逐步精修' : '全自动'} · 已用 {p.creditsSpent} 积分</p>
      {progress}<button className="text-link" disabled={deleteBusy} onClick={() => void remove()}>删除项目</button></details> :
      <><header className="project-heading smoked-surface"><div className="project-heading-copy">
        <div className="workspace-breadcrumb"><a href="#/projects"><Icon name="chevronLeft" size={15} />创作项目</a><StatusBadge label={STAGE_TEXT[p.stage]} /></div>
        <h1>{p.title}</h1><p>{p.brief.prompt}</p>
        <div className="project-spec">{p.brief.ratio} <span>/</span> {p.brief.mode === 'review' ? '逐步精修' : '全自动'}{p.creditsSpent > 0 && <> <span>/</span> 已用 {p.creditsSpent} 积分</>}</div>
      </div>{cover && <img className="project-cover" src={fileUrl(cover)} alt="项目封面" />}
        {!ownerProjectId && <button type="button" className="project-delete round-control is-danger" aria-label="删除项目" title="删除项目" disabled={deleteBusy} onClick={() => void remove()}><Icon name="trash" size={17} /></button>}</header>{progress}</>}
    {!ownerProjectId && <p className="note">这是历史项目记录，可查看原有分镜与成片。要继续创作新版本，请返回项目页点「继续创作」。</p>}
    {(chosen || p.activity) && <div className="activity appear" role="status">{active && <ExpressiveLoader size={26} />}{chosen ? '已选定创意，正在编排分镜…' : p.activity}</div>}
    {(err || loadError) && <div className="error" role="alert">{err || loadError}{!assetsReady && <button className="btn small" onClick={() => { setErr(''); setAssetAttempt(n => n + 1) }}>重新读取本批素材</button>}</div>}
    {!renderComposer && (showBoard || revise) && <div className="project-toolbar">
      {showBoard && <nav className="studio-tools" aria-label="分镜编辑工具"><Lens dark><button type="button" onClick={() => jumpToSection('studio-board')}><Icon name="film" size={17} />分镜</button>
        {p.brief.captions !== false && <button type="button" onClick={() => jumpToSection('studio-endcard')}><Icon name="text" size={17} />片尾</button>}
        {p.log.length > 0 && <button type="button" onClick={() => jumpToSection('studio-log')}><Icon name="list" size={17} />记录</button>}</Lens></nav>}
      {revise && <button className="revision-trigger" type="button" disabled={locked} onClick={() => revise('')}><Icon name="edit" size={17} />一句话改片</button>}
    </div>}
    {revision && <>
      <p className="revision-feedback" role="status">
        {revision.status === 'running' ? '正在按清单修改' : revision.status === 'failed' ? '本次改片未完成' : '已按清单修改'}
        {' · ' + revision.changes.map(change => change.label).join('、')}{revision.error && '。' + revision.error}
        {revision.recovery === 'verify' && ' 请先核对原生成任务的执行状态。'}
      </p>
      {ownerProjectId && revision.recovery === 'resume' && <div>
        <button className="btn small" type="button" disabled={recoveryBusy} onClick={() => confirmStep('继续原改片',
          '继续执行这份已确认的清单。已完成的镜头会复用，已受理的镜头会按原任务取回。',
          () => api.recoverRevision(id, revision.id))}>继续原改片</button>
      </div>}
    </>}
    {p.stage === 'error' && <section className="card stack">
      <h2>项目遇到了问题</h2><p className="error">{p.error}</p>
      {!canRepairLocal && <div><button className="btn primary" disabled={locked || !ownerProjectId} onClick={() => confirmStep('重试当前步骤', '将续做此批次中失败的步骤，可能再次消耗模型额度。', () => api.retry(id))}>重试当前步骤</button></div>}
    </section>}
    {p.stage === 'concepts' && p.concepts && <section className="stack"><h2>选择一个创意方向</h2><div className="concepts">{p.concepts.map((c, i) => <article key={c.id} className="card concept">
      <span className="badge">{renderComposer && String(i + 1).padStart(2, '0') + ' · '}{templates.find(t => t.id === c.templateId)?.name || c.templateId}</span><h3>{c.title}</h3><p>{c.logline}</p>
      <ol>{c.beats.map((v, idx) => <li key={idx}>{v}</li>)}</ol><button className="btn primary" disabled={busy || chosen || !ownerProjectId} onClick={() => confirmStep('选择创意并编排分镜', '使用「' + c.title + '」编排本批分镜，可能产生导演模型费用。', () => api.chooseConcept(id, c.id))}>{p.conceptId === c.id ? '已选定' : '选这个创意'}</button></article>)}</div></section>}
    {p.stage === 'storyboard' && board && <section id="studio-board" className="card stack">
      <div><h2 tabIndex={-1}>分镜清单</h2><p className="note">{board.shots.length} 个镜头 · {board.by === 'rule' ? '规则导演编排' : 'AI 导演编排'}。展开镜头可编辑画面、字幕和时长。</p></div>
      <dl className="metric-strip">{[['成片时长', (p.estimate?.totalSeconds ?? '—') + ' 秒'], ['AI 镜头', (p.estimate?.aiSeconds ?? '—') + ' 秒'], ['预计费用', (p.estimate?.credits ?? '—') + ' 积分'], ['素材出场', p.coverage ? p.coverage.covered + ' / ' + p.coverage.total : '—']].map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
      {board.shots.some(s => s.kind === 'ai_reference') && <div className="row draw-info"><span className="grow note">可先为全新画面绘制分镜预览图。</span><button className="btn small" disabled={locked || !ownerProjectId || !board.shots.some(s => s.kind === 'ai_reference' && !s.keyframe)} onClick={() => confirmStep('补画分镜预览图', '为缺少预览图的分镜调用生图服务，可能产生费用。', () => api.drawKeyframes(id))}>补画分镜图</button></div>}
      <div className="storyboard-shots">{board.shots.map(s => <ShotEditor key={s.id} p={p} s={s} byId={byId} />)}</div><Montages p={p} byId={byId} />
      {p.brief.captions !== false && <EndCard p={p} />}
      {detail && <p key={detail} className="note appear" role="status">{detail}</p>}
      <div className="row review-actions"><button className="btn outline" disabled={locked || !ownerProjectId} onClick={() => confirmStep('重新编排分镜', '将根据本批素材重新编排分镜，可能产生导演模型费用。', () => api.redoStoryboard(id))}>重新编排分镜</button><button className="btn primary" disabled={locked || !ownerProjectId || !p.storyboardApprovalToken || !p.estimate} onClick={reviewGeneration}>确认生成 · 约 {p.estimate?.credits ?? '—'} 积分</button></div>
    </section>}
    {showShotReview && <section className="card stack project-shot-review"><h2>镜头预览</h2>
      {board.shots.map(s => <ShotResult key={s.id} p={p} s={s} byId={byId}
        allow={!!ownerProjectId && (p.stage === 'review_shots' || (p.stage === 'error' && !!s.recovery))} />)}<Montages p={p} byId={byId} />
      {(p.stage === 'review_shots' || p.stage === 'error') && <div className="stack shot-review-action">
        <p className="note" id={deliveryNoticeId} role="status" hidden={!delivery?.problem}>{delivery?.problem}</p>
        {canRepairLocal && <button className="btn" type="button" disabled={locked} onClick={() => void run(() => api.repairLocal(id))}>补做本地素材 · 免费</button>}
        {p.stage === 'review_shots' && <button className="btn primary" type="button" disabled={locked || !ownerProjectId || !canAssemble}
          aria-describedby={delivery?.problem ? deliveryNoticeId : undefined} onClick={() => void run(() => api.assemble(id))}>合成成片</button>}
      </div>}
    </section>}
    {publishedFinal && <section className="card final">
      <div className="stack">
        {p.stage !== 'done' && <h2>{finalLabel}</h2>}
        <video preload="metadata" src={fileUrl(publishedFinal) + '&v=' + encodeURIComponent(p.updatedAt)} aria-label={finalLabel + '预览'} controls playsInline />
        <a className="btn primary" href={fileUrl(publishedFinal)} download={p.title + '.mp4'}>下载{finalLabel}</a>
        {p.stage === 'done' && canAssemble && <a className="btn" href={api.jianyingDraft(id)} download>导出剪映草稿</a>}
      </div>
      {p.stage === 'done' && <div className="stack"><h2>素材出场 {p.coverage && p.coverage.covered + ' / ' + p.coverage.total}</h2><p className="note">每份素材在成片里首次出现的位置。</p><div className="coverage-list">{p.coverage?.items.map(it => { const a = byId.get(it.assetId); return <div className="coverage-item" key={it.assetId}>{a && previewPath(a) && <img src={fileUrl(previewPath(a))} alt={a.originalName} loading="lazy" />}<div>{it.at === undefined ? '未出场' : '第 ' + it.at + ' 秒'}<p className="note">{it.usedIn.join('、')}</p></div></div> })}</div></div>}
    </section>}
    {p.stage === 'done' && publishedFinal && <>
      {delivery?.problem && <p className="note appear" id={deliveryNoticeId} role="status">{delivery.problem}</p>}
      {canRepairLocal && <div><button className="btn" type="button" disabled={locked} onClick={() => void run(() => api.repairLocal(id))}>补做本地素材 · 免费</button></div>}
      {p.brief.captions !== false && board && <details className="card"><summary>编辑字幕和片尾</summary><div className="stack">{board.shots.map(s => <CaptionRow key={s.id} p={p} s={s} />)}<EndCard p={p} />{detail && <p role="status">{detail}</p>}<div><button className="btn primary" disabled={locked || !ownerProjectId || !canAssemble} aria-describedby={delivery?.problem ? deliveryNoticeId : undefined} onClick={() => void run(() => api.assemble(id))}>重新合成 · 免费</button></div></div></details>}
      <details className="card"><summary>查看或重抽单个镜头</summary>{board?.shots.map(s => <ShotResult key={s.id} p={p} s={s} byId={byId} allow={!!ownerProjectId} />)}</details></>}
    {p.log.length > 0 && <details id="studio-log" className="card"><summary>运行记录</summary><div className="log">{p.log.map((l, i) => <div key={i}>{new Date(l.at).toLocaleTimeString()} {l.text}</div>)}</div></details>}
    {decision && <ProjectModal title={decision.label} onClose={() => setDecision(undefined)} busy={busy}>
      <p>制作批次 · <strong>{p.title}</strong></p><p>{decision.detail}</p>
      {(() => {
        // Show only the images this step may send: one shot's references, or the whole batch.
        const images = (decision.images ?? assets).filter(a => a.kind === 'image')
        return <><p className="note">{decision.images ? '此步骤可能提交的图片' : '本批可提交的图片'}</p>
          {images.length ? <ul>{images.map(a => <li key={a.id}>{a.originalName}</li>)}</ul> : <p>{decision.images ? '此步骤不提交图片。' : '此批没有参考图片。'}</p>}</>
      })()}
      <p className="note">视频只用于本地剪辑。分镜预览图仅供审阅。</p>
      <footer><button type="button" className="btn primary" disabled={busy} onClick={() => {
        const next = decision; setDecision(undefined); if (next.from === location.href) void run(next.update)
      }}>{decision.label}</button></footer>
    </ProjectModal>}
    {renderComposer?.({ project: p, locked, apply: run, revise })}
    {revisionRequest !== null && <RevisionDialog previewRevision={api.previewRevision} projectId={id} initialRequest={revisionRequest} onClose={() => setRevisionRequest(null)}
      confirm={async plan => {
        if (dirtyIds.length || drawing) throw new Error('请先保存正在编辑的内容，并等待分镜图绘制完成。')
        const updated = await run(() => api.confirmRevision(id, plan.id), true)
        if (updated) { onRevisionAccepted?.(plan, updated); onCreditsChanged() }
        return updated
      }} />}
  </div></Editors.Provider>
}

type ShotProps = { p: ProjectView; s: Shot; byId: Map<string, Asset> }
function shotFields(shot?: Shot) {
  return { description: shot?.description ?? '', prompt: shot?.prompt ?? '', duration: String(shot?.duration ?? ''), caption: shot?.caption ?? '', endFrameAssetId: shot?.endFrameAssetId ?? '' }
}
function shotPatch({ duration, ...text }: Partial<ReturnType<typeof shotFields>>) {
  return duration === undefined ? text : { ...text, duration: Number(duration) }
}
function ShotEditor({ p, s, byId }: ShotProps) {
  const { api, fileUrl } = useProduction(p.id)
  const canProduce = Boolean(useContext(Owner))
  const { values, changed, edit, save, conflict } = useStoryboardDraft(shotFields(s),
    next => shotFields(next.storyboard?.shots.find(shot => shot.id === s.id)),
    (patch, base) => api.editShot(p.id, s.id, shotPatch(patch), shotPatch(base)))
  const { description, prompt, duration, caption } = values
  const endFrameId = useId()
  const endFrames = s.kind === 'ai_first_frame' && s.frameAssetId
    ? Array.from(byId.values()).filter(a => a.kind === 'image' && a.id !== s.frameAssetId) : []
  const { busy, run, confirmStep } = useEditor(s.id, changed)
  const isAi = s.kind.startsWith('ai_'), refs = references(s, byId), thumb = s.keyframe || previewPath(refs[0])
  const available = s.source ? byId.get(s.source.assetId)?.duration : undefined
  const maxDuration = isAi ? 15 : Math.min(Math.max(6, s.duration), available && s.source ? available - s.source.start : Infinity)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    await run(save)
  }
  return <details id={'sheet-' + s.id} className="sheet"><summary><span className="shot-index">{String(s.index + 1).padStart(2, '0')}</span>
    {thumb ? <img className="shot-thumb" src={fileUrl(thumb)} loading="lazy" alt="" /> : <span className="shot-thumb" />}
    <span className="shot-title"><strong>{s.description}</strong><small>{KIND_TEXT[s.kind]} · {s.duration} 秒{changed && ' · 待保存'}</small></span></summary>
    <form className="stack shot-body" onSubmit={submit}>
      <label className="field">画面说明<textarea className="input shot-description" rows={2} value={description} onChange={e => edit('description', e.target.value)} required /></label>
      <label className="field">时长（秒）<input className="input duration-field" type="number" value={duration} min={isAi ? 4 : Math.min(1.5, s.duration, maxDuration)} max={maxDuration} step={isAi ? 1 : 'any'} required onChange={e => edit('duration', e.target.value && Number(e.target.value) === s.duration ? String(s.duration) : e.target.value)} /></label>
      {s.source && <p className="note">使用原视频第 {s.source.start.toFixed(1)} 至 {s.source.end.toFixed(1)} 秒。</p>}
      {endFrames.length > 0 && <div className="field">
        <label htmlFor={endFrameId}>镜头尾帧</label>
        <select className="input" id={endFrameId} value={values.endFrameAssetId} onChange={e => edit('endFrameAssetId', e.target.value)}>
          <option value="">由模型决定</option>
          {endFrames.map(a => <option value={a.id} key={a.id}>{a.originalName}</option>)}
        </select>
      </div>}
      {p.brief.captions !== false && <label className="field">镜头字幕<input className="input" value={caption} onChange={e => edit('caption', e.target.value)} maxLength={40} placeholder="留空即不加字幕" /></label>}
      {!!refs.length && <div className="mini-thumbs">{refs.filter(a => previewPath(a)).map(a => <img key={a.id} src={fileUrl(previewPath(a))} alt={a.originalName} loading="lazy" />)}</div>}
      {isAi && <details><summary>视频模型提示词</summary><textarea className="input" aria-label="视频模型提示词" value={prompt} onChange={e => edit('prompt', e.target.value)} /></details>}
      {conflict && <p role="alert" className="error">{conflict}</p>}
      {changed && <div className="shot-save appear"><button className="btn small primary" disabled={busy} type="submit">保存镜头修改</button></div>}
    </form>
    {s.kind === 'ai_reference' && <div className="row keyframe-box shot-body">{s.keyframe && <img src={fileUrl(s.keyframe)} alt="镜头首帧预览" loading="lazy" />}<div className="stack">
      <span className="note">{s.keyframeStatus === 'running' ? '正在绘制首帧…' : s.keyframe ? '此图用于预览分镜。' : '可先绘制静态分镜图。'}</span><div className="row">
        <button className="btn small" disabled={busy || !canProduce || changed || s.keyframeStatus === 'running'} onClick={() => confirmStep('绘制镜头 ' + (s.index + 1) + ' 的预览图', '可能产生生图服务费用。', () => api.drawKeyframes(p.id, [s.id]), refs)}>{s.keyframe ? '重画分镜图' : '画分镜图'}</button>
        {s.keyframe && <button className="btn small outline" disabled={busy || s.keyframeStatus === 'running'} onClick={() => void run(() => api.dropKeyframe(p.id, s.id))}>移除首帧</button>}</div>
      {s.keyframeStatus === 'failed' && <p className="error">{s.keyframeError || '绘制失败，可重试。'}</p>}</div></div>}
  </details>
}

function endCardFields(card?: EndCardView) {
  return { enabled: card?.enabled ?? false, slogan: card?.slogan ?? '', brand: card?.brand ?? '', subline: card?.subline ?? '' }
}

function EndCard({ p }: { p: ProjectView }) {
  const { api } = useProduction(p.id)
  const { values, edit, save, changed, conflict } = useStoryboardDraft(endCardFields(p.storyboard?.endCard),
    next => endCardFields(next.storyboard?.endCard), (patch, base) => api.editEndCard(p.id, patch, base))
  const { enabled, slogan, brand, subline } = values
  const { busy, run } = useEditor('end-card', changed)
  return <section id="studio-endcard" className="stack end-card"><label className="check-line"><input type="checkbox" checked={enabled} onChange={e => edit('enabled', e.target.checked)} />片尾落版</label>
    {enabled && <div className="field-grid"><label className="field">口号<input className="input" value={slogan} maxLength={20} onChange={e => edit('slogan', e.target.value)} /></label>
      <label className="field">品牌或店名<input className="input" value={brand} maxLength={20} onChange={e => edit('brand', e.target.value)} /></label><label className="field">补充信息<input className="input" value={subline} maxLength={40} onChange={e => edit('subline', e.target.value)} /></label></div>}
    {conflict && <p role="alert" className="error">{conflict}</p>}
    {changed && <div className="shot-save appear"><button className="btn small primary" disabled={busy} onClick={() => void run(save)}>保存片尾</button></div>}</section>
}

function CaptionRow({ p, s }: { p: ProjectView; s: Shot }) {
  const { api } = useProduction(p.id)
  const { values, edit, save, changed, conflict } = useStoryboardDraft({ caption: s.caption ?? '' },
    next => ({ caption: next.storyboard?.shots.find(shot => shot.id === s.id)?.caption ?? '' }),
    (patch, base) => api.editShot(p.id, s.id, patch, base))
  const { busy, run } = useEditor('caption-' + s.id, changed)
  return <div className="row final-caption-row"><label className="field grow">镜头 {s.index + 1} 字幕<input className="input" value={values.caption} maxLength={40} onChange={e => edit('caption', e.target.value)} /></label>
    {conflict && <p role="alert" className="error">{conflict}</p>}
    {changed && <button className="btn small primary" disabled={busy} onClick={() => void run(save)}>保存字幕</button>}</div>
}

function ShotResult({ p, s, byId, allow }: ShotProps & { allow: boolean }) {
  const { api, fileUrl } = useProduction(p.id)
  const [editing, setEditing] = useState(false), [editedPrompt, setPrompt] = useState<string>()
  const prompt = editedPrompt ?? s.prompt
  const { busy, run, confirmStep } = useEditor('result-' + s.id, !s.recovery && editing && prompt !== s.prompt)
  const ai = s.kind.startsWith('ai_')
  const cost = p.estimate?.shotCredits?.[s.id]
  const status = s.recovery ? '待核对' : s.status === 'done' ? '完成' : s.status === 'failed' ? '失败'
    : s.status === 'pending' ? '排队中' : '生成中'
  const reroll = async () => {
    if (ai && cost === undefined) return
    const redo = async () => {
      const next = await api.reroll(p.id, s.id, editing ? prompt : undefined)
      setEditing(false); setPrompt(undefined)
      return next
    }
    // A local clip is cut again from the same footage at no cost, so it runs without a confirmation step.
    if (!ai) { void run(redo); return }
    confirmStep('重做镜头 ' + (s.index + 1), '预计消耗 ' + cost + ' 积分。', redo, references(s, byId))
  }
  return <div className="shot"><span className="shot-no">{String(s.index + 1).padStart(2, '0')}</span><div className="stack"><p>{s.description}</p>
    <div className="row"><span className="badge">{KIND_TEXT[s.kind]}</span><span className="note">{status} · {s.duration} 秒</span></div>
    {s.caption && <span className="note">字幕 · {s.caption}</span>}
    {s.output ? <video controls playsInline preload="metadata" aria-label={'镜头 ' + (s.index + 1)} src={fileUrl(s.output) + '&v=' + s.attempts} /> : <div className="mini-thumbs">{references(s, byId).filter(a => previewPath(a)).map(a => <img key={a.id} src={fileUrl(previewPath(a))} alt={a.originalName} loading="lazy" />)}</div>}
    {s.error && <p className="error">{s.error}</p>}
    {allow && s.recovery === 'query' && <div className="row shot-result-actions">
      <button className="btn small" type="button" disabled={busy} aria-label={'重新查询原任务 · 镜头 ' + (s.index + 1)}
        onClick={() => void run(() => api.recoverShot(p.id, s.id))}>重新查询原任务</button>
    </div>}
    {allow && !s.recovery && <>
      {editing && ai && <label className="field">重抽提示词<textarea className="input" value={prompt} onChange={e => setPrompt(e.target.value)} /></label>}
      <div className="row shot-result-actions">
        {ai && <button className="btn small outline" disabled={busy} onClick={() => setEditing(!editing)}>{editing ? '收起提示词' : '编辑提示词'}</button>}
        <button className="btn small" disabled={busy || (ai && cost === undefined)} onClick={() => void reroll()}>重抽镜头</button>
      </div>
    </>}
  </div></div>
}
function Montages({ p, byId }: { p: ProjectView; byId: Map<string, Asset> }) {
  const { fileUrl } = useProduction(p.id)
  if (!p.storyboard?.montages.length) return null
  return <details><summary>穿插素材 · {p.storyboard.montages.length} 组</summary><div className="stack">{p.storyboard.montages.map(m => <div key={m.id} className="stack"><span className="note">{m.style === 'flash' ? '快闪' : '拼图'} · {m.duration} 秒 · 镜头 {m.afterShot + 1} 之后</span>
    <div className="mini-thumbs">{m.assetIds.map(id => { const a = byId.get(id); return a && previewPath(a) && <img key={id} src={fileUrl(previewPath(a))} alt={a.originalName} loading="lazy" /> })}</div>
    {m.output && <video className="montage-preview" src={fileUrl(m.output)} controls playsInline preload="none" />}{m.error && <p className="error">{m.error}</p>}</div>)}</div></details>
}
