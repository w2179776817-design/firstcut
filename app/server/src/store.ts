import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, lstatSync, renameSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Asset, Project } from './types.js'

export function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T
}

export function syncPath(path: string) {
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

/** 先写临时文件再改名，避免写到一半断电导致文件损坏 */
export function writeJson(file: string, data: unknown, mode?: number, durable = false) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode, flag: 'wx', flush: durable })
    if (mode) chmodSync(tmp, mode)
    renameSync(tmp, file)
    if (durable) syncPath(dirname(file))
  } catch (err) {
    rmSync(tmp, { force: true })
    throw err
  }
}

// 延迟引入，避免和 config.ts 循环依赖
const paths = async () => (await import('./config.js')).dirs

// Legacy metadata is read only from a direct regular file inside its named owner.
function ownedRecord<T extends {id: string}>(root: string, id: string, name: string, read = readJson<T>): T | undefined {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return undefined
  const path = join(realpathSync(root), id, name)
  if (!existsSync(path) || realpathSync(path) !== path || !lstatSync(path).isFile()) return undefined
  const record = read(path)
  return record.id === id ? record : undefined
}

// ---------- 素材 ----------

export async function listAssets(): Promise<Asset[]> {
  const { assets } = await paths()
  return readdirSync(assets, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => ownedRecord<Asset>(assets, d.name, 'asset.json'))
    .filter((record): record is Asset => !!record)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

export async function getAsset(id: string): Promise<Asset | undefined> {
  const { assets } = await paths()
  return ownedRecord<Asset>(assets, id, 'asset.json')
}

export async function saveAsset(a: Asset) {
  const { assets } = await paths()
  writeJson(join(assets, a.id, 'asset.json'), a)
}

export async function deleteAsset(id: string) {
  const { assets, projects } = await paths()
  if (!/^[\w-]{1,128}$/.test(id)) throw Object.assign(new Error('素材编号无效'), {statusCode: 400})
  if (!existsSync(join(assets, id))) return
  const cannotVerify = () => { throw Object.assign(new Error('暂时无法核对项目引用，已保留素材。'), {statusCode: 409}) }
  for (const project of readProjects(projects, cannotVerify)) {
    if (project.productionScope) continue // Confirmed production batches own a private copy.
    if (!Array.isArray(project.brief?.assetIds)) cannotVerify()
    if (project.brief.assetIds.includes(id))
      throw Object.assign(new Error('已有项目使用这份素材，已保留原文件。'), {statusCode: 409})
  }
  rmSync(join(assets, id), { recursive: true, force: true })
}

// ---------- 创作项目 ----------
// 同一个项目可能被多个后台任务同时修改，所以所有修改都通过 updateProject 串行进行。

const locks = new Map<string, Promise<void>>()

export function readProjectRecord(file: string): Project {
  let project: Project
  try {
    project = readJson<Project>(file)
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('项目记录损坏，无法读取。')
    throw error
  }
  if (!project || typeof project.id !== 'string') throw new Error('项目记录格式无效。')
  return project
}

export async function getProject(id: string): Promise<Project | undefined> {
  const { projects } = await paths()
  return ownedRecord(projects, id, 'project.json', readProjectRecord)
}

export async function listProjects(onUnreadable?: (id: string) => void): Promise<Project[]> {
  const { projects } = await paths()
  return readProjects(projects, onUnreadable)
}

export function readProjects(projects: string, onUnreadable?: (id: string) => void): Project[] {
  const records: Project[] = []
  for (const entry of readdirSync(projects, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    try {
      const project = ownedRecord(projects, entry.name, 'project.json', readProjectRecord)
      if (project) {
        if (project.createdAt != null && typeof project.createdAt !== 'string') throw new Error('项目创建时间无效')
        records.push(project)
      } else if (existsSync(join(projects, entry.name, 'project.json'))) throw new Error('项目记录归属无效')
    } catch {
      console.warn('无法读取项目记录，已跳过：', entry.name)
      onUnreadable?.(entry.name)
    }
  }
  return records.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))
}

export async function saveProject(p: Project, durable = false) {
  const { projects } = await paths()
  writeProject(projects, p, durable)
}

function writeProject(projects: string, p: Project, durable: boolean) {
  p.updatedAt = new Date().toISOString()
  writeJson(join(projects, p.id, 'project.json'), p, undefined, durable)
  if (durable) syncPath(projects)
}

// These legacy records refer directly to the library. Check and commit in one
// event-loop turn so a simultaneous library deletion cannot leave a dangling ID.
export async function createLibraryProject(p: Project) {
  const { assets, music, projects } = await paths()
  if (p.brief.assetIds.some(id => !ownedRecord<Asset>(assets, id, 'asset.json'))) return false
  if (p.brief.bgmId) {
    const song = join(music, p.brief.bgmId)
    if (!lstatSync(song, {throwIfNoEntry:false})?.isFile() || realpathSync(song) !== song) return false
  }
  mkdirSync(join(projects, p.id))
  writeProject(projects, p, true)
  return true
}

function withProjectLock<T>(id: string, run: () => Promise<T>): Promise<T> {
  const previous = locks.get(id) ?? Promise.resolve()
  const operation = previous.then(run)
  const release = (): void => {
    if (locks.get(id) === tail) locks.delete(id)
  }
  const tail = operation.then(release, release)
  locks.set(id, tail)
  return operation
}

export async function updateProject(id: string, fn: (p: Project) => void | Promise<void>, durable = false): Promise<Project> {
  return withProjectLock(id, async () => {
    const p = await getProject(id)
    if (!p) throw new Error(`项目不存在：${id}`)
    await fn(p)
    await saveProject(p, durable)
    return p
  })
}

export function deleteProject(id:string) {
  if (!/^[\w-]+$/.test(id)) throw new Error('项目编号无效')
  return withProjectLock(id, async () => {
    const project=await getProject(id)
    if (project?.revision?.status==='running') throw new Error('正在执行改片，请完成后再删除项目。')
    const {projects}=await paths()
    rmSync(join(projects,id), {recursive:true,force:true})
  })
}

export function logLine(p: Project, text: string) {
  p.log.push({ at: new Date().toISOString(), text })
  if (p.log.length > 300) p.log.splice(0, p.log.length - 300)
}
