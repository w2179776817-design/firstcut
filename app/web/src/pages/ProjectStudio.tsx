import { useEffect, useId, useRef, useState } from 'react'
import type { Stage } from '../api'
import { Icon } from '../home/Icon'
import { STAGE_TEXT } from '../labels'
import AssetPicker, { sizeText } from '../shared/AssetPicker'
import { ExpressiveLoader, ShapeEmblem } from '../shared/ExpressiveShapes'
import StatusBadge from '../shared/StatusBadge'
import { UploadProgress, useUpload } from '../shared/Upload'
import { trialHref } from '../trial/entry'
import BrandMemoryDialog from './BrandMemoryDialog'
import { projectData, projectHref, requestId, type ProjectDraft, type ProjectMedia, type StudioProject } from './projectData'
import Modal from './ProjectModal'
import ProjectPage from './ProjectPage'
import './project-studio.css'

const formatDate = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
function runStage(status: string) {
  return STAGE_TEXT[status as Stage] || ({ starting: '正在提交', failed: '启动失败', interrupted: '提交中断', offline: '离线模拟' } as Record<string, string>)[status] || status
}
/** Run states in which the studio is still working without waiting for the user. */
const workingRuns = new Set(['starting', 'created', 'analyzing', 'storyboarding', 'generating', 'assembling'])

function LibraryPicker({ id, title, onClose, onImported }: { id: string; title: string; onClose: () => void; onImported: () => Promise<void> }) {
  const [library, setLibrary] = useState<ProjectMedia[]>()
  const [selected, setSelected] = useState<string[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const lock = useRef(false)
  const tokens = useRef<string[]>([])
  const alive = useRef(false)
  useEffect(() => {
    alive.current = true
    projectData.library().then(items => { if (alive.current) setLibrary(items) }).catch(e => { if (alive.current) setError(e.message) })
    return () => { alive.current = false }
  }, [])
  async function add() {
    if (lock.current || !selected.length) return
    lock.current = true; setLoading(true); setError('')
    const batches = Array.from({ length: Math.ceil(selected.length / 8) }, (_, i) => selected.slice(i * 8, (i + 1) * 8))
    if (tokens.current.length !== batches.length) tokens.current = batches.map(() => requestId())
    try {
      for (let i = 0; i < batches.length; i++) await projectData.importLibrary(id, batches[i], tokens.current[i])
      if (alive.current) await onImported()
      if (alive.current) onClose()
    } catch (e) { if (alive.current) setError((e as Error).message) }
    finally { lock.current = false; if (alive.current) setLoading(false) }
  }
  return <Modal title="从素材库选择" onClose={onClose} busy={loading}>
    <p>加入「{title}」</p>
    {library ? <AssetPicker legend="勾选要复制的素材" prefix="从素材库选择 " items={library.map(a => ({ ...a, meta: (a.kind === 'video' ? '视频' : '图片') + ' · ' + (sizeText(a.size) ?? '库素材') }))}
      selected={selected} max={64} disabled={loading} empty="素材库还没有文件。" onChange={ids => { tokens.current = []; setSelected(ids) }} />
      : !error && <div className="row" role="status"><ExpressiveLoader size={24} /><span>正在读取素材库…</span></div>}
    {error && <p className="error" role="alert">{error}</p>}
    <footer><span>已选 {selected.length} 份</span><button className="btn primary" disabled={loading || !selected.length} onClick={() => void add()}>确认加入此项目</button></footer>
  </Modal>
}

function DraftEditor({ draft, version, busy, save }: {
  draft: ProjectDraft; version: number; busy: boolean; save: (title: string, text: string, version: number) => Promise<boolean>
}) {
  const key = useId()
  const [edit, setEdit] = useState<{ title: string; text: string; version: number }>()
  const title = edit?.title ?? draft.title, text = edit?.text ?? draft.text
  return <details className="project-draft"><summary>{draft.title}</summary>
    <div className="stack"><label className="field" htmlFor={key + 'title'}>草稿标题</label>
      <input id={key + 'title'} className="input" maxLength={100} value={title} disabled={busy}
        onChange={e => setEdit({ title: e.target.value, text, version: edit?.version ?? version })} />
      <label className="field" htmlFor={key + 'text'}>草稿正文</label>
      <textarea id={key + 'text'} className="input" rows={6} maxLength={10000} value={text} disabled={busy}
        onChange={e => setEdit({ title, text: e.target.value, version: edit?.version ?? version })} />
      <div className="row">
        <button className="btn small primary" disabled={busy || !edit || !text.trim() || !title.trim()}
          onClick={async () => { if (edit && await save(title.trim(), text.trim(), edit.version)) setEdit(undefined) }}>保存修改</button>
        {edit && <button className="btn small" disabled={busy} onClick={() => setEdit(undefined)}>放弃本地修改</button>}
      </div>
    </div>
  </details>
}

/** What a project holds: its files, drafts and earlier production runs. Making and changing the film happens in the studio. */
function ProjectEditor({ project, apply, reload }: { project: StudioProject; apply: (next: StudioProject) => void; reload: () => Promise<void> }) {
  const id = project.id
  const file = useRef<HTMLInputElement>(null)
  const uploader = useUpload()
  const [library, setLibrary] = useState(false)
  const [preview, setPreview] = useState<ProjectMedia>()
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const active = useRef(false)
  const locked = useRef(false)
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  async function perform(label: string, work: () => Promise<void>) {
    if (locked.current) return false
    locked.current = true; setBusy(label); setError(''); setNotice('')
    try { await work(); return true }
    catch (e) { if (active.current) setError((e as Error).message); return false }
    finally { locked.current = false; if (active.current) setBusy('') }
  }
  async function upload(files: File[]) {
    if (!files.length) return
    if (files.length > 64) { setError('每次可上传 1 至 64 份。'); return }
    await perform('正在上传到此项目…', async () => {
      const result = await uploader.run(projectData.uploadUrl(id), files)
      if (!active.current) return
      setNotice(result.summary)
      await reload()
    })
  }
  const pending = Boolean(busy)
  return <div className="project-studio-body">
    <section className="card stack" aria-labelledby="project-files-title">
      <h2 id="project-files-title">项目素材 <small>{project.assets.length}</small></h2>
      <div className="row project-upload-actions">
        <button className="btn" type="button" disabled={pending} onClick={() => file.current?.click()}><Icon name="paperclip" size={17} />上传图片或视频</button>
        <input hidden ref={file} type="file" multiple accept="image/jpeg,image/png,image/gif,image/webp,image/heic,image/heif,.heic,.heif,video/mp4,video/quicktime,video/webm,.mov" aria-label="上传项目图片或视频"
          onChange={e => { const files = Array.from(e.target.files ?? []); e.target.value = ''; void upload(files) }} />
        <button className="btn outline" type="button" disabled={pending} onClick={() => setLibrary(true)}>从素材库选择</button>
      </div>
      <UploadProgress progress={uploader.progress} onCancel={uploader.cancel} />
      {project.assets.length ? <ul className="project-files">{project.assets.map(a => <li key={a.id}>
        <span className="project-file-thumb" aria-hidden="true">{a.thumbUrl ? <img src={a.thumbUrl} alt="" loading="lazy" decoding="async" /> : <Icon name={a.kind === 'video' ? 'video' : 'assets'} size={18} />}</span>
        <span className="project-file-copy"><strong title={a.name}>{a.name}</strong><small>{a.kind === 'video' ? '视频' : '图片'}{sizeText(a.size) ? ' · ' + sizeText(a.size) : ''}</small></span>
        <button type="button" className="text-link" aria-label={'查看 ' + a.name} onClick={() => setPreview(a)}>查看原文件</button>
        <button type="button" className="text-link" disabled={pending} aria-label={'移除 ' + a.name}
          onClick={() => void perform('正在移除素材…', async () => {
            const next = await projectData.deleteAsset(id, a.id)
            if (active.current) { apply(next); setNotice('已移除「' + a.name + '」。') }
          })}>移除</button>
      </li>)}</ul> : <p className="note">尚未添加项目素材。上传或从素材库选入后，创作时可以直接选用。</p>}
      <div aria-live="polite" role="status">{busy || notice}</div>
      {error && <p className="error" role="alert">{error}</p>}
    </section>
    <section className="card stack"><h2>项目草稿 <small>{project.drafts.length}</small></h2>
      {!project.drafts.length && <p className="note">此前保存的脚本和方案会显示在这里。</p>}
      {project.drafts.map(d => <DraftEditor key={d.id} draft={d} version={project.version} busy={pending}
        save={(title, body, version) => perform('正在保存修改…', async () => {
          try { const next = await projectData.editDraft(id, d.id, title, body, version); if (active.current) apply(next) }
          catch (problem) { if (active.current) await reload(); throw problem }
        })} />)}
    </section>
    {project.runs.length > 0 && <section className="card stack"><h2>制作记录 <small>{project.runs.length}</small></h2>
      {project.runs.slice().reverse().map(r => <article key={r.id} className="production-row">
        <div><span className="archive-title-line"><strong>{r.prompt}</strong><StatusBadge label={runStage(r.status)} /></span><small>{Number.isFinite(Date.parse(r.createdAt)) && formatDate.format(new Date(r.createdAt))} · {r.assetIds.length} 份素材</small>{r.detail && <p>{r.detail}</p>}</div>
        {r.productionProjectId && <a className="btn small" href={projectHref(id) + '?run=' + encodeURIComponent(r.productionProjectId)}>打开制作与分镜</a>}
      </article>)}
    </section>}
    {library && <LibraryPicker id={id} title={project.title} onClose={() => setLibrary(false)} onImported={async () => { await reload(); if (active.current) setNotice('已将勾选素材加入此项目。') }} />}
    {preview && <Modal title={preview.name} onClose={() => setPreview(undefined)}>
      {preview.kind === 'video'
        ? <video className="project-preview-media" controls playsInline preload="metadata" src={preview.url} aria-label={preview.name} />
        : <img className="project-preview-media" src={preview.url} alt={preview.name} />}
      <p className="note">{preview.kind === 'video' ? '视频' : '图片'}{sizeText(preview.size) ? ' · ' + sizeText(preview.size) : ''}</p>
      <footer>
        {!(typeof window !== 'undefined' && 'StudioShell' in window) && (
          <a className="btn small" href={preview.url} target="_blank" rel="noreferrer">新窗口打开</a>
        )}
        <button type="button" className="btn primary small" onClick={() => setPreview(undefined)}>关闭</button>
      </footer>
    </Modal>}
  </div>
}

export default function ProjectStudio({ id, query, onCreditsChanged }: { id: string; query: string; onCreditsChanged: () => void }) {
  const [editingBrand, setEditingBrand] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [project, setProject] = useState<StudioProject>()
  const [error, setError] = useState('')
  const alive = useRef(false)
  const serial = useRef(0)
  function apply(next: StudioProject) {
    if (alive.current && next.id === id) setProject(previous => !previous || next.version >= previous.version ? next : previous)
  }
  async function reload() {
    const token = ++serial.current
    const next = await projectData.get(id)
    if (token === serial.current && alive.current) { apply(next); setError('') }
  }
  useEffect(() => {
    alive.current = true
    let mounted = true
    const refresh = () => { if (!document.hidden) void reload().catch(e => { if (mounted) setError(e.message) }) }
    refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => { mounted = false; alive.current = false; serial.current++; document.removeEventListener('visibilitychange', refresh) }
  }, [id, query])
  const params = new URLSearchParams(query)
  const runId = params.get('run')
  const history = params.has('history') || params.has('shot')
  // A started batch moves on by itself until it needs the user (creative choice, storyboard, shot review).
  // The run page polls its own batch; this overview refreshes while any batch is still being worked on.
  const watching = !runId && !history && !!project?.runs.some(r => workingRuns.has(r.status))
  useEffect(() => {
    if (!watching) return
    const timer = setInterval(() => { if (!document.hidden) void reload().catch(() => {}) }, 4000)
    return () => clearInterval(timer)
  }, [watching, id])
  if (!project) return <div className="card stack" role="status">{!error && <ExpressiveLoader size={28} />}{error || '正在读取项目…'}{error && <button className="btn" onClick={() => void reload().catch(e => setError(e.message))}>重新读取</button>}</div>
  if (runId || history) {
    const allowed = runId ? project.runs.some(r => r.productionProjectId === runId) : Boolean(project.legacyProjectId)
    return <div className="stack"><a className="text-link" href={projectHref(id)}>← 返回「{project.title}」</a>
      {allowed ? <ProjectPage key={runId ?? 'history'} id={runId ?? project.legacyProjectId!} ownerProjectId={runId ? id : undefined}
        initialShot={params.get('shot')} onCreditsChanged={onCreditsChanged} /> : <p role="alert" className="error">此制作记录不属于当前项目。</p>}
    </div>
  }
  return <div className="interior project-studio">
    <header className="page-head">
      <div>
        <a className="workspace-breadcrumb" href="#/projects"><Icon name="chevronLeft" size={16} />创作项目</a>
        <h1>{project.title}</h1>
      </div>
      <ShapeEmblem variant="clover"><Icon name="projects" size={20} /></ShapeEmblem>
    </header>
    <div className="row project-head-actions">
      <a className="btn primary" href={trialHref('projects', id)}>继续创作</a>
      <button type="button" className="btn" onClick={() => setEditingBrand(true)}>品牌记忆</button>
      {project.legacyProjectId ? <a className="btn outline" href={projectHref(id) + '?history=1'}>查看原有分镜与成片</a>
        : <button type="button" className="btn outline" onClick={() => { setDeleteError(''); setConfirmDelete(true) }}>删除作品</button>}
    </div>
    <ProjectEditor key={id} project={project} apply={apply} reload={reload} />
    {editingBrand && <BrandMemoryDialog onClose={() => setEditingBrand(false)} />}
    {confirmDelete && <Modal title="删除作品" onClose={() => setConfirmDelete(false)} busy={deleting}>
      <p>确认删除「{project.title}」吗？作品内的项目素材与制作版本将一并移除，素材库原文件不受影响。</p>
      {deleteError && <p className="error" role="alert">{deleteError}</p>}
      <footer>
        <button type="button" className="btn" disabled={deleting} onClick={() => setConfirmDelete(false)}>取消</button>
        <button type="button" className="btn primary" disabled={deleting} onClick={async () => {
          setDeleting(true); setDeleteError('')
          try { await projectData.deleteOwner(id); location.hash = '#/projects' }
          catch (e) { setDeleteError((e as Error).message); setDeleting(false) }
        }}>{deleting ? '正在删除…' : '确认删除'}</button>
      </footer>
    </Modal>}
  </div>
}
