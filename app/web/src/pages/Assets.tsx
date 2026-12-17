import { useCallback, useEffect, useRef, useState } from 'react'
import { api, AuthError, upload, type Asset } from '../api'
import { triggerHaptic } from '../haptics'
import { Icon } from '../home/Icon'
import { ShapeEmblem, WavyProgress } from '../shared/ExpressiveShapes'
import { uploadInBatches } from '../uploads'
import { musicUploadLimits } from '../../../shared/uploadLimits'

export function useAssets() {
  const [assets, setAssets] = useState<Asset[]>()
  const [error, setError] = useState('')
  const reload = useCallback(async () => {
    try { setAssets(await api.assets()); setError('') }
    catch (e) { setError((e as Error).message) }
  }, [])
  useEffect(() => { void reload() }, [reload])
  return { assets, error, reload }
}

type UploadResult = string | { name: string; ok: boolean; error?: string; id?: string }

export function UploadZone({ onDone, music = false }: { onDone: (ids: string[]) => void; music?: boolean }) {
  const input = useRef<HTMLInputElement>(null)
  const uploading = useRef(false)
  const [over, setOver] = useState(false)
  const [pct, setPct] = useState<number>()
  const [msg, setMsg] = useState('')
  const [pending, setPending] = useState('')
  const send = async (files: File[]) => {
    if (!files.length || uploading.current) return
    uploading.current = true
    triggerHaptic('tap')
    setMsg('')
    setPct(0)
    setPending(files.length === 1 ? files[0].name : files.length + ' 份文件 · ' + files[0].name)
    try {
      const imported = await uploadInBatches(files, async (batch, index, count) => {
        const results: UploadResult[] = await upload(music ? '/api/music' : '/api/assets', batch,
          n => setPct(Math.round((index + n / 100) / count * 100))).catch(e => {
          if (e instanceof AuthError) throw new Error('请刷新页面后重新登录。')
          throw e
        })
        const ids: string[] = [], failed: string[] = []
        for (const item of results) {
          if (typeof item === 'string') ids.push(item)
          else if (item.ok && item.id) ids.push(item.id)
          else failed.push(item.name + ' · ' + (item.error || '导入失败'))
        }
        if (music && results.length < batch.length) failed.push('部分文件格式不支持')
        return { assets: ids, errors: failed }
      }, music ? musicUploadLimits : undefined)
      setMsg(imported.summary)
      triggerHaptic('confirm')
      onDone(imported.assets)
    } finally { uploading.current = false; setPct(undefined); setPending('') }
  }
  return <div className="upload-wrap">
    <div className={'drop' + (over ? ' over' : '')} onDragOver={e => { e.preventDefault(); setOver(true) }} onDragLeave={() => setOver(false)}
      onDrop={e => { e.preventDefault(); setOver(false); void send(Array.from(e.dataTransfer.files)) }}>
      <ShapeEmblem variant="clover" className="upload-symbol"><Icon name="upload" size={20} /></ShapeEmblem>
      <div className="drop-copy">
        <strong>{music ? '导入背景音乐' : '导入拍摄素材'}</strong>
        <span>{music ? `MP3、WAV、M4A 或 AAC 音频，每份最多 ${musicUploadLimits.fileSize / (1024 * 1024)} MiB` : '照片、视频与 iPhone HEIC 照片'}</span>
      </div>
      <button type="button" className="btn" disabled={pct !== undefined} onClick={() => input.current?.click()}>{pct !== undefined ? '导入中…' : '选择文件'} <Icon name="plus" size={16} /></button>
      <input type="file" ref={input} hidden multiple accept={music ? '.mp3,.wav,.m4a,.aac' : 'image/*,video/*,.heic,.heif'} onChange={e => { const files = Array.from(e.target.files ?? []); e.target.value = ''; void send(files) }} />
    </div>
    {pct !== undefined && <div className="upload-progress"><span className="upload-name" title={pending}>{pending}</span><WavyProgress value={pct} label="上传进度" /><span>{pct === 100 ? '正在处理…' : '上传中 ' + pct + '%'}</span></div>}
    <div className={'feedback' + (msg ? '' : ' sr-only')} role="status" aria-atomic="true">{msg || (pct !== undefined ? '正在导入 ' + pending : '')}</div>
  </div>
}
