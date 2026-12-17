import { useEffect, useId, useRef, useState } from 'react'
import { fileUrl, previewPath, type Asset } from '../api'
import { triggerHaptic } from '../haptics'
import { Icon } from '../home/Icon'
import { useOcean } from '../home/OceanEnvironment'
import { afterExit } from '../transitions'

export default function AssetViewer({ asset, items, error, onPick, onClose, onDelete, onChooseProject }: { asset: Asset; items: Asset[]; error: string; onPick: (a: Asset) => void; onClose: () => void; onDelete: (a: Asset) => Promise<void>; onChooseProject: (a: Asset) => void }) {
  const { setInspecting } = useOcean()
  const dialog = useRef<HTMLDialogElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const pressedOutside = useRef(false)
  const titleId = useId()
  const [failedAsset, setFailedAsset] = useState('')
  const mediaFailed = failedAsset === asset.id
  const showError = () => setFailedAsset(asset.id)
  function outside(x: number, y: number, el: HTMLDialogElement) {
    const { left, right, top, bottom } = el.getBoundingClientRect()
    return x < left || x > right || y < top || y > bottom
  }
  const index = items.findIndex(a => a.id === asset.id)
  const move = (delta: number) => {
    if (items.length > 1) {
      triggerHaptic('tap')
      setFailedAsset('')
      onPick(items[(index + delta + items.length) % items.length])
    }
  }
  useEffect(() => {
    const el = dialog.current!
    el.setAttribute('closedby', 'any')
    closeButton.current?.setAttribute('autofocus', '')
    el.showModal()
    setInspecting(true)
    return () => { setInspecting(false); if (el.open) el.close() }
  }, [setInspecting])
  return <dialog ref={dialog} className="asset-dialog" aria-labelledby={titleId} onClose={e => { if (!e.currentTarget.open) afterExit(e.currentTarget, onClose) }}
    onKeyDown={e => { if (e.target instanceof HTMLVideoElement || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || items.length < 2) return; if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); move(e.key === 'ArrowRight' ? 1 : -1) } }}
    onPointerDown={e => { if (!('closedBy' in HTMLDialogElement.prototype)) pressedOutside.current = outside(e.clientX, e.clientY, e.currentTarget) }}
    onPointerCancel={() => { pressedOutside.current = false }}
    onPointerUp={e => { if (pressedOutside.current && outside(e.clientX, e.clientY, e.currentTarget)) e.currentTarget.close(); pressedOutside.current = false }}>
    <div className="viewer-media">
      <div className="viewer-stage">
        {asset.kind === 'video' ? <video key={asset.id} onError={showError} className={mediaFailed ? 'unavailable' : undefined} controls playsInline preload="metadata" src={fileUrl(asset.file)} poster={fileUrl(previewPath(asset))} aria-label={asset.originalName} /> :
          <img key={asset.id} onError={showError} className={mediaFailed ? 'unavailable' : undefined} src={fileUrl(asset.file)} alt={asset.analysis?.description || asset.originalName} />}
        {mediaFailed && <p className="viewer-unavailable" role="status">无法读取此素材。可以打开原文件重试。</p>}
        <button ref={closeButton} type="button" className="viewer-close round-control" aria-label="关闭素材预览" onClick={() => dialog.current?.close()}><Icon name="close" size={18} /></button>
      </div>
      {items.length > 1 && <div className="viewer-step">
        <button type="button" aria-label="上一份素材" onClick={() => move(-1)}><Icon name="chevronLeft" size={18} /></button>
        <span role="status" aria-label="素材位置">{index + 1} / {items.length}</span>
        <button type="button" aria-label="下一份素材" onClick={() => move(1)}><Icon name="chevronRight" size={18} /></button>
      </div>}
    </div>
    <div className="viewer-caption">
      <div><p>{asset.kind === 'image' ? '照片' : '视频'} · {asset.width} × {asset.height}</p><h2 id={titleId}>{asset.originalName}</h2></div>
      <div className="viewer-actions">
        <button type="button" className="pill-action" onClick={() => onChooseProject(asset)}><Icon name="film" size={17} />加入项目</button>
        {!(typeof window !== 'undefined' && 'StudioShell' in window) && <a className="round-control" href={fileUrl(asset.file)} target="_blank" rel="noreferrer" aria-label="打开原文件" title="打开原文件"><Icon name="external" size={17} /></a>}
        <button type="button" className="round-control is-danger" aria-label="删除这份素材" title="删除素材" onClick={() => void onDelete(asset)}><Icon name="trash" size={17} /></button>
      </div>
    </div>
    {error && <p className="error" role="alert">{error}</p>}
  </dialog>
}
