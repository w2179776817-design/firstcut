// 本地媒体处理：格式转换、缩略图、切镜头、推拉动效、快闪 / 拼图、统一规格、拼接、配乐。
// 全部基于 FFmpeg（ffmpeg-static）和 sharp，不需要显卡。

import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { platform } from 'node:os'
import { dirname, extname, join, relative } from 'node:path'
import ffmpegPath from 'ffmpeg-static'
import ffprobeStatic from 'ffprobe-static'
import sharp from 'sharp'
import { FPS, transitionTimeline } from './storyboardTimeline.js'
import { APP_ROOT } from './config.js'
import type { CaptionStyle, ColorGrade, ExportQuality, Ratio, TransitionStyle } from './types.js'

const FFMPEG = process.env.FFMPEG_PATH ?? (ffmpegPath as unknown as string)
const FFPROBE = process.env.FFPROBE_PATH ?? ffprobeStatic.path

export { FPS }

export function run(cmd: string, args: string[], opts: { timeoutMs?: number; cwd?: string } = {}): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd: opts.cwd })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => {
      stderr += d
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000)
    })
    const timer = opts.timeoutMs ? setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs) : undefined
    child.on('error', reject)
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      if (code === 0) resolve({ stdout, stderr })
      else reject(new Error(`${cmd.split('/').pop()} 失败（退出码 ${code}）：${stderr.slice(-1500)}`))
    })
  })
}

const ffmpeg = (args: string[], timeoutMs = 20 * 60_000) => run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-threads', '2', '-filter_threads', '2', '-filter_complex_threads', '2', '-y', ...args], { timeoutMs })

export interface ProbeInfo {
  width: number
  height: number
  duration: number
  hasAudio: boolean
}

// Only file-backed media containers. Playlist, network and nested input protocols are excluded.
const uploadInput = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm,avi,asf,flv',
  '-max_streams', '16', '-probesize', '2000000', '-analyzeduration', '3000000', '-threads', '1', '-max_pixels', '16777216']

export async function probe(file: string, uploaded = false): Promise<ProbeInfo> {
  const inputOptions = uploaded ? uploadInput : []
  // The side-data list is available on both the bundled and newer FFprobe builds.
  const { stdout } = await run(FFPROBE, ['-v', 'error', ...inputOptions, '-print_format', 'json', '-show_streams', '-show_entries',
    'stream=codec_type,width,height,duration:stream_tags=rotate:stream_side_data_list:format=duration', file], { timeoutMs: 8000 })
  const j = JSON.parse(stdout)
  const v = j.streams.find((s: any) => s.codec_type === 'video')
  let width = v?.width ?? 0
  let height = v?.height ?? 0
  // 手机竖拍视频常带旋转信息，宽高要对调
  const rot = Math.abs(Number(v?.tags?.rotate ?? v?.side_data_list?.find((d: any) => d.rotation !== undefined)?.rotation ?? 0))
  if (rot === 90 || rot === 270) [width, height] = [height, width]
  return {
    width,
    height,
    duration: Number(j.format?.duration ?? v?.duration ?? 0),
    hasAudio: j.streams.some((s: any) => s.codec_type === 'audio'),
  }
}

// ---------- 素材导入 ----------

const HEIC = new Set(['.heic', '.heif'])
export const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif', '.heic', '.heif', '.tif', '.tiff'])
export const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.avi', '.mkv', '.webm', '.wmv', '.flv'])
export const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac'])

export async function validateUploadedMusic(path: string) {
  // Decode the selected audio stream through EOF. Probing headers alone accepts damaged packets.
  await ffmpeg(['-nostdin', '-xerror', '-err_detect', 'explode', '-abort_on', 'empty_output',
    '-protocol_whitelist', 'file', '-format_whitelist', 'mp3,wav,mov,aac', '-max_streams', '16',
    '-i', path, '-map', '0:a:0', '-f', 'null', '-'])
}

/** 把任意图片转成方向正确的 jpg（长边最大 4096），返回宽高 */
export async function importImage(src: string, destJpg: string, thumbJpg: string, ext = extname(src)) {
  let input = src
  if (HEIC.has(ext.toLowerCase())) {
    const dimensions = await sharp(src, { limitInputPixels: 36_000_000 }).metadata()
    if (!dimensions.width || !dimensions.height || dimensions.width * dimensions.height > 36_000_000)
      throw new Error('图片超过 3600 万像素')
    // sharp 默认不带 HEIC 解码，Mac 上用系统自带的 sips 转换
    const mid = destJpg.replace(/\.jpg$/, '.heic-convert.jpg')
    if (platform() === 'darwin') {
      await run('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '95', src, '--out', mid])
    } else {
      // 服务器上用纯 JavaScript 的 HEIC 解码库，不依赖系统软件
      const { default: convert } = await import('heic-convert')
      const jpg = await convert({ buffer: readFileSync(src), format: 'JPEG', quality: 0.95 })
      writeFileSync(mid, Buffer.from(jpg))
    }
    input = mid
  }
  const img = sharp(input, { failOn: 'error', limitInputPixels: 36_000_000, pages: 1 }).rotate()
  await img.clone().resize({ width: 4096, height: 4096, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 92 }).toFile(destJpg)
  await sharp(destJpg).resize({ width: 480, height: 480, fit: 'inside' }).jpeg({ quality: 80 }).toFile(thumbJpg)
  if (input !== src) rmSync(input, { force: true })
  const meta = await sharp(destJpg).metadata()
  return { width: meta.width ?? 0, height: meta.height ?? 0 }
}

/** 页面上显示用的 WebP 缩略图，体积比 jpg 小。jpg 缩略图仍留给 AI 导演分析用。 */
export async function makePreview(src: string, previewWebp: string) {
  await sharp(src, { failOn: 'none' }).resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true }).webp({ quality: 78 }).toFile(previewWebp)
}

export async function inspectProductionVideo(file: string) {
  const stat = lstatSync(file)
  if (!stat.isFile() || !stat.size || stat.size > 64 * 1024 * 1024) throw new Error('仅支持 64 MiB 以内的视频文件')
  const info = await probe(file, true)
  if (!Number.isFinite(info.duration) || info.duration <= 0 || info.duration > 600 || info.width < 1 || info.height < 1 ||
    Math.max(info.width, info.height) > 4096) throw new Error('视频须包含可读时长，最长 10 分钟，最长边 4096 像素')
  return info
}

let activeVideoImports = 0
const boundedDecode = (args: string[]) => run(FFMPEG, ['-hide_banner', '-nostdin', '-y', '-timelimit', '10',
  '-max_alloc', '134217728', '-filter_threads', '1', '-filter_complex_threads', '1', ...uploadInput, ...args], { timeoutMs: 12000 })

/** Library display thumbnail and bounded scene suggestions; neither is a chat-model input. */
export async function importVideo(src: string, destVideo: string, thumbJpg: string) {
  if (activeVideoImports >= 2) throw new Error('同时处理的视频过多，请稍后重试')
  activeVideoImports++
  try {
    const info = await inspectProductionVideo(src)
    copyFileSync(src, destVideo)
    const at = Math.min(1, info.duration / 3)
    await boundedDecode(['-loglevel', 'error', '-ss', String(at), '-i', destVideo, '-map', '0:v:0', '-an', '-sn',
      '-frames:v', '1', '-vf', 'scale=480:480:force_original_aspect_ratio=decrease', '-threads', '1', thumbJpg])
    const segments = await detectScenes(destVideo, info.duration)
    return { ...info, segments }
  } finally { activeVideoImports-- }
}

/** A small still for asset pickers: the first video frame, decoded with the same bounds as uploads. */
export async function videoStill(src: string, outJpg: string) {
  await boundedDecode(['-loglevel', 'error', '-i', src, '-map', '0:v:0', '-an', '-sn', '-frames:v', '1',
    '-vf', 'scale=360:360:force_original_aspect_ratio=decrease', '-threads', '1', outJpg])
}

/** Sample at most the first 12 seconds, 24 downscaled frames. The remainder is segmented by duration. */
async function detectScenes(file: string, duration: number) {
  const { stderr } = await boundedDecode(['-t', '12', '-i', file, '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', "fps=2,scale=320:320:force_original_aspect_ratio=decrease,select='gt(scene,0.32)',showinfo",
    '-frames:v', '24', '-threads', '1', '-f', 'null', '-'])
  const cuts = [...stderr.matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1])).filter((t) => t > 0.5 && t < duration - 0.5)
  const points = [0, ...cuts, duration]
  const segs: { start: number; end: number }[] = []
  for (let i = 0; i < points.length - 1; i++) {
    const start = points[i]
    const end = points[i + 1]
    if (segs.length && end - start < 1.2) {
      segs[segs.length - 1].end = end
      continue
    }
    for (let s = start; s < end - 0.01; s += 6) segs.push({ start: round(s), end: round(Math.min(end, s + 6)) })
  }
  return segs
}

const round = (n: number) => Math.round(n * 100) / 100

// ---------- 统一规格 ----------

export function canvasSize(ratio: Ratio, quality: ExportQuality = '720p'): { w: number; h: number } {
  const hi = quality === '1080p'
  switch (ratio) {
    case '9:16': return hi ? { w: 1080, h: 1920 } : { w: 720, h: 1280 }
    case '16:9': return hi ? { w: 1920, h: 1080 } : { w: 1280, h: 720 }
    case '1:1': return hi ? { w: 1080, h: 1080 } : { w: 960, h: 960 }
    case '3:4': return hi ? { w: 1080, h: 1440 } : { w: 960, h: 1280 }
    case '4:3': return hi ? { w: 1440, h: 1080 } : { w: 1280, h: 960 }
  }
}

/** 电影级统一调色滤镜（零 GPU 依赖，消除实拍图与 AI 镜头的色彩割裂） */
export function gradeFilter(grade?: ColorGrade): string | undefined {
  switch (grade) {
    case 'warm_film':
      return 'eq=contrast=1.06:brightness=0.01:saturation=1.08,colorbalance=rs=0.04:gs=0.01:bs=-0.05:rm=0.04:bm=-0.03:rh=0.03:bh=-0.02,noise=alls=4:allf=t+u'
    case 'cool_cinema':
      return 'eq=contrast=1.1:saturation=0.94,colorbalance=rs=-0.04:gs=0.01:bs=0.06:rm=-0.02:bm=0.03:rh=0.05:gh=0.02:bh=-0.03'
    case 'soft_mood':
      return 'eq=contrast=0.96:brightness=0.03:saturation=0.84,colorbalance=rs=0.02:gs=0.02:bs=0.01:rh=0.02:gh=0.01:bh=-0.01'
    case 'vivid_promo':
      return 'eq=contrast=1.1:brightness=0.02:saturation=1.22,unsharp=3:3:0.55:3:3:0.0'
    case 'bw_art':
      return 'hue=s=0,eq=contrast=1.16:brightness=0.01,noise=alls=5:allf=t+u'
    case 'natural':
    default:
      return undefined
  }
}

/** 所有片段统一成同样的编码参数，之后才能无损拼接 */
const ENCODE = ['-threads', '2', '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', String(FPS), '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart']

const cover = (w: number, h: number) => `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1`

/** 把一段视频（AI 镜头或用户的视频片段）裁成画布大小、统一帧率和音频；没有声音的补一段静音 */
export async function normalizeClip(src: string, out: string, ratio: Ratio, opts: { start?: number; end?: number; mute?: boolean; uploaded?: boolean; cameraMotion?: 'in' | 'out'; quality?: ExportQuality } = {}) {
  const { w, h } = canvasSize(ratio, opts.quality)
  const info = opts.uploaded ? await inspectProductionVideo(src) : await probe(src)
  const start = opts.start ?? 0
  const end = opts.end ?? info.duration
  if (opts.uploaded && (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= info.duration ||
    end > info.duration + 0.05 || end <= start || end - start > 6.05)) throw new Error('原片镜头须在已确认视频的 6 秒内截取')
  const dur = Math.max(0.5, end - start)
  const fade = Math.min(0.08, dur / 4)
  const args = [...(opts.uploaded ? ['-timelimit', '45', ...uploadInput] : []), '-ss', String(start), '-t', String(dur), '-i', src]
  const useAudio = info.hasAudio && !opts.mute
  if (!useAudio) args.push('-f', 'lavfi', '-t', String(dur), '-i', 'anullsrc=r=48000:cl=stereo')
  let framing = `${cover(w,h)},fps=${FPS}`
  if (opts.cameraMotion) {
    const progress = `on/${Math.max(1, Math.round(dur * FPS) - 1)}`
    const zoom = opts.cameraMotion === 'in' ? `1+0.18*${progress}` : `1.18-0.18*${progress}`
    framing = `${cover(w*2,h*2)},fps=${FPS},zoompan=z='${zoom}':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=1:s=${w}x${h}:fps=${FPS},setsar=1`
  }
  args.push(
    '-filter_complex',
    `[0:v]${framing}[v];[${useAudio ? '0:a' : '1:a'}]aresample=48000,afade=t=in:d=${fade},afade=t=out:st=${Math.max(0, dur - fade)}:d=${fade}[a]`,
    '-map', '[v]', '-map', '[a]', '-t', String(dur), ...ENCODE, out,
  )
  await ffmpeg(args, opts.uploaded ? 45000 : undefined)
}

export type MotionDir = 'in' | 'out' | 'left' | 'right' | 'up'

/** 原图 + 推拉平移（Ken Burns）。先放大再缩放，画面不会抖 */
export async function motionClip(image: string, out: string, ratio: Ratio, duration: number, dir: MotionDir = 'in', quality: ExportQuality = '720p') {
  const { w, h } = canvasSize(ratio, quality)
  const frames = Math.round(duration * FPS)
  const W = w * 2
  const H = h * 2
  const z = 1.12
  const p = `(on/${Math.max(1, frames - 1)})`
  const zoom = dir === 'out' ? `${z}-(${z}-1)*${p}` : dir === 'in' ? `1+(${z}-1)*${p}` : `${z}`
  const cx = `iw/2-(iw/zoom/2)`
  const cy = `ih/2-(ih/zoom/2)`
  const x = dir === 'left' ? `(iw-iw/zoom)*(1-${p})` : dir === 'right' ? `(iw-iw/zoom)*${p}` : cx
  const y = dir === 'up' ? `(ih-ih/zoom)*(1-${p})` : cy
  await ffmpeg([
    '-loop', '1', '-i', image,
    '-f', 'lavfi', '-t', String(duration), '-i', 'anullsrc=r=48000:cl=stereo',
    '-filter_complex',
    `[0:v]${cover(W, H)},zoompan=z='${zoom}':x='${x}':y='${y}':d=${frames}:s=${w}x${h}:fps=${FPS},setsar=1,format=yuv420p[v]`,
    '-map', '[v]', '-map', '1:a', '-t', String(duration), ...ENCODE, out,
  ])
}

/** 快闪：每张图停留 per 秒，轻微推近 */
export async function flashMontage(images: string[], out: string, ratio: Ratio, per: number, workDir: string, quality: ExportQuality = '720p') {
  mkdirSync(workDir, { recursive: true })
  const parts: string[] = []
  const dirs: MotionDir[] = ['in', 'out', 'left', 'right']
  for (let i = 0; i < images.length; i++) {
    const part = join(workDir, `flash_${i}.mp4`)
    await motionClip(images[i], part, ratio, per, dirs[i % dirs.length], quality)
    parts.push(part)
  }
  await concatSame(parts, out, workDir)
}

/** 按张数和画幅选排法，让格子铺满整个画面 */
function gridLayout(n: number, landscape: boolean): { cols: number; rows: number } {
  const portrait: Record<number, [number, number]> = { 1: [1, 1], 2: [1, 2], 3: [1, 3], 4: [2, 2], 5: [2, 3], 6: [2, 3], 7: [3, 3], 8: [3, 3], 9: [3, 3] }
  const [c, r] = portrait[Math.min(9, Math.max(1, n))]
  return landscape ? { cols: r, rows: c } : { cols: c, rows: r }
}

/** 同一页中的素材同时出场。渲染及覆盖报告共用分页规则。 */
export function gridPages(items: string[]): string[][] {
  if (!items.length) return []
  const pageCount = Math.ceil(items.length / 9)
  const perPage = Math.ceil(items.length / pageCount)
  return Array.from({ length: pageCount }, (_, i) => items.slice(i * perPage, (i + 1) * perPage))
}

/** 拼图：每页最多 9 张，各页张数平均分配；生成合成图后加缓慢推拉 */
export async function gridMontage(images: string[], out: string, ratio: Ratio, totalDuration: number, workDir: string, quality: ExportQuality = '720p') {
  mkdirSync(workDir, { recursive: true })
  const { w, h } = canvasSize(ratio, quality)
  const pages = gridPages(images)
  const gap = 8
  const parts: string[] = []
  const per = Math.max(1.2, totalDuration / pages.length)
  for (let p = 0; p < pages.length; p++) {
    const n = pages[p].length
    const { cols, rows } = gridLayout(n, w > h)
    const cw = Math.floor((w * 2 - gap * (cols + 1)) / cols)
    const ch = Math.floor((h * 2 - gap * (rows + 1)) / rows)
    // 最后一排没排满时，让这一排的格子居中
    const lastRowCount = n - (rows - 1) * cols
    const tiles = await Promise.all(
      pages[p].map(async (img, i) => ({
        input: await sharp(img).rotate().resize(Math.floor(i >= (rows - 1) * cols && lastRowCount < cols ? (w * 2 - gap * (lastRowCount + 1)) / lastRowCount : cw), ch, { fit: 'cover', position: sharp.strategy.attention }).toBuffer(),
        left: i >= (rows - 1) * cols && lastRowCount < cols
          ? gap + (i - (rows - 1) * cols) * (Math.floor((w * 2 - gap * (lastRowCount + 1)) / lastRowCount) + gap)
          : gap + (i % cols) * (cw + gap),
        top: gap + Math.floor(i / cols) * (ch + gap),
      })),
    )
    const pageImg = join(workDir, `grid_${p}.jpg`)
    await sharp({ create: { width: w * 2, height: h * 2, channels: 3, background: '#111111' } }).composite(tiles).jpeg({ quality: 92 }).toFile(pageImg)
    const part = join(workDir, `grid_${p}.mp4`)
    await motionClip(pageImg, part, ratio, per, p % 2 ? 'out' : 'in', quality)
    parts.push(part)
  }
  await concatSame(parts, out, workDir)
}

/** 拼接规格完全相同的片段（不重新编码） */
export async function concatSame(parts: string[], out: string, workDir: string) {
  if (parts.length === 1) {
    copyFileSync(parts[0], out)
    return
  }
  mkdirSync(workDir, { recursive: true })
  const list = join(workDir, `concat_${Date.now()}.txt`)
  writeFileSync(list, parts.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'))
  await ffmpeg(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', out])
}

export interface AssembleOptions {
  transition?: TransitionStyle
  colorGrade?: ColorGrade
  ratio?: Ratio
  quality?: ExportQuality
}

function xfadeName(style: TransitionStyle, index: number): string {
  if (style === 'smooth') return index % 2 === 0 ? 'smoothleft' : 'fadeblack'
  if (style === 'whip') return index % 2 === 0 ? 'wipeleft' : 'slideleft'
  return 'fade'
}

/** 带平滑画面与音频转场的电影级拼接（支持同步注入统一调色） */
export async function concatWithTransitions(
  parts: string[],
  out: string,
  workDir: string,
  opts: AssembleOptions = {},
): Promise<{ totalDuration: number; starts: number[] }> {
  if (!parts.length) throw new Error('没有可以拼接的片段。')
  mkdirSync(workDir, { recursive: true })
  const info = []
  for (const part of parts) info.push(await probe(part))
  const durations = info.map(part => part.duration)
  const trans = opts.transition ?? 'cut'
  const timeline = transitionTimeline(durations, trans)
  const grade = gradeFilter(opts.colorGrade)
  const target = opts.ratio ? canvasSize(opts.ratio, opts.quality) : { w: info[0].width, h: info[0].height }

  if (parts.length === 1 || trans === 'cut') {
    // Reused and newly rendered shots may have different export resolutions.
    // Normalize individual inputs first so the stream-copy concat stays valid.
    const matching: string[] = []
    for (let i = 0; i < parts.length; i++) {
      if (info[i].width !== target.w || info[i].height !== target.h) {
        const resized = join(workDir, `resized_${i}.mp4`)
        await ffmpeg(['-i', parts[i], '-vf', cover(target.w, target.h), ...ENCODE, resized])
        matching.push(resized)
      } else matching.push(parts[i])
    }
    const joined = grade ? join(workDir, 'ungraded.mp4') : out
    await concatSame(matching, joined, workDir)
    if (grade) await ffmpeg(['-i', joined, '-vf', grade, ...ENCODE, '-c:a', 'copy', out])
    return timeline
  }

  const inputs = parts.flatMap(p => ['-i', p])
  const filters: string[] = []
  const normV = `${cover(target.w, target.h)},setpts=PTS-STARTPTS,fps=${FPS},format=yuv420p`
  for (let i = 0; i < parts.length; i++) {
    // Phone videos and reused MP4s may have audio/video tracks of different lengths.
    const duration = durations[i].toFixed(6)
    // Set the rate after padding and trimming as well. xfade requires an explicit CFR link.
    filters.push(`[${i}:v]${normV},tpad=stop_mode=clone:stop=-1,trim=duration=${duration},fps=${FPS}[v${i}]`)
    filters.push(`[${i}:a]aresample=48000,aformat=channel_layouts=stereo,apad,atrim=duration=${duration},asetpts=PTS-STARTPTS[a${i}]`)
  }
  let vPrev = 'v0'
  let aPrev = 'a0'
  for (let i = 1; i < parts.length; i++) {
    const ov = timeline.overlaps[i - 1].toFixed(6)
    const xOffset = timeline.starts[i].toFixed(6)
    const vOut = i === parts.length - 1 ? 'vxf' : `vx${i}`
    const aOut = i === parts.length - 1 ? 'axf' : `ax${i}`
    filters.push(`[${vPrev}][v${i}]xfade=transition=${xfadeName(trans, i - 1)}:duration=${ov}:offset=${xOffset}[${vOut}]`)
    filters.push(`[${aPrev}][a${i}]acrossfade=d=${ov}:c1=tri:c2=tri[${aOut}]`)
    vPrev = vOut
    aPrev = aOut
  }
  if (grade) {
    filters.push(`[${vPrev}]${grade}[vfinal]`)
    vPrev = 'vfinal'
  }
  await ffmpeg([...inputs, '-filter_complex', filters.join(';'), '-map', `[${vPrev}]`, '-map', `[${aPrev}]`, ...ENCODE, out])
  return timeline
}

/** 成片：拼接所有片段；有统一配乐时，镜头原声压低到 30%，配乐结尾淡出 */
export async function assemble(parts: string[], out: string, workDir: string, bgm?: string, opts?: AssembleOptions) {
  mkdirSync(dirname(out), { recursive: true })
  const joined = bgm ? join(workDir, 'joined.mp4') : out
  if (opts) await concatWithTransitions(parts, joined, workDir, opts)
  else await concatSame(parts, joined, workDir)
  if (!bgm) return
  const { duration } = await probe(joined)
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('无法读取合成视频的时长。')
  const sampleRate = 48_000
  const channels = 2
  const targetSamples = Math.ceil(duration * sampleRate)
  const fade = Math.min(2, duration)
  const cycle = join(workDir, 'music-cycle.pcm')
  try {
    // Decode at most one cycle. Bytes give an exact length for formats whose
    // reported duration includes encoder delay or cannot be sought reliably.
    await ffmpeg(['-i', bgm, '-map', '0:a:0', '-t', String(duration),
      '-ac', String(channels), '-ar', String(sampleRate), '-c:a', 'pcm_s16le', '-f', 's16le', cycle])
    const cycleSamples = lstatSync(cycle).size / (2 * channels)
    if (!Number.isInteger(cycleSamples) || cycleSamples <= 0) throw new Error('配乐没有可用的声音数据。')
    const repeats = Math.ceil(targetSamples / cycleSamples) - 1
    const music = [`atrim=end_sample=${targetSamples}`, 'asetpts=N/SR/TB', 'volume=0.9',
      `afade=t=out:st=${duration - fade}:d=${fade}`]
    if (repeats > 0) music.unshift(`aloop=loop=${repeats}:size=${cycleSamples}`)
    await ffmpeg([
      '-i', joined, '-f', 's16le', '-ar', String(sampleRate), '-ac', String(channels), '-i', cycle,
      '-filter_complex', `[0:a]volume=0.3[a0];[1:a]${music.join(',')}[a1];[a0][a1]amix=inputs=2:duration=first:normalize=0[a]`,
      '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-t', String(duration), '-movflags', '+faststart', out,
    ])
  } finally {
    rmSync(cycle, { force: true })
  }
}

// ---------- 字幕与落版 ----------

export type { CaptionStyle }

export interface CaptionEvent {
  start: number
  end: number
  text: string
}

export interface EndCardText {
  start: number
  end: number
  brandHoldSeconds?: number
  slogan: string
  brand: string
  subline: string
}

/** 字体：优先用 app/fonts 里放的字体（服务器上放开源的思源 / Noto 字体）；Mac 上直接用系统自带的宋体和冬青黑体 */
function fontSetup(workDir: string): { dir: string; serif: string; sans: string } {
  const appFonts = join(APP_ROOT, 'fonts')
  if (existsSync(appFonts) && readdirSync(appFonts).length) {
    return { dir: appFonts, serif: process.env.STUDIO_FONT_SERIF ?? 'Noto Serif CJK SC', sans: process.env.STUDIO_FONT_SANS ?? 'Noto Sans CJK SC' }
  }
  const dir = join(workDir, 'fonts')
  mkdirSync(dir, { recursive: true })
  if (platform() !== 'darwin') {
    // Linux：直接用系统里装的思源 / Noto 字体（fontconfig 会自己找到）
    return { dir, serif: process.env.STUDIO_FONT_SERIF ?? 'Noto Serif CJK SC', sans: process.env.STUDIO_FONT_SANS ?? 'Noto Sans CJK SC' }
  }
  const mac = ['/System/Library/Fonts/Supplemental/Songti.ttc', '/System/Library/Fonts/Hiragino Sans GB.ttc']
  for (const f of mac) {
    const link = join(dir, f.split('/').pop()!)
    if (existsSync(f) && !existsSync(link)) symlinkSync(f, link)
  }
  return { dir, serif: 'Songti SC', sans: 'Hiragino Sans GB' }
}

const assTime = (t: number) => {
  const cs = Math.max(0, Math.round(t * 100))
  const h = Math.floor(cs / 360000)
  const m = Math.floor((cs % 360000) / 6000)
  const s = Math.floor((cs % 6000) / 100)
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`
}
const assText = (t: string) => t.replace(/\\/g, '＼').replace(/[{}]/g, '').replace(/\r?\n/g, '\\N')

/** 把字幕和落版文字写成 ASS 字幕文件（5 种风格 + 抖音/小红书平台防遮挡安全区） */
function buildAss(
  ratio: Ratio,
  style: CaptionStyle,
  fonts: { serif: string; sans: string },
  captions: CaptionEvent[],
  end?: EndCardText,
  opts: { quality?: ExportQuality; safeZone?: boolean } = {},
) {
  const { w, h } = canvasSize(ratio, opts.quality)
  const base = Math.min(w, h)
  const landscape = w > h
  // 抖音 / 小红书竖屏底部 24% 常被标题文案与进度条遮挡，右侧 13% 被点赞按钮遮挡
  const marginV = Math.round(h * (landscape ? 0.1 : opts.safeZone ? 0.25 : 0.17))
  const marginR = !landscape && opts.safeZone ? Math.round(w * 0.14) : 60
  const marginL = !landscape && opts.safeZone ? Math.round(w * 0.08) : 60
  const cinemaSize = Math.round(base * 0.062)
  const boldSize = Math.round(base * 0.078)
  const editorialSize = Math.round(base * 0.056)
  const kineticSize = Math.round(base * 0.082)
  const tagSize = Math.round(base * 0.052)

  const lines = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${w}`,
    `PlayResY: ${h}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Cinema,${fonts.serif},${cinemaSize},&H00F4F4F4,&H000000FF,&H40000000,&H80000000,0,0,0,0,100,100,${Math.round(base * 0.006)},0,1,2.6,1.5,2,${marginL},${marginR},${marginV},1`,
    `Style: Bold,${fonts.sans},${boldSize},&H00FFFFFF,&H000000FF,&H00101010,&H96000000,1,0,0,0,100,100,1,0,1,${Math.round(base * 0.006)},0,2,${marginL},${marginR},${marginV},1`,
    `Style: Editorial,${fonts.serif},${editorialSize},&H00FAFAFA,&H000000FF,&H55121212,&H60000000,0,0,0,0,100,100,${Math.round(base * 0.011)},0,1,1.6,1.2,2,${marginL},${marginR},${marginV},1`,
    `Style: Kinetic,${fonts.sans},${kineticSize},&H00FFFFFF,&H0000E5FF,&H00141414,&HA0000000,1,0,0,0,100,100,1.5,0,1,${Math.round(base * 0.007)},2,2,${marginL},${marginR},${marginV},1`,
    `Style: MinimalTag,${fonts.sans},${tagSize},&H00FFFFFF,&H000000FF,&H66141414,&H66141414,0,0,0,0,100,100,2,0,3,10,0,2,${marginL},${marginR},${marginV},1`,
    `Style: Slogan,${fonts.serif},${Math.round(base * 0.09)},&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,${Math.round(base * 0.012)},0,1,0,1,5,60,60,0,1`,
    `Style: Brand,${fonts.sans},${Math.round(base * 0.048)},&H00F0F0F0,&H000000FF,&H00000000,&H00000000,1,0,0,0,100,100,${Math.round(base * 0.01)},0,1,0,0,5,60,60,0,1`,
    `Style: Sub,${fonts.sans},${Math.round(base * 0.034)},&H00C8C8C8,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,2,0,1,0,0,5,60,60,0,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ]
  const styleMap: Record<CaptionStyle, { name: string; fx: string }> = {
    cinema: { name: 'Cinema', fx: '{\\fad(350,250)\\blur4}' },
    bold: { name: 'Bold', fx: '{\\fad(120,120)}' },
    editorial: { name: 'Editorial', fx: '{\\fad(420,280)\\blur2}' },
    kinetic: { name: 'Kinetic', fx: '{\\fad(90,100)\\fscx88\\fscy88\\t(0,160,\\fscx103\\fscy103)\\t(160,260,\\fscx100\\fscy100)}' },
    minimal_tag: { name: 'MinimalTag', fx: '{\\fad(200,180)}' },
  }
  const chosen = styleMap[style] ?? styleMap.cinema
  for (const c of captions) {
    if (!c.text.trim() || c.end - c.start < 0.4) continue
    lines.push(`Dialogue: 0,${assTime(c.start)},${assTime(c.end)},${chosen.name},,0,0,0,,${chosen.fx}${assText(c.text)}`)
  }
  if (end) {
    const cx = Math.round(w / 2)
    const s = assTime(end.start + 0.2)
    const e = assTime(end.end)
    const copyEnd = assTime(end.end - (end.brand.trim() ? end.brandHoldSeconds || 0 : 0))
    const hasSlogan = Boolean(end.slogan.trim())
    let y = Math.round(h * (hasSlogan ? 0.44 : 0.48))
    if (hasSlogan) {
      lines.push(`Dialogue: 0,${s},${copyEnd},Slogan,,0,0,0,,{\\pos(${cx},${y})\\fad(700,0)\\fscx96\\fscy96\\t(0,650,\\fscx100\\fscy100)}${assText(end.slogan)}`)
      y += Math.round(base * 0.12)
    }
    if (end.brand.trim()) {
      lines.push(`Dialogue: 0,${assTime(end.start + 0.6)},${e},Brand,,0,0,0,,{\\pos(${cx},${y})\\fad(600,0)}${assText(end.brand)}`)
      y += Math.round(base * 0.07)
    }
    if (end.subline.trim()) {
      lines.push(`Dialogue: 0,${assTime(end.start + 0.9)},${copyEnd},Sub,,0,0,0,,{\\pos(${cx},${y})\\fad(600,0)}${assText(end.subline)}`)
    }
  }
  return lines.join('\n') + '\n'
}

/** 把字幕和落版文字烧进画面（声音原样保留） */
export async function burnCaptions(
  input: string,
  out: string,
  ratio: Ratio,
  style: CaptionStyle,
  captions: CaptionEvent[],
  end: EndCardText | undefined,
  workDir: string,
  opts: { quality?: ExportQuality; safeZone?: boolean } = {},
) {
  mkdirSync(workDir, { recursive: true })
  const fonts = fontSetup(workDir)
  writeFileSync(join(workDir, 'captions.ass'), buildAss(ratio, style, fonts, captions, end, opts))
  // 在工作目录里运行，用相对路径，避开路径里的空格和中文在滤镜参数中的转义问题
  const fontsRel = relative(workDir, fonts.dir) || '.'
  await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-vf', `ass=captions.ass:fontsdir=${fontsRel}`, '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart', out], { cwd: workDir, timeoutMs: 20 * 60_000 })
}

/** 落版画面：取上一个镜头的最后一帧，模糊、压暗，再加缓慢推近 */
export async function endCardBackground(lastClip: string, out: string, ratio: Ratio, duration: number, workDir: string, quality: ExportQuality = '720p') {
  mkdirSync(workDir, { recursive: true })
  const frame = join(workDir, 'endcard_frame.jpg')
  await ffmpeg(['-sseof', '-0.2', '-i', lastClip, '-frames:v', '1', '-q:v', '2', frame])
  const bg = join(workDir, 'endcard_bg.jpg')
  await sharp(frame).blur(28).modulate({ brightness: 0.42, saturation: 0.8 }).jpeg({ quality: 92 }).toFile(bg)
  await motionClip(bg, out, ratio, duration, 'in', quality)
}

/** 视频截一帧做封面 / 预览 */
export async function frameAt(video: string, t: number, outJpg: string) {
  await ffmpeg(['-ss', String(t), '-i', video, '-frames:v', '1', '-vf', 'scale=480:-2', outJpg])
}

export const fileExists = existsSync
