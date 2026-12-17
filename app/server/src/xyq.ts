// 小云雀接入：通过官方命令行工具 pippit-tool-cli 调用（登录凭据用 Access Key）。

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { spawn } from 'node:child_process'
import { isOffline } from './workAssistant.js'
import { xyqAccessKey } from './config.js'

function cliPath(): string {
  if (process.env.XYQ_CLI) return process.env.XYQ_CLI
  const candidates = [
    join(homedir(), '.nvm/versions/node', process.version, 'bin/pippit-tool-cli'),
    '/opt/homebrew/bin/pippit-tool-cli',
    '/usr/local/bin/pippit-tool-cli',
  ]
  return candidates.find((c) => existsSync(c)) ?? 'pippit-tool-cli'
}

function cliEnvironment() {
  const env: NodeJS.ProcessEnv = { XYQ_ACCESS_KEY: xyqAccessKey() }
  const names = ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TMP', 'TEMP', 'TMPDIR', 'LANG', 'LC_ALL']
  for (const name of names) {
    if (process.env[name] !== undefined) env[name] = process.env[name]
  }
  return env
}

async function cli(args: string[], timeoutMs = 10 * 60_000): Promise<{ stdout: string; stderr: string; timedOut: boolean; failedToStart?: boolean }> {
  let child
  try {
    child = spawn(cliPath(), args, {
      env: cliEnvironment(),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch {
    return { stdout: '', stderr: '', timedOut: false, failedToStart: true }
  }
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
      // Subprocesses must not keep the timed-out command's output pipes open.
      child.stdout.destroy()
      child.stderr.destroy()
    }, timeoutMs)
    child.on('error', () => {
      clearTimeout(timer)
      // Node leaves pid unset when the OS did not launch the executable (e.g. ENOENT/EACCES).
      resolve({ stdout, stderr, timedOut, failedToStart: child.pid === undefined })
    })
    child.on('close', () => {
      clearTimeout(timer)
      resolve({ stdout, stderr, timedOut })
    })
  })
}

/** 从命令输出里找最后一个 JSON 对象 */
function lastJson(text: string): any | undefined {
  const lines = text.trim().split('\n').reverse()
  for (const l of lines) {
    const s = l.trim()
    if (s.startsWith('{')) {
      try {
        return JSON.parse(s)
      } catch {
        /* 继续找 */
      }
    }
  }
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function providerId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  return typeof value === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,255}$/.test(value) ? value : undefined
}

export async function status(timeoutMs = 30_000): Promise<{ loggedIn: boolean }> {
  if (isOffline()) return { loggedIn: false }
  const r = await cli(['status'], timeoutMs)
  const j = lastJson(r.stdout)
  return { loggedIn: Boolean(j?.logged_in) }
}

export async function balance(timeoutMs = 30_000): Promise<number | undefined> {
  if (isOffline()) return undefined
  const r = await cli(['get-credit-balance'], timeoutMs)
  const j = lastJson(r.stdout)
  const n = Number(j?.total_remain_amount)
  return Number.isFinite(n) ? n : undefined
}

export interface SubmitVideo {
  model: string
  prompt: string
  images: string[]
  duration: number
  ratio: string
  resolution: string
  /** true = 第一张图当作视频第一帧（首尾帧模式） */
  firstFrame?: boolean
  lastFrame?: string
}

export class NotSubmittedError extends Error {}
export class UncertainSubmitError extends Error {}

/**
 * 提交一个生视频任务。
 * - 成功：返回 thread/run ID
 * - NotSubmittedError：明确没有提交（例如素材上传失败），可以安全重试
 * - UncertainSubmitError：不确定有没有提交成功 —— 不能自动重试，以免重复扣费
 */
export async function submitVideo(o: SubmitVideo): Promise<{ threadId: string; runId: string }> {
  // Seedance 2.0 系列的每种模式都要求传画面比例；首帧图已经提前裁成同样比例
  if (isOffline()) throw new NotSubmittedError('离线模式已关闭视频供应商')
  const args = [
    'generate-video', '--model', o.model, '--prompt', o.prompt, '--duration', String(o.duration),
    '--resolution', o.resolution, '--ratio', o.ratio,
  ]
  if (o.firstFrame) {
    args.push('--generate-type', '1')
  } else if (o.images.length) {
    args.push('--task-type', 'reference')
  }
  for (const image of o.images) args.push('--image', image)
  if (o.firstFrame && o.lastFrame) args.push('--image', o.lastFrame)

  // 调大超时时间，确保复杂生成任务有足够时间
  const r = await cli(args, 20 * 60_000)
  if (r.failedToStart) throw new NotSubmittedError('视频提交工具未能启动。')
  const j = lastJson(r.stdout)
  const threadId = providerId(j?.thread_id)
  const runId = providerId(j?.run_id)
  if (threadId && runId) return { threadId, runId }
  if (r.timedOut) throw new UncertainSubmitError('提交请求超时，任务状态不确定，请在供应商后台核实记录。')
  const text = `${r.stdout}\n${r.stderr}`
  if (/未提交生成|参考素材上传失败/.test(text)) throw new NotSubmittedError('供应商未提交任务。')
  // 服务器明确拒绝（参数、权限、积分等），任务没有创建，也不会扣费；重试也没用
  if (/请求返回失败: ret=\d+/.test(text)) throw new RejectedError('供应商拒绝了本次请求。')
  
  // 优化错误提示，引导用户核对供应商记录
  throw new UncertainSubmitError('供应商服务器无明确响应，未能确认是否受理。')
}

/**
 * 提交一个视频擦字幕任务（用于清除模型擅自生成的画内文字，不重拍画面）。
 * 与 submitVideo 遵循相同的安全边界：不确定是否受理绝不自动重试。
 */
export async function eraseSubtitle(videoPath: string): Promise<{ threadId: string; runId: string }> {
  if (isOffline()) throw new NotSubmittedError('离线模式已关闭视频供应商')
  const r = await cli(['erase-video-subtitle', '--video', videoPath], 15 * 60_000)
  if (r.failedToStart) throw new NotSubmittedError('视频处理工具未能启动。')
  const j = lastJson(r.stdout)
  const threadId = providerId(j?.thread_id)
  const runId = providerId(j?.run_id)
  if (threadId && runId) return { threadId, runId }
  if (r.timedOut) throw new UncertainSubmitError('擦字幕提交超时，任务状态不确定，请在供应商后台核实记录。')
  const text = `${r.stdout}\n${r.stderr}`
  if (/未提交|上传失败/.test(text)) throw new NotSubmittedError('供应商未提交擦字幕任务。')
  if (/请求返回失败: ret=\d+/.test(text)) throw new RejectedError('供应商拒绝了本次擦字幕请求。')
  throw new UncertainSubmitError('供应商服务器无明确响应，未能确认擦字幕是否受理。')
}

export class RejectedError extends Error {}

export interface QueryResult {
  status: 'running' | 'succeeded' | 'failed' | 'canceled' | 'input_required' | 'interrupted' | 'unknown'
  error?: string
  videos: string[]
}

const queryStates: readonly QueryResult['status'][] = ['running', 'succeeded', 'failed', 'canceled', 'input_required', 'interrupted', 'unknown']

export async function query(threadId: string, runId: string, downloadDir: string, timeoutMs = 10 * 60_000): Promise<QueryResult> {
  if (isOffline()) throw new Error('离线模式已关闭视频供应商')
  const r = await cli(['query-result', '--thread-id', threadId, '--run-id', runId, '--download-dir', downloadDir], timeoutMs)
  const j = lastJson(r.stdout)
  if (!j) return { status: 'unknown', error: '暂时无法读取供应商进度。', videos: [] }
  if ((j.thread_id != null && providerId(j.thread_id) !== threadId) ||
      (j.run_id != null && providerId(j.run_id) !== runId))
    return { status: 'unknown', error: '回包与已确认的任务不一致，请核对原回执。', videos: [] }
  const videos: string[] = []
  for (const item of Array.isArray(j.videos) ? j.videos : []) {
    const path = item?.output_path
    if (typeof path !== 'string' || !path || /[\x00-\x1f?#]|^[\w+.-]+:\/\//.test(path)) continue
    const output = resolve(downloadDir, path)
    const local = relative(downloadDir, output)
    if (local && local !== '..' && !local.startsWith('..' + sep) && !isAbsolute(local)) videos.push(output)
  }
  return {
    status: queryStates.includes(j.status) ? j.status : 'unknown',
    error: j.error_message ? '供应商未能完成本次处理。' : undefined,
    videos,
  }
}
