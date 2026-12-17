import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { platform } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import ffmpegPath from 'ffmpeg-static'
import ffprobeStatic from 'ffprobe-static'
import sharp from 'sharp'
import { TRIAL_FPS } from '../../shared/trialTiming.js'
import { APP_ROOT } from './config.js'
import { canvasSize, gradeFilter, inspectProductionVideo, run, type CaptionStyle } from './media.js'
import type { ColorGrade, Ratio } from './types.js'

export { TRIAL_FPS }
const sampleRate = 48_000
const samplesPerFrame = sampleRate / TRIAL_FPS
const ratios = ['9:16', '16:9', '1:1', '3:4', '4:3']
const bundledFfmpeg = ffmpegPath as unknown as string | null
const ffmpeg = process.env.FFMPEG_PATH || (bundledFfmpeg && existsSync(bundledFfmpeg) ? bundledFfmpeg : 'ffmpeg')
const ffprobe = process.env.FFPROBE_PATH || ffprobeStatic.path || 'ffprobe'
const encodeVideo = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-pix_fmt', 'yuv420p', '-threads:v', '2', '-r:v', '24', '-fps_mode:v', 'cfr']
// Trial timeline pictures are random-access H.264. The unmodified vendor source keeps its original codec.
const encodeTimelineVideo = [...encodeVideo, '-profile:v', 'baseline', '-level:v', '3.2',
  '-g', '1', '-bf', '0', '-sc_threshold', '0', '-maxrate:v', '8M', '-bufsize:v', '8M']
const encodeAudio = ['-c:a', 'aac', '-b:a', '192k', '-ar', String(sampleRate), '-ac', '2']
const mp4 = ['-video_track_timescale', '24000', '-movie_timescale', String(sampleRate), '-movflags', '+faststart']
const localVideo = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm', '-threads', '1', '-max_pixels', '16777216']

function dimensions(ratio: string) {
  if (!ratios.includes(ratio)) throw new Error('画幅无效')
  return canvasSize(ratio as Ratio)
}

function framesInRange(n: number, minimum: number, maximum: number) {
  if (!Number.isSafeInteger(n) || n < minimum || n > maximum) throw new Error('帧范围无效')
}

function render(args: string[], cwd: string, uploaded = false, timeoutMs: number = 180_000) {
  return run(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-filter_threads', '1',
    '-filter_complex_threads', '1', ...(uploaded ? ['-timelimit','30','-max_alloc','134217728'] : []), ...args], { cwd, timeoutMs })
}

interface StreamInfo {
  codec_type: string; codec_name?: string; width?: number; height?: number; pix_fmt?: string
  start_time?: string; duration_ts?: number; time_base?: string; duration?: string; nb_frames?: string
  avg_frame_rate?: string; r_frame_rate?: string
}
function timeBase(fraction?: string) {
  const [numerator, denominator] = (fraction || '').split('/').map(Number)
  return denominator > 0 ? numerator / denominator : NaN
}

async function inspect(file: string) {
  const { stdout } = await run(ffprobe, ['-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm',
    '-show_entries', 'stream=codec_type,codec_name,width,height,pix_fmt,start_time,duration_ts,time_base,duration,nb_frames,avg_frame_rate,r_frame_rate:format=duration',
    '-of', 'json', resolve(file)], { timeoutMs: 10_000 })
  const info = JSON.parse(stdout) as { streams: StreamInfo[]; format: { duration?: string } }
  const video = info.streams.find(s => s.codec_type === 'video')
  const audio = info.streams.find(s => s.codec_type === 'audio')
  if (!video?.width || !video.height || video.width * video.height > 16_777_216) throw new Error('视频没有可用画面或尺寸超限')
  const ticks = Number(video.duration_ts) * timeBase(video.time_base)
  const streamDuration = Number(video.duration)
  let seconds = Number.isFinite(ticks) && ticks > 0 ? ticks : streamDuration > 0 ? streamDuration : Number(info.format.duration)
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 602) throw new Error('媒体时长无效')
  // MP4 stream duration can omit the last VFR presentation interval when B-frames reorder DTS.
  // Read bounded packet timestamps without decoding pictures.
  if (timeBase(video.r_frame_rate) !== timeBase(video.avg_frame_rate)) {
    const origin = Number(video.start_time) || 0
    const tail = await run(ffprobe, ['-v','error','-protocol_whitelist','file','-format_whitelist','mov,matroska,webm',
      '-select_streams','v:0','-read_intervals','%+#72001','-show_packets','-show_entries','packet=pts_time,duration_time',
      '-of','csv=p=0',resolve(file)], {timeoutMs:8000})
    const packets = tail.stdout.trim().split('\n')
    if (!tail.stdout.trim() || packets.length > 72000) throw new Error('可变帧率视频无法在处理上限内检查')
    for (const row of packets) {
      const [pts, duration] = row.split(',').map(Number)
      if (Number.isFinite(pts) && duration > 0) seconds = Math.max(seconds, pts + duration - origin)
    }
    if (seconds > 602) throw new Error('媒体时长超出限制')
  }
  return { frames: Math.round(seconds * TRIAL_FPS), video, audio }
}

/** Number of slots on the 24 fps editing timeline, including for VFR and non-24 fps originals. */
export async function countFrames(file: string) {
  return (await inspect(file)).frames
}

/** Measure actual video presentation packets; an overlong soundtrack does not provide additional pictures. */
export async function localTrialSourceFrames(file: string) {
  const header = await inspectProductionVideo(file)
  const { stdout } = await run(ffprobe, ['-v','error','-protocol_whitelist','file','-format_whitelist','mov,matroska,webm',
    '-max_streams','16','-probesize','2000000','-analyzeduration','3000000','-select_streams','v:0',
    '-read_intervals','%+#4801','-show_packets','-show_entries','packet=pts_time,duration_time','-of','csv=p=0',resolve(file)], {timeoutMs:8000})
  const times = stdout.trim().split('\n').map(line => line.split(',').map(Number))
    .filter(([pts]) => Number.isFinite(pts)).sort(([a],[b]) => a-b)
  if (!stdout.trim() || !times.length) throw new Error('本地原片缺少可读画面')
  const origin = times[0][0]
  const last = times.at(-1)!
  // Some WebM files omit the final packet duration. Use its previous frame interval, capped by the actual container.
  const lastInterval = times.length>1 ? last[0]-times[times.length-2][0] : 0
  const end = Math.max(...times.map(([pts,d])=>pts+(Number.isFinite(d) && d>0 ? d : 0)),
    last[0]+(last[1]>0 ? last[1] : Math.max(0,lastInterval)))
  const seconds = Math.min(header.duration, end-origin)
  return Math.max(0,Math.min(15*TRIAL_FPS,Math.floor((seconds+0.00005)*TRIAL_FPS)))
}

async function verifyOutput(file: string, frames: number) {
  const info = await inspect(file)
  if (info.frames !== frames || Number(info.video.nb_frames) !== frames || timeBase(info.video.avg_frame_rate) !== TRIAL_FPS)
    throw new Error('输出画面未覆盖所选帧范围（预计 ' + frames + '，检测到 ' + info.video.nb_frames + '，时间线 ' + info.frames + '，帧率 ' + info.video.avg_frame_rate + '）')
  const audio = info.audio
  if (!audio || audio.codec_name !== 'aac') throw new Error('输出缺少标准音轨')
  const samples = Math.round(Number(audio.duration_ts) * timeBase(audio.time_base) * sampleRate)
  if (Number(info.video.start_time) !== 0 || Number(audio.start_time) !== 0 || samples !== frames * samplesPerFrame)
    throw new Error('输出音轨与画面时间线不一致')
}

async function staged(out: string, generate: (folder: string, file: string) => Promise<void>) {
  const target = resolve(out)
  await mkdir(dirname(target), { recursive: true })
  const folder = await mkdtemp(join(dirname(target), '.trial-render-'))
  try {
    const temp = join(folder, 'result.mp4')
    await generate(folder, temp)
    await rename(temp, target)
  } catch (e) {
    console.error(`Failed to stage file: ${target}`, e)
    throw e
  } finally {
    try {
      await rm(folder, { recursive: true, force: true })
    } catch (e) {
      console.error(`Failed to clean up temp directory: ${folder}`, e)
    }
  }
}

/** Synthetic provider for offline runs. The mosaic contains only this shot's confirmed still-image inputs. */
export async function renderOfflineSource(o: { out: string; images: string[]; prompt: string; seconds: number; ratio: string }) {
  if (!Number.isSafeInteger(o.seconds) || o.seconds < 4 || o.seconds > 15 || o.images.length > 9) throw new Error('离线镜头参数无效')
  const size = dimensions(o.ratio)
  const w = Math.round(size.w / 4) * 2, h = Math.round(size.h / 4) * 2
  const digest = createHash('sha256').update(o.prompt).digest()
  await staged(o.out, async (dir, temp) => {
    const columns = Math.ceil(Math.sqrt(o.images.length || 1))
    const rows = Math.ceil((o.images.length || 1) / columns)
    const cells: {input: Buffer; top: number; left: number}[] = []
    for (const [index, path] of o.images.entries()) {
      const x = index % columns, y = Math.floor(index / columns)
      const left = Math.floor(x * w / columns), top = Math.floor(y * h / rows)
      const width = Math.floor((x + 1) * w / columns) - left, height = Math.floor((y + 1) * h / rows) - top
      const input = await sharp(path, { limitInputPixels: 36_000_000, pages: 1 }).rotate().resize(width, height, {fit:'cover'}).png().toBuffer()
      cells.push({ input, top, left })
    }
    const background = '#' + digest.subarray(0, 3).toString('hex')
    const canvas = sharp({ create: { width: w, height: h, channels: 3, background } })
    if (cells.length) canvas.composite(cells)
    await canvas.jpeg().toFile(join(dir, 'reference.jpg'))
    const frames = o.seconds * TRIAL_FPS
    const zoom = (digest[0] % 2 ? '1.09-0.09' : '1+0.09') + '*on/' + Math.max(1, frames - 1)
    const move = 'zoompan=z=' + zoom + ':x=iw/2-iw/zoom/2:y=ih/2-ih/zoom/2:d=' + frames + ':s=' + w + 'x' + h + ':fps=24,setsar=1'
    await render(['-i', 'reference.jpg', '-f', 'lavfi', '-t', String(o.seconds), '-i', 'anullsrc=r=48000:cl=stereo',
      '-map', '0:v:0', '-map', '1:a:0', '-vf', move, ...encodeVideo, ...encodeAudio, ...mp4, temp], dir)
    await verifyOutput(temp, frames)
  })
}

export type TrialCrop = 'fit' | 'cover' | 'close' | number
function framing(w: number, h: number, crop?: TrialCrop) {
  if (crop === 'fit') return 'scale=' + w + ':' + h + ':force_original_aspect_ratio=decrease:force_divisible_by=2,pad=' + w + ':' + h + ':(ow-iw)/2:(oh-ih)/2,setsar=1'
  const zoom = crop === 'close' ? 1.2 : typeof crop === 'number' ? crop : 1
  if (!Number.isFinite(zoom) || zoom < 1 || zoom > 2) throw new Error('画幅裁剪比例无效')
  const sw = Math.ceil(w * zoom / 2) * 2, sh = Math.ceil(h * zoom / 2) * 2
  return 'scale=' + sw + ':' + sh + ':force_original_aspect_ratio=increase:force_divisible_by=2,crop=' + w + ':' + h + ',setsar=1'
}

const assSafe = (s: string) => s.replace(/\\/g, '＼').replace(/\{/g, '｛').replace(/\}/g, '｝').replace(/\r\n?|\n/g, '\\N').replace(/[\x00-\x08\x0b-\x1f]/g, '')

async function linkFonts(dir: string): Promise<{ arg: string; serif: string; sans: string }> {
  const bundled = join(APP_ROOT, 'fonts')
  if (existsSync(bundled)) {
    await symlink(bundled, join(dir, 'fonts'))
    return { arg: ':fontsdir=fonts', serif: process.env.STUDIO_FONT_SERIF ?? 'Noto Serif CJK SC', sans: process.env.STUDIO_FONT_SANS ?? 'Noto Sans CJK SC' }
  }
  if (platform() === 'darwin') {
    const folder = join(dir, 'fonts')
    await mkdir(folder, { recursive: true })
    for (const f of ['/System/Library/Fonts/Supplemental/Songti.ttc', '/System/Library/Fonts/Hiragino Sans GB.ttc']) {
      if (existsSync(f)) await symlink(f, join(folder, f.split('/').pop()!)).catch(() => undefined)
    }
    return { arg: ':fontsdir=fonts', serif: 'Songti SC', sans: 'Hiragino Sans GB' }
  }
  return { arg: '', serif: process.env.STUDIO_FONT_SERIF ?? 'Noto Serif CJK SC', sans: process.env.STUDIO_FONT_SANS ?? 'Noto Sans CJK SC' }
}

function subtitleFile(caption: string, w: number, h: number, style: CaptionStyle = 'cinema', fonts = { serif: 'Noto Sans CJK SC', sans: 'Noto Sans CJK SC' }) {
  if (caption.length > 2000) throw new Error('字幕过长')
  const text = assSafe(caption)
  const bold = style === 'bold'
  const fontSize = Math.round(Math.min(w, h) * (bold ? .062 : .052))
  const fontName = bold ? fonts.sans : fonts.serif
  return '[Script Info]\nScriptType: v4.00+\nPlayResX: ' + w + '\nPlayResY: ' + h + '\nWrapStyle: 0\n' +
    '[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n' +
    'Style: Caption,' + fontName + ',' + fontSize + ',&H00FFFFFF,&H00FFFFFF,&H00202020,&H80000000,' + (bold ? '1' : '0') + ',0,0,0,100,100,0,0,1,' + (bold ? '2.6' : '2') + ',1,2,30,30,' + Math.round(h * .08) + ',1\n' +
    '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.00,0:10:02.00,Caption,,0,0,0,,' + text + '\n'
}

function endCardSubtitleFile(w: number, h: number, fonts: { serif: string; sans: string }, brand?: string, endLine?: string) {
  const base = Math.min(w, h), cx = Math.round(w / 2)
  const b = (brand ?? '').trim(), l = (endLine ?? '').trim()
  const both = Boolean(b && l)
  const events: string[] = []
  if (b) events.push(`Dialogue: 0,0:00:00.12,0:10:02.00,Brand,,0,0,0,,{\\pos(${cx},${Math.round(h * (both ? 0.46 : 0.5))})\\fad(360,0)}${assSafe(b)}`)
  if (l) events.push(`Dialogue: 0,0:00:00.28,0:10:02.00,EndLine,,0,0,0,,{\\pos(${cx},${Math.round(h * (both ? 0.56 : 0.5))})\\fad(420,0)}${assSafe(l)}`)
  return '[Script Info]\nScriptType: v4.00+\nPlayResX: ' + w + '\nPlayResY: ' + h + '\nWrapStyle: 0\nScaledBorderAndShadow: yes\n' +
    '[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n' +
    'Style: Brand,' + fonts.serif + ',' + Math.round(base * 0.068) + ',&H00F8F8F8,&H000000FF,&H30000000,&H00000000,1,0,0,0,100,100,' + Math.round(base * 0.008) + ',0,1,1.5,1,5,50,50,0,1\n' +
    'Style: EndLine,' + fonts.sans + ',' + Math.round(base * 0.04) + ',&H00DCDCDC,&H000000FF,&H30000000,&H00000000,0,0,0,0,100,100,2,0,1,1,0.5,5,50,50,0,1\n' +
    '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n' + events.join('\n') + '\n'
}

export async function extractTrialFrame(source: string, frame: number, out: string) {
  const info = await inspect(source)
  framesInRange(frame, 0, info.frames - 1)
  const folder = dirname(resolve(out))
  await mkdir(folder, {recursive:true})
  // Normalize before selecting. Seeking by seconds on a VFR stream can pick a different frame.
  const vf = 'setpts=PTS-STARTPTS,fps=24:start_time=0,trim=start_frame=' + frame + ':end_frame=' + (frame + 1) + ',scale=640:640:force_original_aspect_ratio=decrease'
  await render([...localVideo, '-i', resolve(source), '-map', '0:v:0', '-an', '-vf', vf, '-frames:v', '1', '-threads:v', '1',
    '-q:v', '2', '-update', '1', '-f', 'image2', '-c:v', 'mjpeg', resolve(out)], folder)
  if (!(await stat(out)).size) throw new Error('未能读取所选源帧')
}

export interface RenderTrialShot {
  source: string; out: string; poster?: string; sourceStartFrame: number; frames: number; ratio: string
  caption?: string; captionStyle?: CaptionStyle; crop?: TrialCrop; audioSource?: string; audioStartFrame?: number
  uploaded?: boolean; mute?: boolean; effectRange?: { startFrame: number; endFrame: number }
}

export async function renderShot(o: RenderTrialShot) {
  const { w, h } = dimensions(o.ratio)
  const source = await inspect(o.source)
  framesInRange(o.frames, 1, 15 * TRIAL_FPS)
  framesInRange(o.sourceStartFrame, 0, source.frames - o.frames)
  const audio = o.audioSource ? await inspect(o.audioSource) : source
  const audioStart = o.audioStartFrame ?? o.sourceStartFrame
  framesInRange(audioStart, 0, audio.frames - o.frames)
  await staged(o.out, async (dir, temp) => {
    const bounds = o.uploaded ? ['-max_streams','16','-probesize','2000000','-analyzeduration','3000000',
      '-t',String((o.sourceStartFrame+o.frames+2)/TRIAL_FPS)] : []
    const inputs = [...localVideo, ...bounds, '-i', resolve(o.source)]
    let audioMap = '0:a:0'
    if (audio.audio && o.audioSource) {
      inputs.push(...localVideo, '-i', resolve(o.audioSource))
      audioMap = '1:a:0'
    } else if (!audio.audio) {
      inputs.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo')
      audioMap = '1:a:0'
    }

    const range = o.effectRange
    if (range) {
      framesInRange(range.startFrame, 0, o.frames - 1)
      framesInRange(range.endFrame, range.startFrame + 1, o.frames)
    }
    const timeline = ['setpts=PTS-STARTPTS','fps=24:start_time=0',
      'trim=start_frame=' + o.sourceStartFrame + ':end_frame=' + (o.sourceStartFrame + o.frames),
      'settb=1/24', 'setpts=N']
    const picture = [framing(w, h, o.crop)]
    if (o.caption?.trim()) {
      const fonts = await linkFonts(dir)
      await writeFile(join(dir, 'caption.ass'), subtitleFile(o.caption, w, h, o.captionStyle, fonts), 'utf8')
      picture.push('ass=caption.ass' + fonts.arg)
    }
    const audioShift = Math.round(((Number(audio.audio?.start_time) || 0) - (Number(audio.video.start_time) || 0)) * sampleRate)
    const sound = ['aresample=48000', 'aformat=channel_layouts=stereo']
    if (audio.audio && audioShift > 0) sound.push('adelay=' + audioShift + 'S:all=1')
    if (audio.audio && audioShift < 0) sound.push('atrim=start_sample=' + -audioShift)
    const audioEnd = (audioStart + o.frames) * samplesPerFrame
    sound.push('apad=whole_len=' + audioEnd, 'atrim=start_sample=' + (audioStart * samplesPerFrame) + ':end_sample=' + audioEnd, 'asetpts=N/SR/TB')
    if (o.mute) {
      if (range) {
        const muteIf = 'if(between(n,' + range.startFrame * samplesPerFrame + ',' + (range.endFrame * samplesPerFrame - 1) + '),0,val('
        sound.push("aeval=exprs='" + muteIf + "0))|" + muteIf + "1))':c=stereo")
      } else sound.push('volume=0')
    }
    let visual = '[0:v:0]' + [...timeline, ...picture].join(',') + '[v]'
    if (range && (o.caption?.trim() || o.crop)) {
      visual = '[0:v:0]' + timeline.join(',') + ',split[plain][edit];[plain]' + framing(w,h) + '[before];[edit]' +
        picture.join(',') + "[effect];[before][effect]overlay=enable='between(n," + range.startFrame + ',' + (range.endFrame - 1) + ")'[v]"
    }
    const filter = visual + ';[' + audioMap + ']' + sound.join(',') + '[a]'
    const timeoutMs = o.frames * 200 + 10_000
    await render([...inputs, '-filter_complex', filter, '-map','[v]','-map','[a]', ...encodeTimelineVideo, ...encodeAudio, ...mp4, temp], dir, o.uploaded, timeoutMs)
    await verifyOutput(temp, o.frames)
    if (o.poster) await extractTrialFrame(temp, 0, o.poster)
  })
}

/** Copy independently decodable picture packets from a normalized short shot.
 * Older long-GOP or nonstandard sources return false without creating an output file. */
export async function sliceTrialPicture(source: string, startFrame: number, frames: number, out: string): Promise<boolean> {
  const path = resolve(source)
  const { video, audio, frames: total } = await inspect(path)
  framesInRange(frames, 1, 15 * TRIAL_FPS)
  framesInRange(startFrame, 0, total - frames)
  if (total > 15 * TRIAL_FPS || video.codec_name !== 'h264' || video.pix_fmt !== 'yuv420p' ||
      Number(video.nb_frames) !== total || video.time_base !== '1/24000' || video.avg_frame_rate !== '24/1' ||
      audio?.codec_name !== 'aac' || audio.time_base !== '1/48000') return false

  const packets = await run(ffprobe, ['-v','error','-protocol_whitelist','file','-format_whitelist','mov',
    '-select_streams','v:0','-read_intervals','%+#361','-show_packets','-show_entries','packet=flags,pts,dts',
    '-of','json',path], {timeoutMs:8000})
  const entries = JSON.parse(packets.stdout).packets as {flags:string; pts:number; dts:number}[] | undefined
  if (entries?.length !== total || !entries.every((p,i) => p.flags.includes('K') && p.pts === i*1000 && p.dts === p.pts)) return false

  const end = startFrame + frames
  await staged(out, async (dir, temp) => {
    // amount=0 leaves the bitstream untouched. setts rebases only the surviving packets.
    const keep = "noise=amount=0:drop='lt(n," + startFrame + ')+gte(n,' + end + ")',setts=pts=N*1000:dts=N*1000:duration=1000:time_base=1/24000"
    const cutAudio = 'atrim=start_sample=' + startFrame*samplesPerFrame + ':end_sample=' + end*samplesPerFrame + ',asetpts=N/SR/TB'
    await render([...localVideo, '-i',path,'-map','0:v:0','-c:v','copy','-bsf:v',keep,
      '-map','0:a:0','-af',cutAudio,...encodeAudio,...mp4,temp],dir)
    await verifyOutput(temp,frames)
  })
  return true
}

/** Render a 24fps blurred tail endcard from the final shot's last frame, overlaid with brand & endLine. */
export async function renderTrialEndCard(o: { lastClip: string; out: string; frames: number; ratio: string; brand?: string; endLine?: string }) {
  const { w, h } = dimensions(o.ratio)
  framesInRange(o.frames, 24, 6 * TRIAL_FPS)
  const last = await inspect(o.lastClip)
  await staged(o.out, async (dir, temp) => {
    const still = join(dir, 'last.jpg'), bg = join(dir, 'bg.jpg')
    await extractTrialFrame(o.lastClip, Math.max(0, last.frames - 1), still)
    await sharp(still).resize(w, h, { fit: 'cover' }).blur(24).modulate({ brightness: 0.42, saturation: 0.82 }).jpeg({ quality: 90 }).toFile(bg)
    const fonts = await linkFonts(dir)
    await writeFile(join(dir, 'endcard.ass'), endCardSubtitleFile(w, h, fonts, o.brand, o.endLine), 'utf8')
    const totalSamples = o.frames * samplesPerFrame
    const move = "zoompan=z='1+0.06*on/" + Math.max(1, o.frames - 1) + "':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=" + o.frames + ':s=' + w + 'x' + h + ':fps=24,setsar=1,ass=endcard.ass' + fonts.arg
    const silence = 'apad=whole_len=' + totalSamples + ',atrim=end_sample=' + totalSamples + ',asetpts=N/SR/TB'
    await render(['-i', 'bg.jpg', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
      '-filter_complex', '[0:v:0]' + move + '[v];[1:a:0]' + silence + '[a]',
      '-map', '[v]', '-map', '[a]', ...encodeTimelineVideo, ...encodeAudio, ...mp4, temp], dir)
    await verifyOutput(temp, o.frames)
  })
}

export async function assembleTrial(o: { parts: string[]; out: string; frames: number; ratio: string; audioMaster?: string; bgmPath?: string; colorGrade?: ColorGrade }) {
  const { w,h } = dimensions(o.ratio)
  framesInRange(o.frames, 1, 600 * TRIAL_FPS)
  if (!o.parts.length || o.parts.length > 64) throw new Error('镜头数量无效')
  await staged(o.out, async (dir, temp) => {
    const lengths: number[] = []
    const list = ['ffconcat version 1.0']
    const audioInputs: string[] = [], audioFilters: string[] = []
    for (const [i, part] of o.parts.entries()) {
      const src = resolve(part), clip = await inspect(src)
      if (clip.video.width !== w || clip.video.height !== h || clip.video.codec_name !== 'h264' || !clip.audio ||
          Number(clip.video.nb_frames) !== clip.frames || timeBase(clip.video.avg_frame_rate) !== TRIAL_FPS) throw new Error('镜头尚未统一画幅、帧率或音轨')
      const name = 'shot' + i + '.mp4'
      await symlink(src, join(dir, name))
      list.push('file ' + name, 'duration ' + (clip.frames / TRIAL_FPS).toFixed(9))
      lengths.push(clip.frames)
      if (!o.audioMaster) {
        audioInputs.push(...localVideo, '-i', name)
        const samples = clip.frames * samplesPerFrame
        // Trim AAC's trailing encoder padding separately, and add a tiny 40ms edge fade at internal joins
        // so consecutive shots never click or pop while keeping sample counts 100% frame-exact.
        const segSec = clip.frames / TRIAL_FPS
        const joinFade: string[] = []
        if (o.parts.length > 1 && clip.frames >= 6) {
          if (i > 0) joinFade.push('afade=t=in:st=0:d=0.04')
          if (i < o.parts.length - 1) joinFade.push('afade=t=out:st=' + Math.max(0, segSec - 0.04).toFixed(4) + ':d=0.04')
        }
        const fadeChain = joinFade.length ? ',' + joinFade.join(',') : ''
        audioFilters.push('[' + (i + 1) + ':a:0]aresample=48000,aformat=channel_layouts=stereo,apad=whole_len=' + samples +
          ',atrim=end_sample=' + samples + ',asetpts=N/SR/TB' + fadeChain + '[a' + i + ']')
      }
    }
    if (lengths.reduce((sum, n) => sum + n, 0) !== o.frames) throw new Error('镜头总帧数与时间线不符')
    await writeFile(join(dir, 'list.ffconcat'), list.join('\n') + '\n')
    const args = ['-copyts', '-f', 'concat', '-safe', '1', '-protocol_whitelist', 'file', '-i', 'list.ffconcat']
    if (o.audioMaster) {
      const audio = await inspect(o.audioMaster)
      if (!audio.audio || audio.frames !== o.frames) throw new Error('引用的原声版本与成片时长不符')
      args.push(...localVideo, '-i', resolve(o.audioMaster), '-map', '0:v:0', '-map', '1:a:0', '-c:a', 'copy')
    } else if (o.bgmPath) {
      const totalSamples = o.frames * samplesPerFrame
      const durationSeconds = o.frames / TRIAL_FPS
      const cycle = join(dir, 'bgm-cycle.pcm')
      await render(['-protocol_whitelist', 'file', '-threads', '1', '-i', resolve(o.bgmPath), '-map', '0:a:0',
        '-t', String(Math.ceil(durationSeconds) + 1), '-ac', '2', '-ar', String(sampleRate), '-c:a', 'pcm_s16le', '-f', 's16le', cycle], dir)
      const cycleSamples = Math.floor((await stat(cycle)).size / 4)
      if (cycleSamples <= 0) throw new Error('配乐没有可用的声音数据')
      const repeats = Math.max(0, Math.ceil(totalSamples / cycleSamples) - 1)
      const fade = Math.min(1.5, durationSeconds / 2)
      const bgmIdx = lengths.length + 1
      audioInputs.push('-f', 's16le', '-ar', String(sampleRate), '-ac', '2', '-i', 'bgm-cycle.pcm')
      audioFilters.push(lengths.map((_, i) => '[a' + i + ']').join('') + 'concat=n=' + lengths.length + ':v=0:a=1,volume=0.3[voice]')
      audioFilters.push('[' + bgmIdx + ':a:0]' + (repeats > 0 ? 'aloop=loop=' + repeats + ':size=' + cycleSamples + ',' : '') +
        'atrim=end_sample=' + totalSamples + ',asetpts=N/SR/TB,volume=0.85,afade=t=out:st=' + Math.max(0, durationSeconds - fade).toFixed(4) + ':d=' + fade.toFixed(4) + '[bgm]')
      audioFilters.push('[voice][bgm]amix=inputs=2:duration=first:normalize=0,apad=whole_len=' + totalSamples + ',atrim=end_sample=' + totalSamples + ',asetpts=N/SR/TB[audio]')
      args.push(...audioInputs, '-filter_complex', audioFilters.join(';'), '-map', '0:v:0', '-map', '[audio]', ...encodeAudio)
    } else {
      audioFilters.push(lengths.map((_,i) => '[a' + i + ']').join('') + 'concat=n=' + lengths.length + ':v=0:a=1[audio]')
      args.push(...audioInputs, '-filter_complex', audioFilters.join(';'), '-map', '0:v:0', '-map', '[audio]', ...encodeAudio)
    }
    const grade = gradeFilter(o.colorGrade)
    if (grade) {
      // Apply lightweight full-film color grading across all shots to unify AI camera color drift.
      await render([...args, '-vf', grade, ...encodeTimelineVideo, ...mp4, temp], dir)
    } else {
      // Stream-copy the approved pictures. An unchanged shot has the same encoded packets in A and B.
      await render([...args, '-c:v', 'copy', ...mp4, temp], dir)
    }
    await verifyOutput(temp, o.frames)
  })
}
