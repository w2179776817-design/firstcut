import { useMemo, useState } from 'react'
import { MasonryPhotoAlbum } from 'react-photo-album'
import 'react-photo-album/masonry.css'
import { api, fileUrl, previewPath, type Asset } from '../api'
import { askConfirm } from '../confirmDialog'
import { triggerHaptic } from '../haptics'
import { Icon } from '../home/Icon'
import { UploadZone, useAssets } from '../pages/Assets'
import { ExpressiveLoader, ShapeEmblem } from '../shared/ExpressiveShapes'
import AssetViewer from './AssetViewer'
import LibraryToProject from './LibraryToProject'
import { Lead, Pills } from './Materials'

const types = ['全部', '照片', '视频'] as const
const MAX_PICK = 64
const when = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' })
const briefName = (a: Asset) => a.kind === 'image' ? '照片' : '视频'
function titleFor(a: Asset) { return a.analysis?.by === 'ai' && a.analysis.description ? a.analysis.description : a.originalName }

export default function AssetLibrary() {
  const [transfer, setTransfer] = useState<Asset[]>()
  // Selection mode: tiles toggle instead of opening the viewer, so many files go to a project in one step.
  const [selecting, setSelecting] = useState(false)
  const [picked, setPicked] = useState<string[]>([])
  const { assets, error, reload } = useAssets()
  const [filter, setFilter] = useState<typeof types[number]>('全部'), [query, setQuery] = useState('')
  const [choice, setChoice] = useState(''), [opened, setOpened] = useState(false), [actionError, setActionError] = useState('')
  const visible = useMemo(() => {
    const q = query.trim().toLocaleLowerCase()
    return (assets || []).filter(a => (filter === '全部' || briefName(a) === filter) && (!q || (a.originalName + ' ' + (a.analysis?.description || '')).toLocaleLowerCase().includes(q)))
  }, [assets, filter, query])
  const selected = visible.find(a => a.id === choice) || visible[0]
  const photos = useMemo(() => visible.map(a => ({
    src: fileUrl(previewPath(a)),
    width: a.width || 4,
    height: a.height || 3,
    key: a.id,
    alt: a.analysis?.by === 'ai' && a.analysis.description && a.analysis.description !== a.originalName ? a.analysis.description : '',
    asset: a,
  })), [visible])
  const photoCount = assets?.filter(a => a.kind === 'image').length ?? 0
  const show = (a: Asset) => { triggerHaptic('tap'); setChoice(a.id); setOpened(true); setActionError('') }
  const toggle = (a: Asset) => {
    triggerHaptic('toggle')
    setPicked(ids => {
      if (ids.includes(a.id)) { setActionError(''); return ids.filter(id => id !== a.id) }
      if (ids.length >= MAX_PICK) { setActionError('单次最多选择 ' + MAX_PICK + ' 份素材加入项目。'); return ids }
      setActionError('')
      return [...ids, a.id]
    })
  }
  const pickedAssets = (assets || []).filter(a => picked.includes(a.id))
  const stopSelecting = () => { setSelecting(false); setPicked([]); setActionError('') }
  async function remove(a: Asset) {
    if (!await askConfirm({ title: '删除这份素材？', message: '「' + a.originalName + '」会被删除。已使用这份素材的项目可能需要重新选择素材。', confirmLabel: '删除素材' })) return
    try { await api.deleteAsset(a.id); setPicked(ids => ids.filter(id => id !== a.id)); setOpened(false); setChoice(''); setActionError(''); await reload() }
    catch (e) { setActionError((e as Error).message) }
  }
  const metaText = assets ? `${assets.length} 份素材 · ${photoCount} 张照片 / ${assets.length - photoCount} 段视频` : undefined
  return <div className="media-dashboard asset-dashboard">
    <Lead title="素材库" shape="sunny" icon={<Icon name="aperture" size={22} />} meta={metaText}>
      <Pills label="筛选素材" items={types} value={filter} change={setFilter} />
    </Lead>
    <div className="library-strip">
      <div className="library-upload-bar"><UploadZone onDone={() => { void reload() }} /></div>
      <div className="library-quick frost-pane">
        {selected ? <div className="library-quick-preview">
          <button type="button" className="library-quick-thumb" onClick={() => show(selected)} aria-label={'预览 ' + selected.originalName}>
            <img src={fileUrl(previewPath(selected))} alt="" loading="eager" decoding="async" />
          </button>
          <div className="media-copy">
            <h2><button type="button" className="library-quick-title" onClick={() => show(selected)}>{titleFor(selected)}</button></h2>
            <small>{briefName(selected)} · {selected.width} × {selected.height}</small>
          </div>
        </div> : <div className="library-quick-empty">
          {!assets && !error ? <><ExpressiveLoader size={24} /><span>正在读取素材…</span></> : <span>{assets ? '暂无匹配素材' : '素材没有读取成功'}</span>}
        </div>}
        <button type="button" className="btn primary compose-tile" disabled={!selected} onClick={() => { triggerHaptic('tap'); pickedAssets.length ? setTransfer(pickedAssets) : selected && setTransfer([selected]) }}>
          <Icon name="film" size={17} /><span>{pickedAssets.length ? '加入项目 · ' + pickedAssets.length + ' 份' : '加入项目'}</span><Icon name="arrowUpRight" size={15} />
        </button>
      </div>
    </div>
    {(error || actionError) && <p className="error" role="alert">{error || actionError}
      {error && <> <button type="button" className="btn small" onClick={() => void reload()}>重新读取</button></>}</p>}
    <section className="collection frost-pane" aria-labelledby="library-collection">
      <header className="collection-head">
        <div><h2 id="library-collection">素材目录</h2><span className="collection-count">{visible.length}</span></div>
        <div className="collection-tools">
          <label className="collection-search"><Icon name="search" size={16} /><input type="search" aria-label="搜索素材" placeholder="搜索素材" value={query} onChange={e => setQuery(e.target.value)} /></label>
          {(assets?.length ?? 0) > 0 && <button type="button" className="pill-action collection-select" aria-pressed={selecting} onClick={() => { triggerHaptic('toggle'); selecting ? stopSelecting() : setSelecting(true) }}>{selecting ? '完成' : '多选'}</button>}
        </div>
      </header>
      {selecting && <div className="selection-bar appear" role="status">
        <span>{picked.length ? '已选 ' + picked.length + ' / ' + MAX_PICK + ' 份' : '点按素材进行选择'}</span>
        <button type="button" className="text-link" onClick={() => {
          const merged = [...new Set([...picked, ...visible.map(a => a.id)])]
          if (merged.length > MAX_PICK) setActionError('单次最多选择 ' + MAX_PICK + ' 份素材，已自动截取前 ' + MAX_PICK + ' 份。')
          else setActionError('')
          setPicked(merged.slice(0, MAX_PICK))
        }}>全选当前 {visible.length} 份</button>
        {picked.length > 0 && <button type="button" className="text-link" onClick={() => setPicked([])}>清空</button>}
        <button type="button" className="btn primary small" disabled={!picked.length} onClick={() => setTransfer(pickedAssets)}>加入项目</button>
      </div>}
      {photos.length > 0 ? <MasonryPhotoAlbum photos={photos} spacing={width => width < 460 ? 8 : 12} columns={width => width < 460 ? 2 : width < 850 ? 3 : 4}
        onClick={({ photo }) => selecting ? toggle(photo.asset) : show(photo.asset)}
        componentsProps={{ button: ({ photo }) => selecting ? { 'aria-label': '选择 ' + photo.asset.originalName, 'aria-pressed': picked.includes(photo.asset.id) } : { 'aria-label': '查看 ' + photo.asset.originalName }, image: ({ index }) => ({ loading: index === 0 ? 'eager' : 'lazy', decoding: 'async' }) }}
        render={{ extras: (_props, { photo }) => <>{selecting && <span className="tile-check appear" aria-hidden="true">{picked.includes(photo.asset.id) ? <Icon name="check" size={14} /> : null}</span>}
          <span className="tile-caption">{photo.asset.kind === 'image' ? <Icon name="assets" size={13} /> : <Icon name="video" size={13} />}<span>{photo.asset.originalName}</span><small>{when.format(new Date(photo.asset.createdAt))}</small></span></> }} /> :
        assets && <div className="work-empty">
          <ShapeEmblem variant="arch" tone="secondary"><Icon name="assets" size={20} /></ShapeEmblem>
          <p>{assets.length ? '没有符合当前条件的素材。' : '从上方导入第一张照片或视频，随后可直接用于短片创作。'}</p>
          {assets.length > 0 && <button type="button" className="btn small" onClick={() => { setFilter('全部'); setQuery('') }}>清除筛选</button>}
        </div>}
    </section>
    {transfer && <LibraryToProject key={transfer.map(a => a.id).join()} assets={transfer} onClose={copied => { setTransfer(undefined); if (copied) stopSelecting() }} />}
    {opened && selected && <AssetViewer asset={selected} items={visible} error={actionError} onPick={a => { setChoice(a.id); setActionError('') }} onClose={() => setOpened(false)} onDelete={remove} onChooseProject={a => { setOpened(false); setTransfer([a]) }} />}
  </div>
}
