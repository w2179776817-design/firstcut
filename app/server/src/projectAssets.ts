import { randomUUID } from 'node:crypto'
import { constants, copyFileSync, linkSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { basename, extname, join, relative, resolve } from 'node:path'
import { AUDIO_EXT } from './media.js'
import { DATA_DIR, dirs } from './config.js'
import { readJson, syncPath, writeJson } from './store.js'
import { isOffline } from './workAssistant.js'
import type { Asset, Project } from './types.js'

export function validId(id: string) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(id)
}

function scopeOf(p: Project) {
  const scope = p.productionScope
  if (!scope || !validId(p.id) || !validId(scope.projectId) || !validId(scope.runId) || !Array.isArray(scope.assetIds))
    throw new Error('请在项目内选择本批素材并确认开始制作')
  return scope
}

// Confirmed batches written before the offline flag used the online pipeline.
export function productionModeMatches(p: Project) {
  return p.productionScope != null && (p.productionScope.offline ?? false) === isOffline()
}

export function requireProduction(p: Project) {
  const scope = scopeOf(p)
  if (!productionModeMatches(p)) throw new Error(scope.offline
    ? '此批次是离线演练，请在离线模式下继续'
    : '此批次已按在线模式确认，请恢复在线模式后继续')
  return scope
}

export function productionAssetDir(p: Project, id: string) {
  const scope = scopeOf(p)
  if (!validId(id) || !scope.assetIds.includes(id)) throw new Error('素材不在本次确认的制作清单中')
  return join(dirs.projects, p.id, 'inputs', id)
}

export function productionAsset(p: Project, id: string): Asset {
  const dir = productionAssetDir(p, id)
  const base = realpathSync(DATA_DIR)
  const root = join(base, relative(resolve(DATA_DIR), resolve(dir)))
  if (realpathSync(dir) !== root) throw new Error('素材目录无效')
  const meta = join(root, 'asset.json')
  if (realpathSync(meta) !== meta || !lstatSync(meta).isFile()) throw new Error('素材记录无效')
  const record = readJson<Asset>(meta)
  if (record.id !== id) throw new Error('素材归属不匹配')
  const allowedFiles = record.kind === 'image' ? ['image.jpg'] : ['video.mp4', 'video.webm', 'video.mov']
  for (const [file, allowed] of [[record.file, allowedFiles], [record.thumb, ['thumb.jpg']], [record.preview, ['preview.webp']]] as const) {
    if (!file && file !== record.file) continue
    if (!allowed.some(name => file === relative(base, join(root, name)))) throw new Error('素材文件超出确认范围')
    const path = join(base, file!)
    if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw new Error('素材文件无效')
  }
  return record
}

export function projectAssets(p: Project): Asset[] {
  return scopeOf(p).assetIds.map(id => productionAsset(p, id))
}

export function saveAnalysis(p: Project, a: Asset) {
  const current = productionAsset(p, a.id)
  writeJson(join(productionAssetDir(p, a.id), 'asset.json'), { ...current, analysis: a.analysis })
}

export function productionMusic(p: Project) {
  const { bgmId } = scopeOf(p)
  if (bgmId !== p.brief.bgmId) throw new Error('配乐已变化，请重新确认制作清单')
  return bgmId ? snapshotMusic(p.id, bgmId) : undefined
}

// New confirmations pin the track before they consume their token. Older batches
// materialize the same private input during export or before removal from the library.
export function snapshotMusic(projectId: string, id: string): string {
  if (!validId(projectId)) throw new Error('制作批次编号无效')
  return snapshotMusicIn(join(dirs.projects, projectId), id)
}

/** Pin one library file under the private root of a confirmed batch or creation space. */
export function snapshotMusicIn(root: string, id: string): string {
  if (typeof id !== 'string' || !id || basename(id) !== id || /[\\\x00-\x1f]/.test(id) || !AUDIO_EXT.has(extname(id).toLowerCase()))
    throw new Error('配乐编号无效')
  if (realpathSync(root) !== root) throw new Error('制作批次目录无效')
  const dir = join(root, 'soundtrack')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (realpathSync(dir) !== dir) throw new Error('批次配乐目录无效')
  const dest = join(dir, id)
  const existing = lstatSync(dest, { throwIfNoEntry: false })
  if (existing) {
    if (!existing.isFile()) throw new Error('批次配乐文件无效')
    return dest
  }
  const source = join(dirs.music, id)
  if (!lstatSync(source, { throwIfNoEntry: false })?.isFile() || realpathSync(source) !== source)
    throw new Error('已确认的配乐缺失，请恢复原配乐文件后再导出。')
  const staged = join(dir, randomUUID() + '.tmp')
  try {
    try { linkSync(source, staged) }
    catch (err) {
      if (!['EXDEV', 'EPERM', 'ENOTSUP', 'EMLINK'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err
      copyFileSync(source, staged, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
    }
    syncPath(staged)
    renameSync(staged, dest)
    try {
      syncPath(dir)
      syncPath(root)
    } catch (error) {
      // A later library deletion must retry the failed durability step.
      rmSync(dest, { force: true })
      throw error
    }
  } finally { rmSync(staged, { force: true }) }
  return dest
}
