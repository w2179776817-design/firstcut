import { createHash } from 'node:crypto'
import { constants, copyFileSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import sharp from 'sharp'
import { DATA_DIR, dirs } from './config.js'
import { inspectProductionVideo } from './media.js'
import { requireOperatorModel } from './operatorModel.js'
import { advance } from './pipeline.js'
import { productionAssetDir, snapshotMusic, validId } from './projectAssets.js'
import { getProject, saveProject, syncPath, writeJson } from './store.js'
import { TEMPLATES } from './templates.js'
import { isOffline, type SelectedMedia } from './workAssistant.js'
import { CAPTION_STYLES, COLOR_GRADES, EXPORT_QUALITIES, TRANSITIONS, type Asset, type Brief, type Project, type Ratio } from './types.js'

interface StartInput extends Pick<Brief, 'brandDirection' | 'colorGrade' | 'transition' | 'exportQuality' | 'captionStyle' | 'safeZone'> {
  projectId: string
  runId: string
  prompt: string
  assets: SelectedMedia[]
  ratio: string
  duration: number
  templateId?: string
  captions?: boolean
  brand?: string
  endLine?: string
  bgmId?: string
}

const ratioChoices: Ratio[] = ['9:16', '16:9', '1:1', '3:4', '4:3']
const videoExtensions: Record<string,string> = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' }

function ownedSource(owner: string, a: SelectedMedia) {
  if (!validId(a.id)) throw new Error('素材编号无效')
  const dir = join(realpathSync(DATA_DIR), 'workflow-v2', 'projects', owner, 'media')
  const expected = join(dir, a.id)
  const file = realpathSync(a.path)
  const stat = lstatSync(file)
  if (file !== expected || lstatSync(a.path).isSymbolicLink() || !stat.isFile() || stat.size !== a.size || a.size > 64 * 1024 * 1024)
    throw new Error('只能制作本项目主动添加并确认的素材')
  return file
}

async function prepareAsset(p: Project, a: SelectedMedia) {
  const source = ownedSource(p.productionScope!.projectId, a)
  const dir = productionAssetDir(p, a.id)
  mkdirSync(dir, { recursive: true })
  const rel = (name: string) => relative(resolve(DATA_DIR), resolve(name))
  const common = { id: a.id, originalName: a.name, createdAt: p.createdAt }
  let record: Asset
  if (a.kind === 'image') {
    const file = join(dir, 'image.jpg')
    const thumb = join(dir, 'thumb.jpg')
    const image = sharp(source, { limitInputPixels: 40_000_000, pages: 1 }).rotate()
    const info = await image.resize(4096, 4096, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 92 }).toFile(file)
    await sharp(file).resize(480, 480, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 78 }).toFile(thumb)
    record = { ...common, kind: 'image', file: rel(file), thumb: rel(thumb), width: info.width, height: info.height }
  } else {
    const ext = videoExtensions[a.mime]
    if (!ext) throw new Error('不支持的视频格式')
    const file = join(dir, 'video.' + ext)
    const info = await inspectProductionVideo(source)
    copyFileSync(source, file, constants.COPYFILE_EXCL)
    record = { ...common, kind: 'video', file: rel(file), thumb: '', width: info.width, height: info.height, duration: info.duration }
  }
  writeJson(join(dir, 'asset.json'), record)
}

export function productionIdFor(projectId: string, runId: string) {
  return 'run_' + createHash('sha256').update(JSON.stringify([projectId, runId])).digest('hex').slice(0, 32)
}

/** Reserve the new batch and its soundtrack in the same turn as the durable confirmation. */
export function reserveProduction(projectId: string, runId: string, bgmId: string | undefined, commit: () => void) {
  const id = productionIdFor(projectId, runId)
  const root = join(dirs.projects, id)
  if (realpathSync(dirs.projects) !== dirs.projects) throw new Error('制作批次目录无效')
  mkdirSync(root, { mode: 0o700 })
  try {
    if (bgmId) snapshotMusic(id, bgmId)
    syncPath(dirs.projects)
    commit()
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    throw error
  }
}

/** Called only with a consumed production confirmation and server-resolved project inputs. */
export async function startProduction(input: StartInput) {
  const { projectId, runId, prompt, assets } = input
  if (!validId(projectId) || !validId(runId) || !prompt.trim() || prompt.length > 12000 || !assets.length || assets.length > 8 ||
    new Set(assets.map(a => a.id)).size !== assets.length) throw new Error('制作清单无效')
  if (!ratioChoices.includes(input.ratio as Ratio) || !Number.isFinite(input.duration) || input.duration < 0 || input.duration > 120)
    throw new Error('制作画幅或时长无效')
  const { templateId = 'auto', captions = true, brand, endLine, bgmId, brandDirection, colorGrade, transition, exportQuality, captionStyle, safeZone } = input
  if ((templateId !== 'auto' && !TEMPLATES.some(t => t.id === templateId)) || typeof captions !== 'boolean' ||
    (brand !== undefined && (typeof brand !== 'string' || brand.length > 20)) ||
    (endLine !== undefined && (typeof endLine !== 'string' || endLine.length > 40)) ||
    (brandDirection !== undefined && (typeof brandDirection !== 'string' || brandDirection.length > 800)) ||
    (colorGrade !== undefined && !COLOR_GRADES.includes(colorGrade)) ||
    (transition !== undefined && !TRANSITIONS.includes(transition)) ||
    (exportQuality !== undefined && !EXPORT_QUALITIES.includes(exportQuality)) ||
    (captionStyle !== undefined && !CAPTION_STYLES.includes(captionStyle)) ||
    (safeZone !== undefined && typeof safeZone !== 'boolean')) throw new Error('制作选项无效')
  const id = productionIdFor(projectId, runId)
  const root = join(dirs.projects, id)
  const existing = await getProject(id)
  if (existing) {
    if (existing.productionScope?.projectId !== projectId || existing.productionScope.runId !== runId)
      throw new Error('制作批次不匹配')
    return { status: existing.stage, productionProjectId: id, detail: '本批已建立，未重复启动' }
  }
  requireOperatorModel()
  try {
    const now = new Date().toISOString()
    const assetIds = assets.map(a => a.id)
    const p: Project = {
      id, title: prompt.slice(0, 40), createdAt: now, updatedAt: now, creditsSpent: 0, stage: 'created',
      brief: { prompt, assetIds, mode: 'review', templateId, captions, brand, endLine, bgmId,
        brandDirection, colorGrade, transition, exportQuality, captionStyle, safeZone, ratio: input.ratio as Ratio, duration: input.duration },
      productionScope: { projectId, runId, assetIds, offline: isOffline(), bgmId }, log: [{ at: now, text: '已确认本批素材；导演仅接收视频尺寸与时长；原片用于本地剪辑，未抽帧。' }],
    }
    for (const a of assets) await prepareAsset(p, a)
    await saveProject(p, true)
  } catch (e) {
    // This invocation exclusively owns root and has not submitted any provider request.
    rmSync(root, { recursive: true, force: true })
    throw e
  }
  advance(id)
  return { status: 'created', productionProjectId: id,
    detail: (isOffline() ? '离线模拟。' : '') + '已开始准备创意，确认分镜后制作镜头。视频仅用于本地剪辑。' }
}
