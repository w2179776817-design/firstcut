import type { Shot, XyqJob } from './types.js'

export function providerReceipt(job?: XyqJob): XyqJob | undefined {
  if (job && [job.threadId, job.runId].every(id =>
    typeof id === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,255}$/.test(id))) return job
}

function wasNotSubmitted(error?: string) {
  // Older records used a generic “no charge” label even after ambiguous errors.
  return typeof error === 'string' && (error.startsWith('小云雀拒绝了这次请求（没有生成，也没有扣费）：') ||
    error === '提交失败（没有扣费）：供应商未提交任务。' ||
    error === '提交失败（没有扣费）：args is not defined')
}

/** Internal classification also covers interrupted jobs that still appear active on disk. */
export function shotRecovery(shot: Shot): 'query' | 'verify' | undefined {
  if (typeof shot.kind !== 'string' || !shot.kind.startsWith('ai_') ||
      shot.status === 'done' || shot.providerState === 'terminal') return
  if (shot.job) return providerReceipt(shot.job) ? 'query' : 'verify'
  if (shot.providerState === 'not_submitted') return
  if (shot.providerState || shot.status === 'running' || shot.status === 'submitting' ||
    (shot.status === 'failed' && !wasNotSubmitted(shot.error))) return 'verify'
}
