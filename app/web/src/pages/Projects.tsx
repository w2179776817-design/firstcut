import { useEffect, useRef, useState, type FormEvent } from 'react'
import { triggerHaptic } from '../haptics'
import { Icon } from '../home/Icon'
import { ExpressiveLoader, ShapeEmblem } from '../shared/ExpressiveShapes'
import SelectField from '../shared/SelectField'
import StatusBadge from '../shared/StatusBadge'
import { loadWorks, type Work } from '../shared/works'
import { createTrial, setProjectGroup, trialHref } from '../trial/entry'
import { Lead, Pills } from '../workspace/Materials'
import '../trial/directory.css'
import './project-studio.css'

const filters = ['全部', '准备中', '进行中', '已完成', '待处理', '历史项目'] as const
const dates = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/** M3 Expressive Project Directory. */
/** Project management: every work in one directory, with its files, drafts and groups one tap away. */
export default function Projects() {
  const [works, setWorks] = useState<Work[]>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [filter, setFilter] = useState<typeof filters[number]>('全部')
  const [group, setGroup] = useState('')
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [editing, setEditing] = useState<{ id: string; name: string }>()
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const active = useRef(false)
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  useEffect(() => {
    let read = true
    loadWorks().then(all => {
      if (read) {
        // A film from the retired conversation entrance that never produced anything has nothing to manage.
        setWorks(all.filter(w => !w.film || !w.empty)); setError('')
      }
    }).catch(e => { if (read) setError((e as Error).message) })
    return () => { read = false }
  }, [attempt])

  async function submit(event: FormEvent, grouping: boolean) {
    event.preventDefault()
    if (lock.current || (grouping && !editing)) return
    lock.current = true; setBusy(true); setError('')
    try {
      if (grouping && editing) {
        const updated = await setProjectGroup(editing.id, editing.name)
        if (active.current) {
          triggerHaptic('confirm')
          setWorks(rows => rows?.map(w => w.id === updated.id ? { ...w, group: updated.group || undefined, updatedAt: Date.now() } : w))
          setEditing(undefined)
        }
      } else {
        triggerHaptic('confirm')
        const owner = await createTrial('projects', name.trim() || undefined)
        if (active.current) location.hash = trialHref('projects', owner.id)
      }
    } catch (e) { if (active.current) setError((e as Error).message) }
    finally { lock.current = false; if (active.current) setBusy(false) }
  }
  const q = query.trim().toLocaleLowerCase()
  const all = works ?? []
  const groupNames = [...new Set(all.map(w => w.group).filter((s): s is string => !!s))].sort()
  const rows = all.filter(w => {
    const matchesStage = filter === '全部' || (filter === '历史项目' ? w.legacy : filter === w.phase)
    return matchesStage && (!group || w.group === group) && [w.title, w.id, w.group, w.phase].join(' ').toLocaleLowerCase().includes(q)
  })
  return <div className="media-dashboard projects-dashboard">
    <Lead title="创作项目" shape="clover" icon={<Icon name="projects" size={22} />} meta={works && all.length + ' 个项目'}
      actions={<button type="button" className="btn primary" onClick={() => { triggerHaptic('tap'); setCreating(!creating) }} aria-expanded={creating}><Icon name="plus" size={16} />新建作品</button>}>
      <Pills items={filters} value={filter} change={setFilter} label="筛选项目" />
    </Lead>
    {creating && <form className="trial-create trial-group-form frost-pane" onSubmit={e => void submit(e, false)}>
      <label>作品名称（选填）<input autoFocus maxLength={80} placeholder="未命名作品" value={name} onChange={e => setName(e.target.value)} /></label>
      <button className="btn primary" disabled={busy}>开始创作</button>
    </form>}
    <section className="frost-pane collection" aria-labelledby="project-archive">
      <header className="collection-head">
        <div><h2 id="project-archive">项目目录</h2><span className="collection-count">{rows.length}</span></div>
        <label className="collection-search" htmlFor="project-search"><Icon name="search" size={16} /><span className="sr-only">搜索项目</span>
          <input type="search" id="project-search" placeholder="搜索名称、分组或阶段" value={query} onChange={e => setQuery(e.target.value)} /></label>
      </header>
      {groupNames.length > 0 && <div className="trial-directory-tools"><span className="trial-dir-label">分组</span>
        <SelectField title="按分组筛选" ariaLabel="分组" compact value={group} onChange={setGroup}
          options={[{ value: '', label: '全部分组' }, ...groupNames.map(g => ({ value: g, label: g }))]} /></div>}
      {error && <p role="alert" className="error">{error} <button type="button" className="btn small" onClick={() => setAttempt(n => n + 1)}>重新读取</button></p>}
      {!works && !error && <div className="work-empty" role="status"><ExpressiveLoader size={30} /><span>正在读取项目…</span></div>}
      {works && !rows.length && <div className="work-empty">
        <ShapeEmblem variant="arch" tone="secondary"><Icon name="film" size={20} /></ShapeEmblem>
        <p>{all.length ? '没有符合条件的项目。' : '还没有作品。在首页说说想做什么，或点「新建作品」。'}</p>
      </div>}
      <div className="trial-project-list">{rows.map(w => <div key={w.id} className="trial-project-row">
        <a className="archive-card project-entry" href={w.href} onClick={() => triggerHaptic('tap')}>
          {w.poster ? <img src={w.poster} alt="" loading="lazy" decoding="async" /> :
            <span className="archive-thumb" aria-hidden="true"><Icon name={w.film ? 'film' : 'projects'} size={22} /></span>}
          <span className="archive-copy">
            <span className="archive-title-line"><strong>{w.title}</strong><StatusBadge label={w.phase} /></span>
            <small>{w.legacy ? '历史项目 · ' : ''}{w.group ? (w.film ? '已归档 · ' : '') + w.group + ' · ' : ''}{w.versions ? w.versions + ' 个版本' : ''}{w.updatedAt ? (w.versions ? ' · ' : '') + dates.format(w.updatedAt) : ''}{w.adopted ? ' · 已采用版本' : ''}</small>
          </span>
          <span className="archive-go" aria-hidden="true"><Icon name="arrowUpRight" size={17} /></span>
        </a>
        {w.secondary && <div className="trial-row-actions">
          <a href={w.secondary.href}>{w.secondary.label}</a>
          <button type="button" aria-label={'更改分组 ' + w.title} onClick={() => setEditing({ id: w.id, name: w.group || '' })}>分组</button>
        </div>}
        {editing?.id === w.id && <form className="trial-group-form" onSubmit={e => void submit(e, true)}>
          <label>分组名称<input list="trial-group-names" value={editing.name} maxLength={40} onChange={e => setEditing({ ...editing, name: e.target.value })} /></label>
          <button className="btn small primary" disabled={busy}>保存分组</button><button type="button" className="btn small" onClick={() => setEditing(undefined)}>取消</button>
        </form>}
      </div>)}</div>
      <datalist id="trial-group-names">{groupNames.map(g => <option value={g} key={g} />)}</datalist>
    </section>
  </div>
}
