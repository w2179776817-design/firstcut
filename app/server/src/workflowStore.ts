import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { DATA_DIR, dirs } from './config.js'
import { productionIdFor } from './projectProduction.js'
import { publicProductionStage } from './productionDelivery.js'
import { readProjectRecord } from './store.js'
import type { Asset, Brief, Project } from './types.js'

export type Scope = 'work' | 'projects'
export type AssetRow = { id: string; name: string; kind: 'image' | 'video'; mime: string; size: number }
export type ResolvedMedia = AssetRow & { path: string }
type Message = { id: string; role: 'user' | 'assistant'; text: string; assetIds: string[]; createdAt: string; draftExcerpt?: string; draftId?: string }
type Draft = { id: string; title: string; text: string; updatedAt: string }
export type ProductionOptions = Partial<Pick<Brief, 'templateId' | 'captions' | 'brand' | 'endLine' | 'brandDirection' | 'bgmId' | 'colorGrade' | 'transition' | 'exportQuality' | 'captionStyle' | 'safeZone'>>
export type Preview = ProductionOptions & { token: string; version: number; prompt: string; assetIds: string[]; ratio: string; duration: number; expiresAt: string; draftId?: string }
export const processEpoch = randomUUID()
type Run = ProductionOptions & { id: string; workerEpoch?: string; token: string; prompt: string; assetIds: string[]; ratio: string; duration: number; status: string; createdAt: string; detail?: string; productionProjectId?: string }
export type Container = {
  schema: 1; scope: Scope; id: string; title: string; createdAt: string; updatedAt: string; version: number
  trialGroup?: string; legacyProjectId?: string; legacyStage?: string; assets: AssetRow[]; messages: Message[]; drafts: Draft[]; runs: Run[]
  receipts: Record<string, string>; preview?: Preview
}

export function fail(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode })
}
export function key(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(value)) fail(400, '编号无效')
  return value
}
export function stringField(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(400, label + '为空或过长')
  return value.trim()
}
export function selection(value: unknown, max = 8): string[] {
  if (!Array.isArray(value) || value.length > max) fail(400, '所选内容数量无效')
  const ids = value.map(key)
  if (new Set(ids).size !== ids.length) fail(400, '所选内容重复')
  return ids
}

export const now = () => new Date().toISOString()
export const newId = (prefix: string) => prefix + '_' + randomUUID()
const base = resolve(DATA_DIR, 'workflow-v2')

// Scope directories live outside the legacy /files static mount.
export function privateDir(path: string): string {
  const root = resolve(DATA_DIR)
  const parts = relative(root, path).split(sep)
  if (parts.some(part => !part || part === '..')) fail(409, '存储目录异常')
  let current = root
  for (const part of parts) {
    current = join(current, part)
    if (!existsSync(current)) mkdirSync(current, { mode: 0o700 })
    if (!lstatSync(current).isDirectory()) fail(409, '存储目录异常')
  }
  return path
}
export const scopeDir = (scope: Scope) => privateDir(join(base, scope))
export const containerDir = (scope: Scope, id: string) => join(scopeDir(scope), key(id))
export const mediaDir = (scope: Scope, id: string) => privateDir(join(containerDir(scope, id), 'media'))
export const stageDir = () => privateDir(join(base, 'staging'))

// Existing files must be direct regular children of their expected physical directory.
export function directFile(folder: string, name: string): string {
  if (basename(name) !== name || name === '.' || name === '..') fail(404, '找不到文件')
  const file = join(folder, name)
  if (!existsSync(file) || !lstatSync(file).isFile()) fail(404, '找不到文件')
  const expected = join(realpathSync(DATA_DIR), resolve(file).slice(resolve(DATA_DIR).length + 1))
  if (realpathSync(file) !== expected) fail(404, '找不到文件')
  return file
}
function legacyProject(id: string): Project | undefined {
  const path = join(dirs.projects, key(id))
  if (!existsSync(join(path, 'project.json'))) return
  const project = readProjectRecord(directFile(path, 'project.json'))
  if (project.id === id && !project.productionScope) return project
}
export function libraryItem(id: string): Asset {
  const folder = join(dirs.assets, key(id))
  const asset = JSON.parse(readFileSync(directFile(folder, 'asset.json'), 'utf8')) as Asset
  if (asset.id !== id || (asset.kind !== 'video' && asset.kind !== 'image')) fail(404, '找不到库素材')
  return asset
}
function folders(path: string) {
  return readdirSync(path, { withFileTypes: true })
    .filter(d => d.isDirectory() && /^[A-Za-z0-9_-]{1,96}$/.test(d.name)).map(d => d.name)
}
export function listLibrary() {
  return folders(dirs.assets).filter(id => existsSync(join(dirs.assets, id, 'asset.json'))).map(id => {
    const a = libraryItem(id)
    // The library already keeps a small display image; pickers reuse it instead of the original file.
    const still = a.preview || a.thumb
    return { id, name: a.originalName, kind: a.kind, createdAt: a.createdAt, url: '/api/workflow/library/' + id + '/file',
      thumbUrl: still ? '/files/' + still.split('/').map(encodeURIComponent).join('/') : undefined,
      ...(a.width ? { width: a.width } : {}), ...(a.height ? { height: a.height } : {}),
      ...(a.duration !== undefined ? { duration: a.duration } : {}),
      ...(a.analysis ? { category: a.analysis.category, description: a.analysis.description, quality: a.analysis.quality, hero: a.analysis.hero } : {}) }
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}
export function libraryFile(asset: Asset) {
  const folder = join(dirs.assets, key(asset.id))
  if (typeof asset.file !== 'string' || dirname(asset.file) !== join('assets', asset.id)) fail(404, '素材文件不在该库条目中')
  return directFile(folder, basename(asset.file))
}
export function emptyContainer(scope: Scope, id: string, title: string, at = now()): Container {
  return { schema: 1, scope, id, title, createdAt: at, updatedAt: at, version: 0, assets: [], messages: [], drafts: [], runs: [], receipts: {} }
}
export function getContainer(scope: Scope, id: string): Container {
  const folder = containerDir(scope, id)
  if (existsSync(join(folder, 'container.json'))) {
    const box = JSON.parse(readFileSync(directFile(folder, 'container.json'), 'utf8')) as Container
    if (box.id !== id || box.scope !== scope || box.schema !== 1) fail(409, '归属记录无效')
    if (scope === 'projects') {
      if (box.legacyProjectId === id) box.legacyStage = legacyProject(id)?.stage
      refreshRuns(box)
    }
    return box
  }
  if (scope === 'projects') {
    const old = legacyProject(id)
    if (old) {
      const box = emptyContainer('projects', id, old.title, old.createdAt)
      box.legacyProjectId = id
      box.legacyStage = old.stage
      box.updatedAt = old.updatedAt ?? box.createdAt
      return box
    }
  }
  return fail(404, '没有这个对话或项目')
}
// Recover a recorded start without ever calling a provider or retrying an ambiguous submission.
const unreadableRun = '制作记录损坏或暂时无法读取，请检查原批次。'
function refreshRuns(box: Container) {
  for (const run of box.runs) {
    const productionId = productionIdFor(box.id, run.id)
    const folder = join(dirs.projects, productionId)
    if (existsSync(join(folder, 'project.json'))) {
      const file = directFile(folder, 'project.json')
      let p: Project
      try { p = readProjectRecord(file) }
      catch {
        run.status = 'interrupted'
        run.detail = unreadableRun
        delete run.productionProjectId
        continue
      }
      const claim = p.productionScope
      if (p.id !== productionId || claim?.projectId !== box.id || claim.runId !== run.id ||
        JSON.stringify(claim.assetIds) !== JSON.stringify(run.assetIds)) fail(409, '制作批次的归属记录不一致')
      run.productionProjectId = productionId
      run.status = publicProductionStage(p)
      if (run.detail === unreadableRun) delete run.detail
    } else if (run.status === 'starting' && run.workerEpoch !== processEpoch) {
      run.status = 'interrupted'
      run.detail = '先前的启动已中断，尚无可核验的制作批次。请检查本地记录，此确认不会重提。'
    }
  }
}
export function save(box: Container, bump = true, durable = false) {
  if (bump) { box.version++; box.updatedAt = now() }
  const folder = privateDir(containerDir(box.scope, box.id))
  const tmp = join(folder, newId('write') + '.tmp')
  writeFileSync(tmp, JSON.stringify(box), { flag: 'wx', mode: 0o600, flush: durable })
  renameSync(tmp, join(folder, 'container.json'))
  if (durable) {
    const directory = openSync(folder, 'r')
    try { fsyncSync(directory) } finally { closeSync(directory) }
  }
}
export function summary(b: Container) {
  return { id: b.id, title: b.title, createdAt: b.createdAt, updatedAt: b.updatedAt, version: b.version, trialGroup:b.trialGroup, legacyProjectId: b.legacyProjectId, legacyStage: b.legacyStage,
    assetCount: b.assets.length, draftCount: b.drafts.length, messageCount: b.messages.length, runCount: b.runs.length, latestRunStage: b.runs.at(-1)?.status }
}
export function listContainers(scope: Scope) {
  const ids = new Set(folders(scopeDir(scope)).filter(id => existsSync(join(containerDir(scope, id), 'container.json'))))
  const items: ReturnType<typeof summary>[] = []
  const candidates = scope === 'projects' ? new Set([...ids, ...folders(dirs.projects)]) : ids
  for (const id of candidates) {
    try {
      if (!ids.has(id) && !legacyProject(id)) continue
      const item = summary(getContainer(scope, id))
      if (item.updatedAt != null && typeof item.updatedAt !== 'string') throw new Error('项目更新时间无效')
      items.push(item)
    } catch {
      console.warn('无法列出工作室记录，已跳过：', scope, id)
    }
  }
  return items.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
}
export const publicAsset = (b: Container, a: AssetRow) => {
  const base = '/api/workflow/' + b.scope + '/' + b.id + '/assets/' + a.id
  return { ...a, url: base + '/file', thumbUrl: base + '/thumb' }
}
export function view(b: Container) {
  return { ...summary(b), scope: b.scope, assets: b.assets.map(a => publicAsset(b, a)), messages: b.messages.map(({ draftExcerpt: _excerpt, ...m }) => m), drafts: b.drafts,
    runs: b.runs.map(({ token: _token, workerEpoch: _worker, ...run }) => run) }
}
export function selectedAssets(b: Container, ids: string[]): ResolvedMedia[] {
  return ids.map(id => {
    const a = b.assets.find(a => a.id === id)
    if (!a) return fail(404, '该素材不属于当前对话或项目')
    return { ...a, path: directFile(join(containerDir(b.scope, b.id), 'media'), key(id)) }
  })
}
export function selectedDrafts(b: Container, ids: string[]) {
  return ids.map(id => b.drafts.find(d => d.id === id) ?? fail(404, '该草稿不属于当前对话或项目'))
}

// This application is a single local Node process. Atomic rename commits the complete owner record.
const queues = new Map<string, Promise<unknown>>()
export async function locked<T>(scope: Scope, id: string, run: (box: Container) => Promise<T> | T): Promise<T> {
  const owner = scope + '/' + key(id)
  const previous = queues.get(owner) ?? Promise.resolve()
  const current = previous.then(() => run(getContainer(scope, id)))
  const tail = current.catch(() => undefined)
  queues.set(owner, tail)
  try { return await current } finally { if (queues.get(owner) === tail) queues.delete(owner) }
}
export function once(b: Container, operation: string, requestId: unknown, content: unknown): boolean {
  const id = operation + '/' + key(requestId)
  const hash = createHash('sha256').update(JSON.stringify(content)).digest('hex')
  if (b.receipts[id] === hash) return false
  if (b.receipts[id]) fail(409, '请求编号已用于另一项操作')
  if (Object.keys(b.receipts).length >= 5000) fail(409, '此记录已满')
  b.receipts[id] = hash
  return true
}
