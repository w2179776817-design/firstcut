import { useId, useRef, useState } from 'react'
import { triggerHaptic } from '../haptics'
import { go } from '../navigation'
import { ExpressiveLoader, ShapeEmblem } from '../shared/ExpressiveShapes'
import { loadWorks, type Work } from '../shared/works'
import { Icon } from './Icon'
import './history.css'

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
const day = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' })
const year = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric' })

function grouped(works: readonly Work[], query: string) {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  const groups = new Map<string, Work[]>()
  const term = query.trim().toLocaleLowerCase()
  for (const item of works) {
    if (term && !item.title.toLocaleLowerCase().includes(term)) continue
    const label = item.updatedAt >= +today ? '今天' : item.updatedAt >= +yesterday ? '昨天' : '更早'
    const group = groups.get(label) ?? []
    group.push(item)
    groups.set(label, group)
  }
  return groups
}

/** The studio's name, and behind it the list of recent works: one tap back into any of them. */
export default function HistoryMenu() {
  const [works, setWorks] = useState<Work[]>([])
  const [hidden, setHidden] = useState(0)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const epoch = useRef(0)
  async function load() {
    const token = ++epoch.current
    setQuery(''); setWorks([]); setHidden(0); setError(''); setLoading(true)
    try {
      const all = await loadWorks()
      // Every message from the home box opens a work at once; one never used has nothing to return to.
      if (token === epoch.current) { setWorks(all.filter(w => !w.empty)); setHidden(all.filter(w => w.empty).length) }
    } catch (problem) {
      if (token === epoch.current) setError(problem instanceof Error ? problem.message : '未能读取最近的作品。')
    } finally { if (token === epoch.current) setLoading(false) }
  }
  const dialog = useRef<HTMLDialogElement>(null)
  const id = useId()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const groups = open ? grouped(works, query) : new Map<string, Work[]>()
  function show() {
    const node = dialog.current
    if (!node || node.open) return
    triggerHaptic('tap')
    setOpen(true)
    void load()
    node.setAttribute('closedby', 'any')
    node.showModal()
  }
  return <div className="studio-history">
    <button type="button" className="studio-history-trigger" aria-label="最近的作品" title="最近的作品"
      aria-haspopup="dialog" aria-expanded={open} aria-controls={id} onClick={show}>
      <ShapeEmblem variant="sunny" className="history-crest"><Icon name="waves" size={17} /></ShapeEmblem>
      <b lang="en">Firstcut</b>
      <span className="history-pill" aria-hidden="true">最近</span>
    </button>
    <dialog className="studio-history-sheet" ref={dialog} id={id} aria-labelledby={id + '-title'} onClose={() => { ++epoch.current; setOpen(false); setWorks([]) }}
      onClick={event => {
        const el = event.currentTarget
        if (event.target !== el || 'closedBy' in HTMLDialogElement.prototype) return
        const rect = el.getBoundingClientRect()
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) el.close()
      }}>
      <header><h2 id={id + '-title'}>最近的作品</h2><button type="button" aria-label="关闭最近列表" className="history-close" onClick={() => dialog.current?.close()}><Icon name="close" size={18} /></button></header>
      {works.length > 5 && <label className="history-find"><Icon name="search" size={16} /><input type="search" aria-label="搜索标题" placeholder="搜索标题" value={query} onChange={e => setQuery(e.target.value)} /></label>}
      {loading && <div role="status" className="history-empty is-loading"><ExpressiveLoader size={28} /><span>正在读取作品…</span></div>}
      {error && <p role="status" className="history-empty">{error} <button type="button" className="text-link" onClick={() => void load()}>重新读取</button></p>}
      <div className="studio-history-list">
        {open && !loading && !error && !groups.size && <p className="history-empty">{works.length ? '没有找到匹配的作品' : '还没有作品。在首页说说想做什么，就会出现在这里。'}</p>}
        {Array.from(groups, ([label, items]) => <section className="history-group" key={label}><h3>{label}</h3>
          <div className="history-group-rows">
            {items.map(item => <button type="button" key={item.id} className="history-row" title={item.title} onClick={() => { triggerHaptic('tap'); dialog.current?.close(); go(item.href.slice(1)) }}>
              <span className="history-thumb" aria-hidden="true">{item.poster ? <img src={item.poster} alt="" loading="lazy" decoding="async" /> : <Icon name="film" size={18} />}</span>
              <span className="history-entry">
                <span className="history-title">{item.title}</span>
                <span className="history-origin">{item.phase}{item.versions ? ' · ' + item.versions + ' 个版本' : ''}{item.adopted ? ' · 已采用' : ''}</span>
              </span>
              <time dateTime={new Date(item.updatedAt).toISOString()}>
                {(label !== '更早' ? clock : new Date(item.updatedAt).getFullYear() === new Date().getFullYear() ? day : year).format(item.updatedAt)}
              </time></button>)}
          </div>
        </section>)}
        {open && !loading && hidden > 0 && <p className="history-hidden">另有 {hidden} 个未使用的空白作品未列出。</p>}
      </div>
    </dialog>
  </div>
}
