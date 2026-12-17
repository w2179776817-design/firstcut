import type { FastifyReply, FastifyRequest } from 'fastify'
import { createReadStream, createWriteStream, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { copyFile, link, open, rename, stat, unlink } from 'node:fs/promises'
import { constants } from 'node:fs'
import { platform } from 'node:os'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import sharp from 'sharp'
import { assetUploadLimits } from '../../shared/uploadLimits.js'
import { containerDir, fail, mediaDir, newId, privateDir, stageDir, type AssetRow, type Container, type ResolvedMedia } from './workflowStore.js'
import { run, videoStill } from './media.js'

export const maxBytes = assetUploadLimits.fileSize
const maxBatchBytes = assetUploadLimits.batchSize
const maxOwnerBytes = 768 * 1024 * 1024

const VIDEO_FTYP_BRANDS = /^(isom|iso[2-9]|mp4[12]|avc1|hvc1|hev1|mp71|M4V |dash|MSNV|qt  |3gp[4-9]|3g2[a-z])$/
const HEIF_FTYP_BRANDS = /^(heic|heix|mif1|msf1|heim|heis|hevm|hevs)$/

function ftypBrands(buf: Buffer): { major: string; all: string[] } | undefined {
  if (buf.length < 12 || buf.toString('ascii', 4, 8) !== 'ftyp') return undefined
  const major = buf.toString('ascii', 8, 12)
  const boxEnd = Math.min(buf.length, Math.max(12, buf.readUInt32BE(0)))
  const all = [major]
  for (let off = 16; off + 4 <= boxEnd; off += 4) all.push(buf.toString('ascii', off, off + 4))
  return { major, all }
}

async function convertHeicToJpeg(path: string): Promise<number> {
  const mid = path + '.heic.jpg'
  const out = path + '.out.jpg'
  try {
    try {
      const info = await sharp(path, { limitInputPixels: 36_000_000 }).metadata()
      if (info.width && info.height && info.width * info.height > 36_000_000) fail(415, '图片尺寸过大')
    } catch (e) {
      if ((e as { statusCode?: number }).statusCode === 415) throw e
    }
    let converted = false
    if (platform() === 'darwin') {
      try {
        await run('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '92', path, '--out', mid], { timeoutMs: 25_000 })
        converted = existsSync(mid)
      } catch {
        converted = false
      }
    }
    if (!converted) {
      const { default: convert } = await import('heic-convert')
      const jpg = await convert({ buffer: readFileSync(path), format: 'JPEG', quality: 0.92 })
      writeFileSync(mid, Buffer.from(jpg), { mode: 0o600 })
    }
    const info = await sharp(mid, { limitInputPixels: 36_000_000, failOn: 'error', pages: 1 }).metadata()
    if (!info.width || !info.height || info.width * info.height > 36_000_000) fail(415, '图片尺寸过大')
    await sharp(mid, { limitInputPixels: 36_000_000, failOn: 'error', pages: 1 })
      .rotate()
      .resize({ width: 4096, height: 4096, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 92 })
      .toFile(out)
    await rename(out, path)
    const nextSize = (await stat(path)).size
    if (!nextSize || nextSize > maxBytes) fail(413, '转换后的图片超过 64 MiB')
    return nextSize
  } catch (e) {
    if ((e as { statusCode?: number }).statusCode) throw e
    fail(415, 'HEIC 图片损坏或暂不支持该编码')
  } finally {
    await Promise.all([unlink(mid).catch(() => undefined), unlink(out).catch(() => undefined)])
  }
}

export async function inspectMedia(path: string, originalName: string, convertible = false): Promise<ResolvedMedia> {
  const file = await open(path, 'r')
  const buf = Buffer.alloc(256)
  let size: number
  try {
    size = (await file.stat()).size
    if (!size || size > maxBytes) fail(413, '媒体文件为空或超过 64 MiB')
    await file.read(buf, 0, buf.length, 0)
  } finally { await file.close() }
  const ftyp = ftypBrands(buf)
  let mime = ''
  if (buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) mime = 'image/png'
  else if (buf[0] === 255 && buf[1] === 216 && buf[2] === 255) mime = 'image/jpeg'
  else if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') mime = 'image/webp'
  else if (['GIF87a', 'GIF89a'].includes(buf.toString('ascii', 0, 6))) mime = 'image/gif'
  else if (ftyp && (HEIF_FTYP_BRANDS.test(ftyp.major) || (ftyp.all.some(b => HEIF_FTYP_BRANDS.test(b)) && !VIDEO_FTYP_BRANDS.test(ftyp.major)))) mime = 'image/heic'
  else if (ftyp && ftyp.all.some(b => VIDEO_FTYP_BRANDS.test(b))) mime = ftyp.major === 'qt  ' ? 'video/quicktime' : 'video/mp4'
  else if (buf.readUInt32BE(0) === 0x1a45dfa3 && buf.includes(Buffer.from('webm'))) mime = 'video/webm'
  if (!mime) fail(415, '请使用 JPEG、PNG、WebP、GIF、HEIC、MP4、MOV 或 WebM')
  if (mime === 'image/heic') {
    if (!convertible) fail(415, 'HEIC 图片需通过上传入口转换后再使用')
    size = await convertHeicToJpeg(path)
    mime = 'image/jpeg'
  }
  const kind = mime.startsWith('image/') ? 'image' : 'video'
  if (kind === 'image') {
    try {
      const info = await sharp(path, { limitInputPixels: 36_000_000, failOn: 'error' }).metadata()
      if (!info.width || !info.height || info.width * info.height > 36_000_000) fail(415, '图片尺寸过大')
    } catch { fail(415, '图片损坏或超过 3600 万像素') }
  }
  const name = basename(originalName.replaceAll('\\', '/')).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 180) || '媒体'
  return { id: newId('a'), name, mime, kind, path, size }
}

let uploading = 0
export async function withUpload<T>(req: FastifyRequest, commit: (files: ResolvedMedia[]) => Promise<T>): Promise<T> {
  if (!req.isMultipart()) fail(415, '请使用文件上传表单')
  if (uploading >= 8) fail(429, '同时上传过多，请稍后再试')
  uploading++
  const staged: string[] = []
  try {
    const files: ResolvedMedia[] = []
    let total = 0
    for await (const part of req.parts({ limits: { fileSize: maxBytes, files: assetUploadLimits.files, fields: 0, parts: assetUploadLimits.files } })) {
      if (part.type !== 'file' || !['file', 'files'].includes(part.fieldname)) fail(400, '只能提交媒体文件')
      const path = join(stageDir(), newId('upload'))
      staged.push(path)
      await pipeline(part.file, createWriteStream(path, { flags: 'wx', mode: 0o600 }))
      if (part.file.truncated) fail(413, '文件超过 64 MiB')
      const row = await inspectMedia(path, part.filename, true)
      total += row.size
      if (total > maxBatchBytes) fail(413, '本次上传超过 192 MiB')
      files.push(row)
    }
    if (!files.length || req.raw.aborted) fail(400, '未收到完整的文件')
    return await commit(files)
  } finally {
    try { await Promise.all(staged.map(p => unlink(p).catch(() => undefined))) } finally { uploading-- }
  }
}

// Only the destination metadata commit publishes imported files. Failed transactions remove their own new files.
export async function attach<T>(box: Container, files: ResolvedMedia[], staged: boolean, commit: (added: AssetRow[]) => T): Promise<T> {
  const size = files.reduce((n, a) => n + a.size, 0)
  if (size > maxBatchBytes || box.assets.length + files.length > 256 || box.assets.reduce((n, a) => n + a.size, size) > maxOwnerBytes) fail(413, '素材数量或容量超出上限')
  const created: string[] = []
  const added: AssetRow[] = []
  try {
    for (const file of files) {
      const id = newId('a')
      const path = join(mediaDir(box.scope, box.id), id)
      if (staged) await link(file.path, path)
      else await copyFile(file.path, path, constants.COPYFILE_EXCL)
      created.push(path)
      added.push({ id, kind: file.kind, mime: file.mime, size: file.size, name: file.name })
    }
    box.assets.push(...added)
    return commit(added)
  } catch (err) {
    await Promise.all(created.map(p => unlink(p).catch(() => undefined)))
    throw err
  }
}

// Pickers show many small previews at once. Each owner keeps a derived 360 px WebP per asset, made on
// first request, at most two at a time, and never shared across owners. Originals are never altered.
const thumbJobs = new Map<string, Promise<string>>()
const thumbWaiters: (() => void)[] = []
let thumbRunning = 0
async function thumbSlot<T>(work: () => Promise<T>): Promise<T> {
  if (thumbRunning >= 2) await new Promise<void>(resolve => thumbWaiters.push(resolve))
  thumbRunning++
  try { return await work() } finally { thumbRunning--; thumbWaiters.shift()?.() }
}
export function assetThumb(box: Container, asset: ResolvedMedia): Promise<string> {
  const dir = privateDir(join(containerDir(box.scope, box.id), 'thumbs'))
  const out = join(dir, asset.id + '.webp')
  if (existsSync(out)) return Promise.resolve(out)
  const running = thumbJobs.get(out)
  if (running) return running
  const job = thumbSlot(async () => {
    const temp = join(dir, newId('thumb'))
    try {
      if (asset.kind === 'video') {
        await videoStill(asset.path, temp + '.jpg')
        await sharp(temp + '.jpg').webp({ quality: 72 }).toFile(temp)
      } else {
        await sharp(asset.path, { limitInputPixels: 36_000_000, failOn: 'none', pages: 1 }).rotate()
          .resize({ width: 360, height: 360, fit: 'inside', withoutEnlargement: true }).webp({ quality: 72 }).toFile(temp)
      }
      await rename(temp, out)
      return out
    } catch {
      return fail(415, '无法生成预览图')
    } finally {
      await Promise.all([unlink(temp).catch(() => undefined), unlink(temp + '.jpg').catch(() => undefined)])
    }
  }).finally(() => thumbJobs.delete(out))
  thumbJobs.set(out, job)
  return job
}

// A single HTTP byte range supports seeking in Android WebView without exposing a filesystem URL.
export function sendMedia(req: FastifyRequest, reply: FastifyReply, a: ResolvedMedia) {
  const size = statSync(a.path).size
  reply.header('cache-control', 'private, no-store').header('x-content-type-options', 'nosniff').header('accept-ranges', 'bytes').type(a.mime)
  const range = req.headers.range
  if (!range) return reply.header('content-length', size).send(createReadStream(a.path))
  const m = /^bytes=(\d*)-(\d*)$/.exec(range)
  let from = NaN, to = NaN
  if (m && (m[1] || m[2])) {
    from = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]))
    to = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1
  }
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from > to || from >= size) {
    return reply.code(416).header('content-range', 'bytes */' + size).send()
  }
  return reply.code(206).header('content-range', 'bytes ' + from + '-' + to + '/' + size).header('content-length', to - from + 1)
    .send(createReadStream(a.path, { start: from, end: to }))
}
