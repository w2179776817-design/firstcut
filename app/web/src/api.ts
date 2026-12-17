import type { Asset, Brief, EndCard, Project, Shot as StoredShot } from '../../server/src/types'
import type { RevisionPlan } from '../../server/src/revisionTypes'
export type { RevisionPlan, RevisionChange } from '../../server/src/revisionTypes'

export type { Asset, Brief, Project }
export type { Concept, MontageBlock, CoverageReport, Stage, ShotKind, EndCard } from '../../server/src/types'
export type Shot = StoredShot & { recovery?: 'query' | 'verify' }

export interface ProjectView extends Project {
  storyboardApprovalToken?: string
  storyboard?: Omit<NonNullable<Project['storyboard']>, 'shots'> & { shots: Shot[] }
  revision?: NonNullable<Project['revision']> & { recovery?: 'resume' | 'verify'; blocksEdits?: boolean }
  delivery?: { ready: boolean; canRepairLocal: boolean; published: boolean; problem?: string }
  estimate?: { totalSeconds: number; aiSeconds: number; credits: number; shotCredits: Record<string, number> }
}

export interface Health {
  passwordProtected: boolean
  xyqLoggedIn: boolean
  balance?: number
  llm: boolean
  imageGen: boolean
  offline: boolean
  creditsPerSecond: number
  videoModel: string
  languageModel: string
}

export const missingLanguageMessage = '语言服务尚未配置，请稍后再试'
export const languageUnavailable = (health?:Health) => !!health && !health.offline && !health.llm

export interface TemplateInfo {
  id: string
  name: string
  description: string
  examples: string[]
  defaultDuration: number
}

export interface Music {
  id: string
  name: string
  size: number
}

export class AuthError extends Error {}
export class EditConflictError extends Error {
  constructor(message: string, readonly project: ProjectView) { super(message) }
}
/** The browser cannot confirm the result. A write may already have reached the studio. */
export class NetworkError extends Error {}

type ShotEdit = Partial<Pick<Shot, 'description'|'prompt'|'duration'|'caption'|'endFrameAssetId'>>
type EndCardEdit = Partial<Pick<EndCard, 'enabled'|'slogan'|'brand'|'subline'>>

/** Window events for the app shell. They carry no request data. */
export const connectionLost = 'studio-connection-lost'
export const authRequired = 'studio-auth-required'

export const networkMessage = '无法连接工作室，请检查网络后重试。'

/** A readable message for a failed response that carried no message of its own. */
export function failureMessage(status: number) {
  if (status === 413) return '文件太大，没有上传。'
  if (status === 429) return '操作太频繁，请稍后再试。'
  if (status >= 500) return `工作室服务暂时不可用，请稍后重试。（${status}）`
  return `请求没有完成，请重试。（${status}）`
}

function messageOf(data: unknown) {
  const body = data as { error?: unknown; message?: unknown } | null
  return typeof body?.error === 'string' && body.error ? body.error : typeof body?.message === 'string' ? body.message : ''
}

type RequestOptions = {
  signal?: AbortSignal
  /** The login form handles its own 401 instead of asking the shell to show the login screen. */
  login?: boolean
}

/** The one place that talks JSON to the studio: every failure becomes a readable Chinese message. */
export async function req<T>(method: string, url: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  if (options.signal?.aborted) cancel()
  else options.signal?.addEventListener('abort', cancel, { once: true })
  const multipart = body instanceof FormData
  // JSON responses include the director's 90-second model call. Upload duration depends on bandwidth.
  const timer = multipart ? undefined : setTimeout(cancel, method === 'GET' ? 30_000 : 180_000)
  let res: Response
  let data
  try {
    res = await fetch(url, {
      method,
      cache: 'no-store',
      credentials: 'same-origin',
      signal: controller.signal,
      headers: multipart || body === undefined ? undefined : { 'content-type': 'application/json' },
      body: multipart ? body : body === undefined ? undefined : JSON.stringify(body),
    })
    data = await res.json().catch(error => {
      if (controller.signal.aborted) throw error
      return undefined
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
    window.dispatchEvent(new Event(connectionLost))
    if (method !== 'GET' && !options.login) throw new NetworkError('未收到完整操作回执，请先刷新核对结果。')
    throw new NetworkError(controller.signal.aborted ? '工作室响应超时，请重新读取。' : networkMessage)
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', cancel)
  }
  if (res.status === 401) {
    if (!options.login) window.dispatchEvent(new Event(authRequired))
    throw new AuthError(messageOf(data) || '请先输入密码')
  }
  if (res.status === 409 && data?.code === 'edit_conflict') throw new EditConflictError(data.error, data.project)
  if (!res.ok) throw new Error(messageOf(data) || failureMessage(res.status))
  if (data === undefined || data === null) throw new NetworkError(method === 'GET' || options.login
    ? '工作室返回的资料不完整，请重新读取。' : '未收到完整操作回执，请先刷新核对结果。')
  return data as T
}

/** The studio stopped sending before the last line: the step may still finish on the studio. */
class Interrupted extends Error {}

/**
 * A long request that reports its steps as it goes: the studio sends one JSON line per step
 * ({"progress":{"label":…}}), keep-alive lines while a step runs, and finally {"result":…} or {"error":…}.
 * A studio that answers with plain JSON (an early refusal, the offline rehearsal) is read like `req`.
 */
export async function reqProgress<T>(url: string, body: unknown, onProgress: (label: string) => void): Promise<T> {
  const controller = new AbortController()
  // The director may think for minutes, but the studio writes at least every 15 seconds; a longer silence is a lost line.
  let timer = setTimeout(() => controller.abort(), 90_000)
  const alive = () => { clearTimeout(timer); timer = setTimeout(() => controller.abort(), 90_000) }
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST', cache: 'no-store', credentials: 'same-origin', signal: controller.signal,
      headers: { 'content-type': 'application/json', accept: 'application/x-ndjson, application/json' },
      body: JSON.stringify(body),
    })
  } catch {
    clearTimeout(timer)
    window.dispatchEvent(new Event(connectionLost))
    throw new NetworkError(controller.signal.aborted ? '工作室响应超时，请重新发送。' : networkMessage)
  }
  if (!(res.headers.get('content-type') ?? '').includes('application/x-ndjson') || !res.body) {
    const data = await res.json().catch(() => undefined)
    clearTimeout(timer)
    if (res.status === 401) { window.dispatchEvent(new Event(authRequired)); throw new AuthError(messageOf(data) || '请先输入密码') }
    if (!res.ok) throw new Error(messageOf(data) || failureMessage(res.status))
    if (data === undefined || data === null) throw new NetworkError('工作室返回的资料不完整，请重新发送。')
    return data as T
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>
      try { chunk = await reader.read() } catch { throw new Interrupted() }
      if (chunk.done) break
      alive()
      buffer += decoder.decode(chunk.value, { stream: true })
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const raw = buffer.slice(0, end).trim()
        buffer = buffer.slice(end + 1)
        if (!raw) continue
        let line: { progress?: { label?: unknown }; result?: unknown; error?: unknown }
        try { line = JSON.parse(raw) } catch { continue }
        if (line.result !== undefined) return line.result as T
        if (typeof line.error === 'string') throw new Error(line.error || '请求没有完成，请重试。')
        if (typeof line.progress?.label === 'string') onProgress(line.progress.label)
      }
    }
    throw new Interrupted()
  } catch (error) {
    if (!(error instanceof Interrupted)) throw error
    window.dispatchEvent(new Event(connectionLost))
    throw new NetworkError(controller.signal.aborted ? '导演太久没有回音，请重新发送。' : '导演的回复没有完整送达，请重新发送。')
  } finally {
    clearTimeout(timer)
    reader.cancel().catch(() => {})
  }
}

/** Every legacy production request is bound to the owning project selected in the UI. */
export function productionApi(ownerProjectId?: string) {
  const endpoint = (id:string, suffix='', query=new URLSearchParams()) => {
    if (ownerProjectId) query.set('ownerProjectId', ownerProjectId)
    return '/api/projects/' + encodeURIComponent(id) + suffix + (query.size ? '?' + query.toString() : '')
  }
  const post = (id:string, suffix:string, body:Record<string,unknown>={}) =>
    req<ProjectView>('POST', endpoint(id,suffix), {...body, confirmed:Boolean(ownerProjectId)})
  return {
    project: (id:string, signal?:AbortSignal) => req<ProjectView>('GET', endpoint(id), undefined, { signal }),
    projectAssets: (id:string) => req<Asset[]>('GET', endpoint(id,'/assets')),
    projectFile: (id:string, path?:string) => path ? endpoint(id,'/file',new URLSearchParams({path})) : '',
    jianyingDraft: (id:string) => endpoint(id, '/export/jianying'),
    deleteProject: (id:string) => req('DELETE', endpoint(id)),
    previewRevision: (id:string, text:string) => req<RevisionPlan>('POST', endpoint(id,'/revisions/preview'), {text}),
    confirmRevision: (id:string, planId:string) => post(id,'/revisions/confirm',{planId}),
    recoverRevision: (id:string, revisionId:string) => post(id,'/revisions/'+encodeURIComponent(revisionId)+'/recover'),
    chooseConcept: (id:string, conceptId:string) => post(id,'/concept',{conceptId}),
    approve: (id:string, storyboardApprovalToken:string) => post(id,'/approve',{storyboardApprovalToken}),
    redoStoryboard: (id:string) => post(id,'/redo-storyboard'),
    assemble: (id:string) => post(id,'/assemble'),
    repairLocal: (id:string) => post(id,'/repair-local'),
    retry: (id:string) => post(id,'/retry'),
    editShot: (id:string, shotId:string, patch:ShotEdit, expected:ShotEdit) =>
      req<ProjectView>('PATCH', endpoint(id,'/shots/'+encodeURIComponent(shotId)), {...patch, expected}),
    editEndCard: (id:string, patch:EndCardEdit, expected:EndCardEdit) =>
      req<ProjectView>('PATCH', endpoint(id,'/endcard'), {...patch, expected}),
    drawKeyframes: (id:string, shotIds?:string[]) => post(id,'/keyframes',{shotIds}),
    dropKeyframe: (id:string, shotId:string) => req<ProjectView>('DELETE', endpoint(id,'/shots/'+encodeURIComponent(shotId)+'/keyframe')),
    reroll: (id:string, shotId:string, prompt?:string) => post(id,'/shots/'+encodeURIComponent(shotId)+'/reroll',{prompt}),
    recoverShot: (id:string, shotId:string) => post(id,'/shots/'+encodeURIComponent(shotId)+'/recover'),
  }
}

export const api = {
  login: (password: string) => req('POST', '/api/login', { password }, { login: true }),
  logout: () => req('POST', '/api/logout'),
  health: () => req<Health>('GET', '/api/health'),
  templates: () => req<TemplateInfo[]>('GET', '/api/templates'),

  assets: () => req<Asset[]>('GET', '/api/assets'),
  deleteAsset: (id: string) => req('DELETE', `/api/assets/${id}`),
  music: () => req<Music[]>('GET', '/api/music'),
  deleteMusic: (id: string) => req('DELETE', `/api/music/${encodeURIComponent(id)}`),

}

type UploadOptions = {
  /** Workflow endpoints read every file from one field; the library and music endpoints number them. */
  field?: string
  signal?: AbortSignal
}

/** Upload with progress. Aborting rejects with an AbortError and leaves nothing half-imported on the server. */
export function upload(url: string, files: File[], onProgress: (pct: number) => void, options: UploadOptions = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const fd = new FormData()
    files.forEach((f, i) => fd.append(options.field ?? `file${i}`, f, f.name))
    const xhr = new XMLHttpRequest()
    if (options.signal?.aborted) return reject(new DOMException('已取消上传。', 'AbortError'))
    options.signal?.addEventListener('abort', () => xhr.abort(), { once: true })
    xhr.onabort = () => reject(new DOMException('已取消上传。', 'AbortError'))
    xhr.open('POST', url)
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100))
    xhr.onload = () => {
      let data: unknown = null
      try { data = JSON.parse(xhr.responseText) } catch { /* A proxy error page is not JSON. */ }
      if (xhr.status === 401) {
        window.dispatchEvent(new Event(authRequired))
        return reject(new AuthError(messageOf(data) || '请先输入密码'))
      }
      if (xhr.status < 300 && data !== null) return resolve(data)
      const body = data as { message?: unknown } | null
      const reason = xhr.status >= 400 && xhr.status < 500 && typeof body?.message === 'string' && body.message ? body.message : undefined
      reject(new Error(reason || messageOf(data) || (xhr.status < 300 ? '上传结果无法读取，请刷新后核对素材。' : failureMessage(xhr.status))))
    }
    xhr.onerror = () => {
      window.dispatchEvent(new Event(connectionLost))
      reject(new NetworkError('网络中断，上传没有完成。请检查网络后重试。'))
    }
    xhr.send(fd)
  })
}

export const fileUrl = (rel?: string) => (rel ? `/files/${rel.split('/').map(encodeURIComponent).join('/')}` : '')

/** 页面上显示素材缩略图用的路径：优先用更小的 WebP，旧素材退回 jpg */
export const previewPath = (a?: Pick<Asset, 'thumb' | 'preview'>) => a ? a.preview || a.thumb : undefined

export { req as request }
