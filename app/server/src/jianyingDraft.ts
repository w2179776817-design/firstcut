import { randomUUID } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import { basename, extname, posix } from 'node:path'
import { Readable } from 'node:stream'
import { crc32 } from 'node:zlib'
import { canvasSize, probe } from './media.js'
import { orderedStoryboardParts, visibleEndCard } from './storyboardTimeline.js'
import { downloadTitle } from './trialDownload.js'
import { productionMusic } from './projectAssets.js'
import { resolveMusic } from './trialStore.js'
import { publishedProductionFinal, usableProjectVideo } from './productionDelivery.js'
import type { Project } from './types.js'

type ZipEntry = { name: string } & ({ file: string } | { data: Buffer })

// Video is already compressed. Stream STORE entries with data descriptors so
// simultaneous exports only retain small directory records in server memory.
function buildZip(entries: ZipEntry[]): Readable {
  const flags = 0x0808 // UTF-8 names, CRC and size follow each payload.
  const maxSize = entries.reduce((size, entry) => size + ('file' in entry ? statSync(entry.file).size : entry.data.length)
    + 30 + 16 + 46 + 2 * Buffer.byteLength(entry.name), 22)
  if (maxSize > 0xffffffff || entries.length > 0xffff) throw new Error('草稿超出 ZIP 导出大小限制。')

  async function* archive() {
    const directory: Buffer[] = []
    let offset = 0
    for (const entry of entries) {
      const name = Buffer.from(entry.name)
      const local = Buffer.alloc(30)
      local.writeUInt32LE(0x04034b50)
      local.writeUInt16LE(20, 4)
      local.writeUInt16LE(flags, 6)
      local.writeUInt16LE(name.length, 26)
      yield local
      yield name
      let crc = 0
      let size = 0
      const source = 'file' in entry ? createReadStream(entry.file) : [entry.data]
      for await (const chunk of source) {
        crc = crc32(chunk, crc)
        size += chunk.length
        yield chunk
      }

      const descriptor = Buffer.alloc(16)
      descriptor.writeUInt32LE(0x08074b50)
      descriptor.writeUInt32LE(crc, 4)
      descriptor.writeUInt32LE(size, 8)
      descriptor.writeUInt32LE(size, 12)
      yield descriptor

      const central = Buffer.alloc(46)
      central.writeUInt32LE(0x02014b50)
      central.writeUInt16LE(20, 4)
      central.writeUInt16LE(20, 6)
      central.writeUInt16LE(flags, 8)
      descriptor.copy(central, 16, 4)
      central.writeUInt16LE(name.length, 28)
      central.writeUInt32LE(offset, 42)
      directory.push(central, name)
      offset += local.length + name.length + size + descriptor.length
    }
    const central = Buffer.concat(directory)
    yield central
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50)
    end.writeUInt16LE(entries.length, 8)
    end.writeUInt16LE(entries.length, 10)
    end.writeUInt32LE(central.length, 12)
    end.writeUInt32LE(offset, 16)
    yield end
  }
  return Readable.from(archive(), { objectMode: false })
}

const US = 1_000_000 // 剪映时间单位为微秒

export async function buildJianYingDraftZip(p: Project): Promise<{ filename: string; zip: Readable }> {
  const sb = p.storyboard
  if (!sb) throw new Error('该项目还没有分镜可导出。')
  const rootFolder = `VideoStudio_${p.id}`
  const { w, h } = canvasSize(p.brief.ratio, sb.exportQuality ?? p.brief.exportQuality ?? '720p')
  const entries: ZipEntry[] = []

  const videos = []
  const audios = []
  const texts: { id: string; type: string; content: string; alignment: number; font_size: number }[] = []
  const videoSegments = []
  const textSegments: {
    id: string; material_id: string; target_timerange: { start: number; duration: number }
    clip: { transform: { x: number; y: number } }; visible: boolean
  }[] = []
  const audioSegments = []

  // Keep the same order as the studio timeline. Incomplete or stale records
  // must never become a partial draft that looks like a successful export.
  const ordered: { file: string; caption?: string; endCard?: NonNullable<typeof sb.endCard> }[] = []
  for (const part of orderedStoryboardParts(sb)) {
    const file = part.status === 'done' && usableProjectVideo(p, part.output)
    if (!file) throw new Error('镜头或穿插片段尚未就绪，请先恢复项目文件。')
    ordered.push({ file, caption: 'kind' in part && p.brief.captions !== false ? part.caption : undefined })
  }
  if (!ordered.length) throw new Error('还没有生成好的镜头视频，无法导出剪映草稿。')

  const final = publishedProductionFinal(p) && usableProjectVideo(p, p.final)
  if (final) entries.push({ name: `${rootFolder}/成片参考.mp4`, file: final })
  const card = visibleEndCard(sb, p.brief.captions)
  if (final && card) {
    // First cuts publish in finals/; revisions render their own assemble/ beside final.mp4.
    const finalFolder = posix.dirname(p.final!)
    const workRoot = posix.basename(finalFolder) === 'finals' ? posix.dirname(finalFolder) : finalFolder
    const background = usableProjectVideo(p, posix.join(workRoot, 'assemble/endcard.mp4'))
    if (background) ordered.push({ file: background, endCard: card })
  }

  function addText(caption: string, start: number, duration: number, y: number) {
    const text = caption.trim()
    if (!text || duration <= 0) return
    const id = randomUUID().toUpperCase()
    const content = JSON.stringify({
      text, styles: [{ fill: { content: { solid: { color: [1, 1, 1] } } }, size: 7, range: [0, text.length] }],
    })
    texts.push({ id, type: 'subtitle', content, alignment: 1, font_size: 7 })
    textSegments.push({
      id: randomUUID().toUpperCase(), material_id: id,
      target_timerange: { start, duration }, clip: { transform: { x: 0, y } }, visible: true,
    })
  }

  let cursorUs = 0
  for (const [i, item] of ordered.entries()) {
    const info = await probe(item.file).catch(() => { throw new Error('镜头视频无法读取，请先修复后导出。') })
    if (!info.width || !info.height || !(info.duration > 0)) throw new Error('镜头视频无效，请先修复后导出。')
    const durUs = Math.round(info.duration * US)
    const mediaRel = `media/${String(i + 1).padStart(2, '0')}.mp4`
    entries.push({ name: `${rootFolder}/${mediaRel}`, file: item.file })

    const matId = randomUUID().toUpperCase()
    videos.push({
      id: matId,
      type: 'video',
      path: `##_draftpath_placeholder_0E685133-18CE-45ED-8CB8-2904A212EC80_##/${mediaRel}`,
      material_name: basename(mediaRel),
      duration: durUs,
      width: info.width || w,
      height: info.height || h,
      has_audio: info.hasAudio,
    })
    videoSegments.push({
      id: randomUUID().toUpperCase(),
      material_id: matId,
      source_timerange: { start: 0, duration: durUs },
      target_timerange: { start: cursorUs, duration: durUs },
      speed: 1,
      volume: p.brief.bgmId ? 0.3 : 1,
      visible: true,
    })

    if (item.endCard) {
      const { slogan, brand, subline, brandHoldSeconds } = item.endCard
      const hold = brand.trim() ? Math.min(durUs, Math.round((brandHoldSeconds || 0) * US)) : 0
      addText([slogan, brand, subline].filter(Boolean).join('\n'), cursorUs, durUs - hold, 0)
      if (hold > 0) addText(brand, cursorUs + durUs - hold, hold, 0)
    } else if (item.caption) {
      const inset = Math.min(250_000, Math.round(durUs * 0.1))
      addText(item.caption, cursorUs + inset, durUs - 2 * inset, -0.68)
    }
    cursorUs += durUs
  }

  if (p.brief.bgmId) {
    // Original projects referenced the library directly. Only use the song ID
    // in their persisted brief and its checked regular file in the music library.
    const file = p.productionScope ? productionMusic(p) : resolveMusic(p.brief.bgmId).path
    if (!file) throw new Error('已确认的配乐快照缺失，请先恢复原配乐。')
    const info = await probe(file).catch(() => { throw new Error('配乐快照无法读取，请先恢复原配乐。') })
    const duration = Math.round(info.duration * US)
    if (!info.hasAudio || !(duration > 0)) throw new Error('配乐快照无效，请先恢复原配乐。')
    const mediaRel = `media/bgm${extname(file)}`
    entries.push({ name: `${rootFolder}/${mediaRel}`, file })
    const audioId = randomUUID().toUpperCase()
    audios.push({
      id: audioId, type: 'extract_music', duration, name: basename(file),
      path: `##_draftpath_placeholder_0E685133-18CE-45ED-8CB8-2904A212EC80_##/${mediaRel}`,
    })
    for (let start = 0; start < cursorUs; start += duration) {
      const length = Math.min(duration, cursorUs - start)
      audioSegments.push({
        id: randomUUID().toUpperCase(), material_id: audioId,
        source_timerange: { start: 0, duration: length },
        target_timerange: { start, duration: length },
        volume: 0.9,
      })
    }
  }

  const nowUs = Date.now() * 1000
  const draftId = randomUUID().toUpperCase()
  const draftContent = {
    id: draftId,
    version: 360000,
    fps: 30,
    duration: cursorUs,
    canvas_config: { width: w, height: h, ratio: p.brief.ratio },
    materials: { videos, audios, texts, speeds: [], transitions: [] },
    tracks: [
      { id: randomUUID().toUpperCase(), type: 'video', flag: 0, segments: videoSegments },
      ...(textSegments.length ? [{ id: randomUUID().toUpperCase(), type: 'text', flag: 0, segments: textSegments }] : []),
      ...(audioSegments.length ? [{ id: randomUUID().toUpperCase(), type: 'audio', flag: 0, segments: audioSegments }] : []),
    ],
  }
  const draftMeta = {
    draft_id: draftId,
    draft_name: p.title || 'Firstcut 创作',
    draft_fold_path: '',
    draft_root_path: '',
    tm_draft_create: nowUs,
    tm_draft_modified: nowUs,
    tm_duration: cursorUs,
  }
  const readme = [
    `# ${p.title} · 剪映草稿包`,
    '',
    '解压后，将整个 ' + rootFolder + ' 文件夹放入剪映专业版的本地草稿目录，然后在剪映首页打开草稿。',
    '草稿目录可在剪映设置中查看。请保留 media 文件夹与草稿 JSON 的相对位置。',
    '',
    '可编辑时间线按镜头和穿插片段依次硬切，包含原声、独立字幕和已确认的配乐。转场交叠、成片调色和字幕动效可在剪映中重新设置。',
    ...(ordered.some(part => part.endCard) ? ['片尾背景、片尾文案与店名停留时间也已加入可编辑轨道。'] : []),
    ...(final ? ['文件夹内另有「成片参考.mp4」，独立播放即可核对工作室发布版的精确时长、转场、调色、字幕和混音。'] : []),
  ].join('\n')

  entries.unshift(
    { name: `${rootFolder}/draft_content.json`, data: Buffer.from(JSON.stringify(draftContent, null, 2), 'utf8') },
    { name: `${rootFolder}/draft_meta_info.json`, data: Buffer.from(JSON.stringify(draftMeta, null, 2), 'utf8') },
    { name: `${rootFolder}/导入剪映说明.txt`, data: Buffer.from(readme, 'utf8') },
  )

  return { filename: `${downloadTitle(p.title)}_剪映草稿.zip`, zip: buildZip(entries) }
}
