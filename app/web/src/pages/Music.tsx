import { useCallback, useEffect, useState } from 'react'
import { api, fileUrl, type Music } from '../api'
import { askConfirm } from '../confirmDialog'
import { triggerHaptic } from '../haptics'
import { Icon } from '../home/Icon'
import { ExpressiveLoader, ShapeEmblem } from '../shared/ExpressiveShapes'
import { Lead } from '../workspace/Materials'
import { UploadZone } from './Assets'

export default function MusicPage() {
  const [list, setList] = useState<Music[]>()
  const [selected, setSelected] = useState('')
  const [err, setErr] = useState('')
  const reload = useCallback(async () => {
    try { setList(await api.music()); setErr('') }
    catch (e) { setErr((e as Error).message) }
  }, [])
  useEffect(() => { void reload() }, [reload])
  const track = list?.find(m => m.id === selected) || list?.[0]
  async function remove(m: Music) {
    if (!await askConfirm({ title: '删除这首配乐？', message: '「' + m.name + '」会从音乐库移除。', confirmLabel: '删除配乐' })) return
    try { await api.deleteMusic(m.id); await reload() }
    catch (e) { setErr((e as Error).message) }
  }
  return <div className="media-dashboard">
    <Lead title="音乐库" shape="sunny" icon={<Icon name="vinyl" size={22} />} meta={list ? list.length + ' 首配乐 · 为短片选一首背景音乐' : '为短片选一首背景音乐'} />
    <section className="audio-strip">
      <div className="audio-feature frost-pane">
        <ShapeEmblem variant="sunny" tone="tertiary"><Icon name="vinyl" size={22} /></ShapeEmblem>
        <div className="audio-feature-body">
          <span className="utility-label">{track ? '当前试听' : '音轨试听'}</span>
          <h2>{track?.name || '尚未导入配乐'}</h2>
          {track ? <audio key={track.id} controls preload="metadata" src={fileUrl('music/' + track.id)} aria-label={'试听 ' + track.name} /> : <p>导入音频后，可以在这里试听并在创作工作室选用。</p>}
        </div>
      </div>
      <UploadZone music onDone={ids => { if (ids.length) setSelected(ids[0]); void reload() }} />
    </section>
    <section className="collection frost-pane" aria-labelledby="music-collection">
      <header className="collection-head"><div><h2 id="music-collection">全部音轨</h2><span className="collection-count">{list?.length ?? 0}</span></div></header>
      {err && <p className="error" role="alert">{err} <button type="button" className="btn small" onClick={() => void reload()}>重新读取</button></p>}
      {!list && !err && <div className="work-empty" role="status"><ExpressiveLoader size={30} /><span>正在读取音轨…</span></div>}
      {list?.length === 0 && <div className="work-empty"><ShapeEmblem variant="clover" tone="secondary"><Icon name="music" size={20} /></ShapeEmblem><p>还没有导入背景音乐。未选配乐时，成片默认保留镜头原声。</p></div>}
      {list && list.length > 0 && <div className="audio-list">
        {list.map(m => <div className="audio-row" key={m.id}>
          <button type="button" aria-pressed={track?.id === m.id} onClick={() => { triggerHaptic('tap'); setSelected(m.id) }}>
            <Icon name="music" size={20} filled={track?.id === m.id} />
            <span><strong>{m.name}</strong><small>{(m.size / 1024 / 1024).toFixed(1)} MB</small></span>
          </button>
          <button type="button" className="round-control is-danger" aria-label={'删除 ' + m.name} onClick={() => void remove(m)}><Icon name="trash" size={16} /></button>
        </div>)}
      </div>}
    </section>
  </div>
}
