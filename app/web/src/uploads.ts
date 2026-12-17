import { assetUploadLimits } from '../../shared/uploadLimits'

interface UploadResult<T> { assets: T[]; errors?: string[] }

export async function uploadInBatches<T>(
  files: File[],
  send: (batch: File[], index: number, count: number) => Promise<UploadResult<T>>,
  limits = assetUploadLimits,
  signal?: AbortSignal,
) {
  const batches: File[][] = []
  const errors: string[] = []
  let batch: File[] = [], bytes = 0
  for (const file of files) {
    if (file.size > limits.fileSize) {
      errors.push(file.name + ' · 每份最多 ' + limits.fileSize / (1024 * 1024) + ' MiB')
      continue
    }
    if (batch.length && (batch.length === limits.files || bytes + file.size > limits.batchSize)) {
      batches.push(batch)
      batch = []
      bytes = 0
    }
    batch.push(file)
    bytes += file.size
  }
  if (batch.length) batches.push(batch)

  const assets: T[] = []
  for (const [index, group] of batches.entries()) {
    if (signal?.aborted) break
    try {
      const result = await send(group, index, batches.length)
      assets.push(...result.assets)
      if (result.errors) errors.push(...result.errors)
    } catch (error) {
      // A lost response may follow a successful server commit. Do not replay this group.
      if (signal?.aborted) break
      errors.push(group.map(file => file.name).join('、') + ' · ' + (error instanceof Error ? error.message : '未收到上传回执'))
    }
  }
  const remaining = files.length - assets.length
  const summary = (signal?.aborted ? '已取消上传。' : '') + '已导入 ' + assets.length + ' 份。' +
    (remaining ? '有 ' + remaining + ' 份未确认导入。请核对素材后再重试。' : '') + errors.join('；')
  return { assets, summary }
}

export function uploadOwnerFiles<T>(files: File[], post: (form: FormData) => Promise<{assets: T[]}>) {
  return uploadInBatches(files, batch => {
    const form = new FormData()
    for (const file of batch) form.append('file', file, file.name)
    return post(form)
  })
}
