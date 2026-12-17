import { useCallback, useRef, useState } from 'react'
import { upload } from '../api'
import { uploadInBatches } from '../uploads'
import type { ProjectMedia } from '../pages/projectData'
import { WavyProgress } from './ExpressiveShapes'
import './shared.css'

export type UploadProgressState = { label: string; pct: number }

/** Keep acknowledged files across batches, including when the user cancels a later request. */
export function useUpload() {
  const [progress, setProgress] = useState<UploadProgressState>()
  const controller = useRef<AbortController | undefined>(undefined)
  const run = useCallback(async (url: string, files: File[]) => {
    const job = new AbortController()
    controller.current = job
    const label = files.length === 1 ? files[0].name : files.length + ' 份文件 · ' + files[0].name
    setProgress({ label, pct: 0 })
    try {
      return await uploadInBatches<ProjectMedia>(files, (batch, index, count) => {
        const batchLabel = count > 1 ? `${label}（第 ${index + 1}/${count} 批）` : label
        const progress = (percent: number) => setProgress({
          label: batchLabel, pct: Math.round((index * 100 + percent) / count),
        })
        progress(0)
        return upload(url, batch, progress, { field: 'file', signal: job.signal })
      }, undefined, job.signal)
    } finally {
      if (controller.current === job) { controller.current = undefined; setProgress(undefined) }
    }
  }, [])
  const cancel = useCallback(() => controller.current?.abort(), [])
  return { progress, run, cancel }
}

/** Shown while bytes are still leaving the device; the server's own processing follows at 100%. */
export function UploadProgress({ progress, onCancel }: { progress?: UploadProgressState; onCancel: () => void }) {
  if (!progress) return null
  const sending = progress.pct < 100
  return <div className="upload-progress shared-upload">
    <span className="upload-name" title={progress.label}>{progress.label}</span>
    <WavyProgress value={progress.pct} label="上传进度" />
    <span className="upload-pct">{sending ? progress.pct + '%' : '正在处理…'}</span>
    {sending && <button type="button" className="upload-cancel" onClick={onCancel}>取消上传</button>}
  </div>
}
