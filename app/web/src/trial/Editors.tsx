import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { fileUrl, req } from '../api'
import { triggerHaptic } from '../haptics'
import { Icon } from '../home/Icon'
import { requestId, type ProjectMedia } from '../pages/projectData'
import AssetPicker from '../shared/AssetPicker'
import SelectField from '../shared/SelectField'
import type { QuoteInput, TrialEndCard, TrialMusic, TrialScope } from './api'
import { ratioNames, ratios, templateName, templates } from './brief'
import { Sheet } from './Media'
import { emptyChoice, imageRoles, localConflict, videoRoles, type Choice } from './references'

export { choiceFromVersion, emptyChoice, localConflict, referencesOf, roleLabel, type Choice } from './references'
/** Files that just arrived (uploaded here, copied from library or brought from the home box); the open input selects them. */
export type Fresh = { ids: string[]; n: number }

const MEDIA_ACCEPT = 'image/jpeg,image/png,image/webp,image/gif,image/heic,image/heif,.heic,.heif,video/mp4,video/webm,video/quicktime,.mov'

const ratioHints: Record<string, string> = {
  '9:16': '适合抖音、小红书、视频号竖屏',
  '16:9': '适合 B 站、大屏横版播放',
  '1:1': '方形构图，适合社交图文卡片',
  '3:4': '竖版海报感，适合小红书封面流',
  '4:3': '经典横版比例',
}

export function AssetsControl({
  scope,
  ownerId,
  title,
  assets,
  choice,
  onChange,
  upload,
  update,
  busy,
  fresh,
  onFresh,
  autoPick,
  open,
  onOpen,
  onClose,
  maxAssets = 64,
  allowLocal = true,
  suspended = false,
}: {
  allowLocal?: boolean
  suspended?: boolean
  maxAssets?: number
  scope: TrialScope
  ownerId: string
  title: string
  assets: ProjectMedia[]
  choice: Choice
  onChange: (choice: Choice) => void
  upload: (files: File[]) => Promise<boolean>
  update: () => Promise<void>
  busy: boolean
  fresh?: Fresh
  onFresh?: (ids: string[]) => void
  autoPick?: () => Promise<{ ids: string[]; reason: string }>
  open: boolean
  onOpen: () => void
  onClose: () => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const closeRef = useRef<(() => void) | undefined>(undefined)
  const [tab, setTab] = useState<'space' | 'library'>('space')
  const [library, setLibrary] = useState<ProjectMedia[]>()
  const [pick, setPick] = useState<string[]>([])
  const [pickNote, setPickNote] = useState('')
  const [pending, setPending] = useState(false)
  const [err, setErr] = useState('')
  const active = useRef(false)
  const lock = useRef(false)
  const importTokens = useRef<string[]>([])
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])

  const seen = useRef(fresh?.n ?? 0)
  // Keep auto-selecting newly uploaded files even while the sheet is closed.
  useLayoutEffect(() => {
    if (!fresh || fresh.n === seen.current || suspended) return
    if (fresh.ids.some(id => !assets.some(a => a.id === id))) return
    seen.current = fresh.n
    const ids = [...choice.ids], roles = { ...choice.roles }
    for (const id of fresh.ids) {
      const a = assets.find(x => x.id === id)
      if (!a || ids.includes(id) || ids.length >= maxAssets) continue
      ids.push(id); roles[id] = a.kind === 'image' ? imageRoles[0][0] : videoRoles[0][0]
    }
    onChange({ ids, roles })
  }, [fresh, suspended, assets, maxAssets])

  async function loadLibrary(auto = false) {
    if (lock.current) return
    lock.current = true; setPending(true); setErr(''); setPickNote('')
    try {
      const [items, suggested] = await Promise.all([
        library ? Promise.resolve(library) : req<ProjectMedia[]>('GET', '/api/workflow/library'),
        auto && autoPick ? autoPick() : Promise.resolve(undefined),
      ])
      if (!active.current) return
      const pickedIds = (suggested?.ids ?? []).filter(id => items.some(i => i.id === id)).slice(0, maxAssets)
      const ordered = pickedIds.length ? [...items.filter(i => pickedIds.includes(i.id)), ...items.filter(i => !pickedIds.includes(i.id))] : items
      setPick(pickedIds); setPickNote(suggested?.reason ?? ''); setLibrary(ordered); importTokens.current = []
    }
    catch (e) { if (active.current) setErr((e as Error).message) }
    finally { lock.current = false; if (active.current) setPending(false) }
  }

  function switchTab(next: 'space' | 'library') {
    triggerHaptic('tap')
    setErr('')
    setTab(next)
    if (next === 'library' && !library) void loadLibrary(false)
  }

  async function copy() {
    if (!pick.length || lock.current) return
    lock.current = true; setPending(true); setErr('')
    const batches = Array.from({ length: Math.ceil(pick.length / 8) }, (_, i) => pick.slice(i * 8, (i + 1) * 8))
    if (importTokens.current.length !== batches.length) importTokens.current = batches.map(() => requestId())
    const beforeIds = new Set(assets.map(a => a.id))
    try {
      let latestAssets: ProjectMedia[] = []
      for (let i = 0; i < batches.length; i++) {
        const view = await req<{ assets: ProjectMedia[] }>('POST', '/api/workflow/' + scope + '/' + encodeURIComponent(ownerId) + '/import-library',
          { assetIds: batches[i], confirmed: true, requestId: importTokens.current[i] })
        latestAssets = view.assets ?? latestAssets
      }
      if (active.current) {
        await update()
        const added = latestAssets.filter(a => !beforeIds.has(a.id)).map(a => a.id)
        if (added.length) onFresh?.(added)
        setPick([]); setPickNote(''); setTab('space')
      }
    } catch (e) { if (active.current) setErr((e as Error).message) }
    finally { lock.current = false; if (active.current) setPending(false) }
  }

  const finish = () => {
    if (closeRef.current) closeRef.current()
    else onClose()
  }

  return <>
    <button
      type="button"
      className={'trial-drawer-trigger' + (choice.ids.length ? ' has-value' : '')}
      disabled={busy}
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={() => { triggerHaptic('tap'); setTab('space'); setErr(''); onOpen() }}
    >
      <Icon name="paperclip" size={16} />
      <span className="trial-drawer-name">本次素材</span>
      <span className="trial-drawer-val"><span key={choice.ids.length} className="tick">{choice.ids.length}</span> 份</span>
      <Icon name="chevronDown" size={14} />
    </button>
    <input
      type="file"
      hidden
      ref={input}
      multiple
      aria-label="上传本次素材"
      accept={MEDIA_ACCEPT}
      onChange={e => { const files = Array.from(e.target.files ?? []); e.target.value = ''; void upload(files) }}
    />
    {!suspended && open && (
      <Sheet title="本次素材" closeRef={closeRef} onClose={onClose} busy={busy || pending}>
        <div className="ui-seg-tabs" role="tablist" aria-label="素材来源">
          <button type="button" role="tab" aria-selected={tab === 'space'} disabled={pending} onClick={() => switchTab('space')}>
            当前空间（{assets.length}）
          </button>
          <button type="button" role="tab" aria-selected={tab === 'library'} disabled={pending} onClick={() => switchTab('library')}>
            从素材库导入
          </button>
        </div>

        {tab === 'space' ? <>
          <div className="trial-actions">
            <button type="button" className="trial-soft-btn" disabled={busy || pending} onClick={() => input.current?.click()}>
              <Icon name="upload" size={16} />上传图片或视频
            </button>
            {choice.ids.length > 0 && (
              <button type="button" className="trial-plain-btn" disabled={busy || pending} onClick={() => onChange(emptyChoice())}>
                清空已选
              </button>
            )}
          </div>
          {assets.some(a => a.kind === 'video') && (
            <p className="trial-muted">
              {allowLocal
                ? '视频选「本地原片」可保留原声剪入对应镜头（0 积分）；选「仅作参考」只记文件名与时长，视频画面不会上传。'
                : '视频仅记录文件名与时长作文字参考，画面不会上传。'}
            </p>
          )}
          {choice.ids.length > 8 && (
            <p className="trial-muted">已选 {choice.ids.length} 份素材，拆分镜头时会自动分配到各镜（每镜最多 8 份），保证每份都被用上。</p>
          )}
          <AssetPicker
            legend="勾选并指定参考用途"
            items={assets}
            selected={choice.ids}
            max={maxAssets}
            disabled={busy}
            empty="还没有上传素材。点上方「上传图片或视频」，或切换到「从素材库导入」。"
            itemClassName="trial-ref"
            onChange={ids => {
              const roles: Record<string, string> = {}
              for (const id of ids) {
                const a = assets.find(x => x.id === id)!
                roles[id] = choice.roles[id] ?? (a.kind === 'image' ? imageRoles[0][0] : videoRoles[0][0])
              }
              onChange({ ids, roles })
            }}
            extra={(a, checked) => checked && (
              <SelectField
                title={'设置「' + a.name + '」的用途'}
                ariaLabel={a.name + '的用途'}
                compact
                disabled={busy}
                value={choice.roles[a.id] ?? (a.kind === 'image' ? imageRoles[0][0] : videoRoles[0][0])}
                onChange={next => onChange({ ...choice, roles: { ...choice.roles, [a.id]: next } })}
                options={(a.kind === 'image' ? imageRoles : videoRoles.filter(([id]) => allowLocal || id !== 'local')).map(([id, name]) => ({ value: id, label: name }))}
              />
            )}
          />
          {err && <p className="trial-error" role="alert">{err}</p>}
          <footer>
            <span className="trial-sheet-stat">已选 {choice.ids.length} 份</span>
            <button type="button" className="trial-primary" disabled={busy || pending} onClick={finish}>完成</button>
          </footer>
        </> : <>
          <div className="trial-actions">
            <span className="trial-muted">导入到 · {title || '当前作品'}</span>
            {autoPick && (library?.length ?? 0) > 0 && (
              <button type="button" className="trial-soft-btn" disabled={pending} onClick={() => void loadLibrary(true)}>
                按需求自动挑图
              </button>
            )}
          </div>
          {pickNote && <p className="trial-muted" role="status">{pickNote}</p>}
          {library ? (
            <AssetPicker
              legend="勾选要导入的素材"
              items={library}
              selected={pick}
              max={maxAssets}
              disabled={pending}
              empty="素材库里还没有文件，可以先去素材库上传，或切回「当前空间」直接上传。"
              onChange={ids => { importTokens.current = []; setPick(ids) }}
            />
          ) : (
            <p className="trial-muted" role="status">正在读取素材库…</p>
          )}
          {err && <p className="trial-error" role="alert">{err}</p>}
          <footer>
            <button type="button" className="trial-plain-btn" disabled={pending} onClick={() => switchTab('space')}>返回当前空间</button>
            <button className="trial-primary" type="button" disabled={!pick.length || pending} onClick={() => void copy()}>
              {pending ? '正在导入…' : '确认导入 ' + pick.length + ' 份'}
            </button>
          </footer>
        </>}
      </Sheet>
    )}
  </>
}

export type EditorProps = {
  scope: TrialScope
  ownerId: string
  title: string
  assets: ProjectMedia[]
  music: TrialMusic[]
  busy: boolean
  offline: boolean
  upload: (files: File[]) => Promise<boolean>
  update: () => Promise<void>
  review: (input: QuoteInput) => void
  fresh?: Fresh
  onFresh?: (ids: string[]) => void
}
type Props = EditorProps
const durations = [5, 10, 15, 30, 60]

/**
 * The chat input: she says what she wants and sends. The files, style, music, endcard, frame and length
 * are what the next proposal will use; anything she states in words ("横屏", "15 秒", "探店种草", "不要配乐") updates them.
 */
export function Composer({
  scope,
  ownerId,
  title,
  assets,
  music,
  busy,
  upload,
  update,
  fresh,
  onFresh,
  choice,
  onChoice,
  ratio,
  onRatio,
  length,
  onLength,
  templateId,
  onTemplateId,
  bgmId,
  onBgmId,
  endCard,
  onEndCard,
  brandHint,
  pickLibrary,
  onSend,
  hasVersions,
  offline,
  text,
  onTextChange,
  suspended = false,
}: {
  scope: TrialScope
  ownerId: string
  title: string
  assets: ProjectMedia[]
  music: TrialMusic[]
  busy: boolean
  upload: (files: File[]) => Promise<boolean>
  update: () => Promise<void>
  fresh?: Fresh
  onFresh?: (ids: string[]) => void
  choice: Choice
  onChoice: (choice: Choice) => void
  ratio: string
  onRatio: (ratio: string) => void
  length?: number
  onLength: (seconds?: number) => void
  templateId: string
  onTemplateId: (id: string) => void
  bgmId: string
  onBgmId: (id: string) => void
  endCard: TrialEndCard
  onEndCard: (next: TrialEndCard) => void
  brandHint?: { brand?: string; endLine?: string; visualTone?: string }
  pickLibrary: (prompt: string) => Promise<{ ids: string[]; reason: string }>
  onSend: (text: string) => void
  hasVersions: boolean
  offline: boolean
  text: string
  onTextChange: (text: string) => void
  suspended?: boolean
}) {
  const attach = useRef<HTMLInputElement>(null)
  const packCloseRef = useRef<(() => void) | undefined>(undefined)
  const composing = useRef(false)
  const [panel, setPanel] = useState<'assets' | 'pack' | null>(null)
  const ready = !!text.trim() && !busy
  function send() {
    if (suspended || !ready || composing.current) return
    triggerHaptic('confirm')
    onSend(text.trim())
  }
  const lengths = [...new Set([...durations, ...(length ? [length] : [])])].sort((a, b) => a - b)
  const activeTrack = music.find(m => m.id === bgmId)
  const hasEndCard = Boolean(endCard.brand?.trim() || endCard.endLine?.trim())
  const packSummary = [templateName(templateId) ?? '自动风格', activeTrack ? activeTrack.name : '原声', hasEndCard ? '含片尾' : ''].filter(Boolean).join(' · ')
  const hasCustomPack = templateId !== 'auto' || !!bgmId || hasEndCard

  return <section className="trial-write" aria-label="制作输入" hidden={suspended}>
    <div className="trial-drawer-stack">
      <AssetsControl
        {...{ scope, ownerId, title, assets, choice, onChange: onChoice, busy, upload, update, suspended, fresh, onFresh }}
        maxAssets={64}
        autoPick={() => pickLibrary(text)}
        open={panel === 'assets'}
        onOpen={() => setPanel('assets')}
        onClose={() => setPanel(cur => cur === 'assets' ? null : cur)}
      />
      <button
        type="button"
        className={'trial-drawer-trigger' + (hasCustomPack ? ' has-value' : '')}
        disabled={busy}
        aria-haspopup="dialog"
        aria-expanded={panel === 'pack'}
        onClick={() => { triggerHaptic('tap'); setPanel('pack') }}
      >
        <Icon name="sliders" size={16} />
        <span className="trial-drawer-name trial-pack-name">风格与配乐</span>
        <span className="trial-drawer-val">{packSummary}</span>
        <Icon name="chevronDown" size={14} />
      </button>
    </div>

    {!suspended && panel === 'pack' && (
      <Sheet title="风格、配乐与片尾" closeRef={packCloseRef} onClose={() => setPanel(cur => cur === 'pack' ? null : cur)} busy={busy}>
        <section className="trial-sheet-section" aria-label="成片风格">
          <p className="trial-kicker">成片风格</p>
          <div className="trial-style-grid" role="radiogroup" aria-label="成片风格">
            {[{ id: 'auto', name: '自动匹配风格', summary: '按你的描述自动匹配节奏与运镜' }, ...templates].map(t => {
              const picked = templateId === t.id
              return (
                <button
                  key={t.id}
                  type="button"
                  role="radio"
                  aria-checked={picked}
                  className={'trial-style-card' + (picked ? ' is-selected' : '')}
                  disabled={busy}
                  onClick={() => { triggerHaptic('toggle'); onTemplateId(t.id) }}
                >
                  <span className="trial-style-head">
                    <strong>{t.name}</strong>
                    {picked && <Icon name="check" size={15} />}
                  </span>
                  <small>{t.summary}</small>
                </button>
              )
            })}
          </div>
        </section>

        <section className="trial-sheet-section" aria-label="背景配乐">
          <p className="trial-kicker">背景配乐</p>
          {music.length > 0 ? <>
            <div className="ui-select-list" role="radiogroup" aria-label="背景配乐">
              {[{ id: '', name: '不使用配乐（保留原声）' }, ...music].map(m => {
                const picked = bgmId === m.id
                return (
                  <button
                    key={m.id || 'none'}
                    type="button"
                    role="radio"
                    aria-checked={picked}
                    className={'ui-select-option' + (picked ? ' is-selected' : '')}
                    disabled={busy}
                    onClick={() => { triggerHaptic('toggle'); onBgmId(m.id) }}
                  >
                    <span className="ui-select-copy"><strong>{m.name}</strong></span>
                    <span className="ui-select-mark" aria-hidden="true">{picked ? <Icon name="check" size={16} /> : null}</span>
                  </button>
                )
              })}
            </div>
            {activeTrack && <audio key={activeTrack.id} className="trial-audio" controls preload="metadata" src={fileUrl('music/' + activeTrack.id)} aria-label={'试听 ' + activeTrack.name} />}
          </> : (
            <div className="trial-empty-card">
              <p className="trial-muted">当前保留原声。音乐库里还没有音频，导入后就能在这里一键配上背景音乐。</p>
              <a className="trial-soft-btn" href="#/music" onClick={() => setPanel(null)}>去音乐库导入</a>
            </div>
          )}
        </section>

        <section className="trial-sheet-section" aria-label="片尾落版">
          <p className="trial-kicker">片尾落版（0 积分）</p>
          {brandHint && (brandHint.brand || brandHint.endLine || brandHint.visualTone) && (
            <div className="trial-brand-note">
              <span>已启用品牌记忆{brandHint.brand ? ' · ' + brandHint.brand : ''}{brandHint.visualTone ? '（视觉偏好已同步给导演）' : ''}</span>
              {(brandHint.brand || brandHint.endLine) && (endCard.brand !== (brandHint.brand ?? '') || endCard.endLine !== (brandHint.endLine ?? '')) && (
                <button type="button" className="trial-plain-btn" disabled={busy} onClick={() => onEndCard({ brand: brandHint.brand ?? '', endLine: brandHint.endLine ?? '' })}>
                  填入品牌片尾
                </button>
              )}
            </div>
          )}
          <div className="trial-pair">
            <label className="trial-label">片尾店名或品牌
              <input type="text" maxLength={30} disabled={busy} placeholder="选填，如：秋日茶馆" value={endCard.brand ?? ''} onChange={e => onEndCard({ ...endCard, brand: e.target.value })} />
            </label>
            <label className="trial-label">片尾口号或信息
              <input type="text" maxLength={60} disabled={busy} placeholder="选填，如：桂花拿铁上市" value={endCard.endLine ?? ''} onChange={e => onEndCard({ ...endCard, endLine: e.target.value })} />
            </label>
          </div>
          <p className="trial-muted">填写后成片末尾会附上约 2.5 秒落版画面；留空则不加片尾。</p>
        </section>

        <footer>
          {hasCustomPack && (
            <button type="button" className="trial-plain-btn" disabled={busy} onClick={() => { onTemplateId('auto'); onBgmId(''); onEndCard({}) }}>
              恢复默认
            </button>
          )}
          <button type="button" className="trial-primary" disabled={busy} onClick={() => { if (packCloseRef.current) packCloseRef.current(); else setPanel(null) }}>
            完成
          </button>
        </footer>
      </Sheet>
    )}

    <div className="trial-chat">
      <label className="sr-only" htmlFor="trial-prompt">制作需求</label>
      <textarea
        id="trial-prompt"
        aria-label="制作需求"
        rows={1}
        maxLength={6000}
        disabled={busy}
        value={text}
        enterKeyHint="enter"
        placeholder={hasVersions ? '想改哪里？比如：第 2 镜换成特写' : '想拍什么？比如：咖啡馆早晨开门'}
        onChange={e => onTextChange(e.target.value)}
        onCompositionStart={() => { composing.current = true }}
        onCompositionEnd={() => { composing.current = false }}
        onKeyDown={e => {
          // On a keyboard, Return sends and Shift+Return starts a new line. Touch keyboards keep Return for new lines.
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || composing.current || window.matchMedia('(pointer:coarse)').matches) return
          e.preventDefault(); send()
        }}
      />
      <div className="trial-chat-tools">
        <button type="button" className="trial-round trial-attach" disabled={busy} aria-label="添加图片或视频" title="添加图片或视频" onClick={() => attach.current?.click()}><Icon name="plus" size={18} /></button>
        <input
          type="file"
          hidden
          ref={attach}
          multiple
          aria-label="添加到本次素材"
          accept={MEDIA_ACCEPT}
          onChange={e => { const files = Array.from(e.target.files ?? []); e.target.value = ''; void upload(files) }}
        />
        <div className="trial-chip">
          <SelectField
            title="选择画幅"
            ariaLabel="画幅"
            compact
            disabled={busy}
            value={ratio}
            onChange={onRatio}
            options={ratios.map(r => ({ value: r, label: r + ' ' + ratioNames[r], description: ratioHints[r] }))}
          />
        </div>
        <div className="trial-chip">
          <SelectField
            title="选择成片时长"
            ariaLabel="时长"
            compact
            disabled={busy}
            value={length === undefined ? '' : String(length)}
            onChange={v => onLength(v ? Number(v) : undefined)}
            options={[
              { value: '', label: '自动时长', description: '根据照片张数与风格自动安排时长与镜头数' },
              ...lengths.map(n => ({ value: String(n), label: n + ' 秒' })),
            ]}
          />
        </div>
        <button type="button" className="trial-round trial-send" disabled={!ready || suspended} aria-label="发送" title="发送" onClick={send}><Icon name="arrowUp" size={19} /></button>
      </div>
    </div>
  </section>
}
