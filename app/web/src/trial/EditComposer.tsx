import { useLayoutEffect, useRef, useState } from 'react'
import { TRIAL_FPS, trialFrame } from '../../../shared/trialTiming'
import { fileUrl } from '../api'
import { triggerHaptic } from '../haptics'
import SelectField from '../shared/SelectField'
import type { TrialColorGrade, TrialOperation, TrialVersion } from './api'
import { colorGradeName, colorGrades } from './brief'
import { cutReviewFee, referenceFees } from './directorFees'
import { saveEditDraft, type EditDraft } from './editDraft'
import { AssetsControl, type EditorProps } from './Editors'
import { number, opText, seconds, visibleSeconds, type Anchor } from './Media'
import { emptyChoice, localConflict, referencesOf, type Choice } from './references'

export function EditComposer({ scope, ownerId, title, assets, music, busy, offline, upload, update, review, fresh, onFresh, version, anchor, initialDraft, onDraftChange, onClose }: EditorProps & { version: TrialVersion; anchor: Anchor; initialDraft?: EditDraft; onDraftChange: () => void; onClose: () => void }) {
  const target = version.shots.find(s => s.id === anchor.shotId)!
  const index = version.shots.indexOf(target)
  // Redoing a shot starts from what produced it: its description and its references, both editable.
  const [original] = useState(() => referencesOf(target, assets))
  const [operation, setOperation] = useState<TrialOperation>(initialDraft?.operation ?? 'reroll')
  const [text, setText] = useState(initialDraft?.text ?? target.prompt)
  const [duration, setDuration] = useState(initialDraft?.duration ?? Math.min(14.5, Math.max(.5, visibleSeconds(target))))
  const [choice, setChoice] = useState<Choice>(initialDraft?.choice ?? original)
  const [assetsOpen, setAssetsOpen] = useState(false)
  const [nextBgm, setNextBgm] = useState(initialDraft?.nextBgm ?? version.bgmId ?? '')
  const [nextGrade, setNextGrade] = useState<TrialColorGrade>(version.colorGrade ?? 'natural')
  const [chainFromPrevious, setChainFromPrevious] = useState(Boolean(target.chainFromPrevious))
  const [brand, setBrand] = useState(initialDraft?.brand ?? version.endCard?.brand ?? '')
  const [endLine, setEndLine] = useState(initialDraft?.endLine ?? version.endCard?.endLine ?? '')
  const edited = operation === 'reroll' && (text !== target.prompt || JSON.stringify(choice) !== JSON.stringify(original))
  const length = visibleSeconds(target)
  const frameTime = (n: number) => trialFrame(n) / TRIAL_FPS
  const captured = frameTime(Math.min(Math.max(0, anchor.at), Math.max(0, length - 1 / 24)))
  const [partial, setPartial] = useState(initialDraft?.partial ?? !!anchor.fromPlayer)
  const [keepOriginalAudio, setKeepOriginalAudio] = useState(initialDraft?.keepOriginalAudio ?? false)
  const [start, setStart] = useState(initialDraft?.start ?? (anchor.fromPlayer ? captured : 0))
  const [end, setEnd] = useState(initialDraft?.end ?? (anchor.fromPlayer ? Math.min(length, captured + 2) : length))
  const [position, setPosition] = useState(initialDraft?.position ?? index)
  const [locks, setLocks] = useState(initialDraft?.locks ?? version.shots.filter(s => s.locked).map(s => s.id))
  const [order, setOrder] = useState(initialDraft?.order ?? version.shots.map(s => s.id))
  const lastSaved = useRef<string>(undefined)
  useLayoutEffect(() => {
    if (operation === 'create') return
    const draft = { anchor, operation, text, duration, choice, nextBgm, brand, endLine, partial, keepOriginalAudio, start, end, position, locks, order }
    const signature = JSON.stringify(draft)
    // A restored form already has its receipt association. Only a subsequent edit invalidates it.
    if (lastSaved.current !== signature && (lastSaved.current !== undefined || !initialDraft)) {
      if (lastSaved.current !== undefined) onDraftChange()
      saveEditDraft(scope, ownerId, draft)
    }
    lastSaved.current = signature
  }, [scope, ownerId, anchor, operation, text, duration, choice, nextBgm, brand, endLine, partial, keepOriginalAudio, start, end, position, locks, order])
  const composing = useRef(false)
  const paid = operation === 'reroll' || operation === 'insert'
  const offersRange = ['reroll', 'mute', 'crop', 'caption'].includes(operation)
  const ranged = operation === 'trim' || (offersRange && partial)
  const lower = operation === 'trim' ? -(target.startFrame ?? 0) / 24 : 0
  const upper = operation === 'trim' ? ((target.sourceFrames ?? Math.round(length * 24)) - (target.startFrame ?? 0)) / 24 : length
  const conflict = paid && localConflict(choice.ids, choice)
  const nextCard = brand.trim() || endLine.trim() ? { ...(brand.trim() ? { brand: brand.trim() } : {}), ...(endLine.trim() ? { endLine: endLine.trim() } : {}) } : null
  const prevCard = version.endCard && (version.endCard.brand || version.endCard.endLine) ? { ...(version.endCard.brand ? { brand: version.endCard.brand } : {}), ...(version.endCard.endLine ? { endLine: version.endCard.endLine } : {}) } : null
  const musicValid = operation !== 'music' || nextBgm !== (version.bgmId ?? '')
  const gradeValid = operation !== 'grade' || nextGrade !== (version.colorGrade ?? 'natural')
  const endcardValid = operation !== 'endcard' || JSON.stringify(nextCard) !== JSON.stringify(prevCard)
  const valid = !conflict && musicValid && gradeValid && endcardValid && (!paid || !!text.trim()) && (!ranged || (Number.isFinite(start) && Number.isFinite(end) && frameTime(start) >= lower && frameTime(end) > frameTime(start) && frameTime(end) <= upper && frameTime(end - start) <= 15))
  const selectedTrack = music.find(m => m.id === nextBgm)
  const availableOps = (['reroll', 'insert', 'trim', 'caption', 'mute', 'crop', 'erase_subtitle', 'reorder', 'delete', 'music', 'grade', 'endcard'] as const)
    .filter(op => !(op === 'delete' && version.shots.length === 1) && !(op === 'erase_subtitle' && target.localVideoId))
  const canChain = (operation === 'reroll' && !ranged && index > 0 && !version.shots[index - 1]?.localVideoId) ||
    (operation === 'insert' && position > 0 && !version.shots[position - 1]?.localVideoId)

  function quote() {
    if (!valid || busy || composing.current) return
    triggerHaptic('confirm')
    const prompt = operation === 'music' ? (selectedTrack ? '配乐换成「' + selectedTrack.name + '」' : '去掉配乐') :
      operation === 'grade' ? ('全片调色：' + (colorGradeName(nextGrade) ?? '原色自然')) :
      operation === 'endcard' ? (nextCard ? '修改片尾：' + [nextCard.brand, nextCard.endLine].filter(Boolean).join(' · ') : '去掉片尾') :
        (text.trim() || opText[operation])
    review({
      operation, prompt, versionId: version.id,
      ...(operation !== 'music' && operation !== 'endcard' && operation !== 'grade' ? { shotId: target.id } : {}),
      ratio: version.ratio, seconds: operation === 'insert' ? duration : target.seconds,
      assetIds: paid ? choice.ids : [], roles: paid ? choice.roles : {}, locks,
      ...(canChain && chainFromPrevious ? { chainFromPrevious: true } : {}),
      ...(operation === 'insert' ? { at: version.shots.slice(0, position).reduce((sum, s) => sum + visibleSeconds(s), 0) } : {}),
      ...(operation === 'caption' ? { caption: text.trim() } : {}),
      ...(operation === 'music' ? { bgmId: nextBgm || null } : {}),
      ...(operation === 'grade' ? { colorGrade: nextGrade } : {}),
      ...(operation === 'endcard' ? { endCard: nextCard } : {}),
      ...(operation === 'reroll' && !ranged ? { keepOriginalAudio } : {}),
      ...(ranged ? { range: { start: frameTime(start), end: frameTime(end) } } : {}), ...(operation === 'reorder' ? { order } : {}),
    })
  }
  return <section className="trial-edit" aria-label="局部修改"><header><div><small>局部修改</small><h2>{operation === 'music' || operation === 'endcard' || operation === 'grade' ? opText[operation] : <>镜头 {number(index + 1)} <span>· {seconds(anchor.at)}</span></>}</h2></div>
    <button type="button" className="trial-plain-btn" onClick={onClose} disabled={busy}>取消修改</button></header>
    {operation !== 'reroll' && operation !== 'music' && operation !== 'endcard' && operation !== 'grade' && <p className="trial-muted">{target.prompt}</p>}
    <div className="trial-label"><span>修改方式</span>
      <SelectField
        title="选择修改方式"
        ariaLabel="修改方式"
        disabled={busy}
        value={operation}
        onChange={next => {
          const op = next as TrialOperation
          setOperation(op)
          setChoice(op === 'reroll' ? original : emptyChoice())
          setText(op === 'caption' ? target.caption ?? '' : op === 'reroll' ? target.prompt : '')
          if (op === 'music') setNextBgm(version.bgmId ?? '')
          if (op === 'grade') setNextGrade(version.colorGrade ?? 'natural')
          if (op === 'endcard') { setBrand(version.endCard?.brand ?? ''); setEndLine(version.endCard?.endLine ?? '') }
        }}
        options={availableOps.map(op => ({ value: op, label: opText[op] }))}
      />
    </div>
    {(paid || operation === 'caption') && <><label htmlFor="trial-edit-prompt">{operation === 'caption' ? '新字幕' : operation === 'insert' ? '新镜头的画面描述' : '这一镜的画面描述'}</label>
      <p className="trial-muted">{operation === 'reroll' ? '已带入原描述和原参考，在此基础上修改。不做改动则按原描述重新生成。' : operation === 'insert' ? '写下新镜头的画面和动作。' : '字幕只改文字，不重新生成画面。'}</p>
      <textarea id="trial-edit-prompt" rows={operation === 'reroll' ? 4 : 3} value={text} maxLength={operation === 'caption' ? 100 : 3000}
        disabled={busy} onChange={e => setText(e.target.value)} onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }} />
      {edited && <div><button type="button" className="trial-plain-btn" disabled={busy} onClick={() => { setText(target.prompt); setChoice(original) }}>恢复原描述和参考</button></div>}</>}
    {paid && <>
      {operation === 'insert' && (
        <div className="trial-label"><span>插入镜头时长</span>
          <SelectField
            title="选择插入镜头时长"
            ariaLabel="插入镜头时长"
            disabled={busy}
            value={String(duration)}
            onChange={v => setDuration(Number(v))}
            options={[...new Set([.5, 1, 2, 3, 4, 5, 6, 8, 10, 12, 14, 14.5, duration])].sort((a, b) => a - b).map(n => ({ value: String(n), label: n + ' 秒' }))}
          />
        </div>
      )}
      <AssetsControl
        maxAssets={8}
        allowLocal={operation === 'insert'}
        open={assetsOpen}
        onOpen={() => setAssetsOpen(true)}
        onClose={() => setAssetsOpen(false)}
        {...{ scope, ownerId, title, assets, choice, onChange: setChoice, busy, upload, update, fresh, onFresh }}
      />
    </>}
    {operation === 'insert' && (
      <div className="trial-label"><span>插入位置</span>
        <SelectField
          title="选择插入位置"
          ariaLabel="插入位置"
          disabled={busy}
          value={String(position)}
          onChange={v => setPosition(Number(v))}
          options={Array.from({ length: version.shots.length + 1 }, (_, i) => ({ value: String(i), label: i === 0 ? '片头' : '在镜头 ' + number(i) + ' 后' }))}
        />
      </div>
    )}
    {operation === 'music' && <>
      {music.length > 0 ? (
        <div className="trial-label"><span>背景配乐</span>
          <SelectField
            title="选择背景配乐"
            ariaLabel="背景配乐"
            disabled={busy}
            value={nextBgm}
            onChange={setNextBgm}
            options={[{ value: '', label: '不使用配乐（保留原声）' }, ...music.map(m => ({ value: m.id, label: m.name }))]}
          />
        </div>
      ) : (
        <div className="trial-empty-card">
          <p className="trial-muted">音乐库里还没有音频，可先去音乐库导入背景音乐。</p>
          <a className="trial-soft-btn" href="#/music">去音乐库导入</a>
        </div>
      )}
      {selectedTrack && <audio key={selectedTrack.id} className="trial-audio" controls preload="metadata" src={fileUrl('music/' + selectedTrack.id)} aria-label={'试听 ' + selectedTrack.name} />}
      <p className="trial-muted">更换配乐只重新混音合成，不重做镜头（0 积分）。</p>
    </>}
    {operation === 'endcard' && <><div className="trial-pair">
      <label>片尾店名或品牌<input type="text" maxLength={30} disabled={busy} placeholder="选填，如：秋日茶馆" value={brand} onChange={e => setBrand(e.target.value)} /></label>
      <label>片尾口号或信息<input type="text" maxLength={60} disabled={busy} placeholder="选填，如：桂花拿铁上市" value={endLine} onChange={e => setEndLine(e.target.value)} /></label></div>
      {(brand || endLine) && <div><button type="button" className="trial-plain-btn" disabled={busy} onClick={() => { setBrand(''); setEndLine('') }}>清空片尾（去掉落版）</button></div>}
      <p className="trial-muted">片尾落版在本地生成并接在最后一镜后，不消耗积分。</p></>}
    {operation === 'grade' && <>
      <div className="trial-label"><span>全片调色风格</span>
        <SelectField
          title="选择全片调色风格"
          ariaLabel="全片调色风格"
          disabled={busy}
          value={nextGrade}
          onChange={v => setNextGrade(v as TrialColorGrade)}
          options={colorGrades.map(g => ({ value: g.id, label: g.name, description: g.summary }))}
        />
      </div>
      <p className="trial-muted">统一全片色温与质感，消除不同镜头间的色彩割裂，不重做视频（0 积分）。</p>
    </>}
    {operation === 'erase_subtitle' && <p className="trial-muted">调用小云雀擦字幕清除本镜画内模型乱加的文字，保留原动作与声音，不重拍画面（按平台擦字幕实际计费）。</p>}
    {canChain && <label className="trial-check"><input type="checkbox" checked={chainFromPrevious} disabled={busy} onChange={e => setChainFromPrevious(e.target.checked)} />衔接上一镜真实末帧（无缝续拍，防变脸跳戏）</label>}
    {operation === 'crop' && <p className="trial-muted">本地拉近画面中心，保留原画幅 {version.ratio}。可限定生效时间段。</p>}
    {operation === 'trim' && <p className="trial-muted">可用原片范围 {seconds(lower)} 至 {seconds(upper)}，已包含前后多留的微调范围。</p>}
    {offersRange && <label className="trial-check"><input type="checkbox" checked={partial} disabled={busy} onChange={e => setPartial(e.target.checked)} />仅修改指定时间段</label>}
    {operation === 'reroll' && !partial && <label className="trial-check"><input type="checkbox" checked={keepOriginalAudio} disabled={busy} onChange={e => setKeepOriginalAudio(e.target.checked)} />保留原镜声音（仅替换画面）</label>}
    {ranged && <div className="trial-pair"><label>区间起点（秒）<input type="number" min={lower} max={upper} step="any" value={start} disabled={busy} onChange={e => setStart(Number(e.target.value))} /></label>
      <label>区间终点（秒）<input type="number" min={0} max={upper} step="any" value={end} disabled={busy} onChange={e => setEnd(Number(e.target.value))} /></label></div>}
    {operation === 'reorder' && <ol className="trial-order">{order.map((id, i) => <li key={id}>{number(i + 1)} · {version.shots.find(s => s.id === id)?.prompt}
      <button type="button" className="trial-soft-btn" disabled={busy || i === 0} onClick={() => setOrder(list => { const next = [...list];[next[i - 1], next[i]] = [next[i], next[i - 1]]; return next })}>上移</button></li>)}</ol>}
    {operation !== 'music' && operation !== 'endcard' && operation !== 'grade' && <details className="trial-drawer"><summary>固定不动的镜头</summary><div className="trial-drawer-body">
      {version.shots.map((s, i) => <label key={s.id} className="trial-check"><input type="checkbox" disabled={busy} checked={locks.includes(s.id)} onChange={e => setLocks(e.target.checked ? [...locks, s.id] : locks.filter(id => id !== s.id))} />
        锁定 {number(i + 1)} · {seconds(visibleSeconds(s))}{s.handleFrames ? ' · 前后预留 ' + Number((s.handleFrames / 24).toFixed(2)) + ' 秒供剪辑' : ''}</label>)}
    </div></details>}
    {conflict && <p className="trial-error" role="alert">插入本地原片时，此镜只能勾选一段视频。</p>}
    {paid && !offline && <p className="trial-muted">{referenceFees}视频在你确认后开拍。{cutReviewFee}</p>}
    <button className="trial-primary" disabled={busy || !valid} type="button" onClick={quote}>{paid || operation === 'erase_subtitle' ? '核对修改清单' : '应用修改'}</button>
  </section>
}
