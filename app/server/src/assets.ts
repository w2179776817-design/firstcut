// 素材导入：任意格式的照片 / 视频 → 规范化文件 + 缩略图 + 自动切镜头

import { mkdirSync, rmSync } from 'node:fs'
import { extname, join, relative } from 'node:path'
import { nanoid } from 'nanoid'
import { DATA_DIR, dirs } from './config.js'
import { IMAGE_EXT, importImage, importVideo, makePreview, VIDEO_EXT } from './media.js'
import { saveAsset } from './store.js'
import type { Asset } from './types.js'

export function kindOf(name: string): 'image' | 'video' | undefined {
  const ext = extname(name).toLowerCase()
  if (IMAGE_EXT.has(ext)) return 'image'
  if (VIDEO_EXT.has(ext)) return 'video'
  return undefined
}

export async function importAsset(tmpFile: string, originalName: string): Promise<Asset> {
  const kind = kindOf(originalName)
  if (!kind) throw new Error(`不支持的文件格式：${originalName}`)
  const id = nanoid(10)
  const dir = join(dirs.assets, id)
  mkdirSync(dir, { recursive: true })
  const thumb = join(dir, 'thumb.jpg')
  const preview = join(dir, 'preview.webp')
  // WebP 只是让页面加载更快；万一生成失败，页面会改用 jpg 缩略图，不影响导入
  const withPreview = (src: string) => makePreview(src, preview).then(() => rel(preview), () => undefined)
  try {
    let asset: Asset
    if (kind === 'image') {
      // 保留原始扩展名，HEIC 转换要靠它判断
      const file = join(dir, 'image.jpg')
      const { width, height } = await importImage(tmpFile, file, thumb, extname(originalName))
      asset = { id, kind, originalName, file: rel(file), thumb: rel(thumb), preview: await withPreview(file), width, height, createdAt: new Date().toISOString() }
    } else {
      const file = join(dir, `video${extname(originalName).toLowerCase() || '.mp4'}`)
      const info = await importVideo(tmpFile, file, thumb)
      asset = {
        id,
        kind,
        originalName,
        file: rel(file),
        thumb: rel(thumb),
        preview: await withPreview(thumb),
        width: info.width,
        height: info.height,
        duration: Math.round(info.duration * 100) / 100,
        segments: info.segments,
        createdAt: new Date().toISOString(),
      }
    }
    await saveAsset(asset)
    return asset
  } catch (e) {
    rmSync(dir, { recursive: true, force: true })
    throw e
  }
}

const rel = (abs: string) => relative(DATA_DIR, abs)
