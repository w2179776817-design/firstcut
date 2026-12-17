// 对账：保证用户上传的每一张图片都出现在成片画面里，每一段视频至少用上一个片段。
// 这一步完全由程序判断，不依赖 AI。

import { orderedStoryboardParts, transitionTimeline, visibleEndCard } from './storyboardTimeline.js'
import { nanoid } from 'nanoid'
import type { Asset, Brief, CoverageReport, MontageBlock, Shot, Storyboard } from './types.js'
import type { Template } from './templates.js'

/** A reference-only image does not count as an appearance in the finished video. */
export function shotCoverageAssetId(shot: Shot) {
  if (shot.kind === 'ai_first_frame' || shot.kind === 'local_motion') return shot.frameAssetId
  if (shot.kind === 'source_video') return shot.source?.assetId
}

/** 某个素材在分镜里"真正出现在画面上"的位置 */
function appearances(sb: Storyboard, assetId: string): string[] {
  const out: string[] = []
  for (const s of sb.shots) {
    if (shotCoverageAssetId(s) !== assetId) continue
    const n = s.index + 1
    if (s.kind === 'ai_first_frame') out.push(`镜头${n}（第一帧）`)
    if (s.kind === 'local_motion') out.push(`镜头${n}（原图动效）`)
    if (s.kind === 'source_video') out.push(`镜头${n}（视频片段）`)
  }
  sb.montages.forEach((m, i) => {
    if (m.assetIds.includes(assetId)) out.push(`${m.style === 'flash' ? '快闪' : '拼图'}${i + 1}`)
  })
  return out
}

export function coverageReport(sb: Storyboard, assets: Asset[]): CoverageReport {
  const items = assets.map((a) => ({ assetId: a.id, kind: a.kind, usedIn: appearances(sb, a.id) }))
  return { total: items.length, covered: items.filter((i) => i.usedIn.length).length, items }
}

/** 把没出场的素材补进去：图片进快闪 / 拼图，视频补一个片段镜头 */
export function ensureCoverage(sb: Storyboard, assets: Asset[], tpl: Template): string[] {
  const added: string[] = []
  const missingImages = assets.filter((a) => a.kind === 'image' && appearances(sb, a.id).length === 0)
  const missingVideos = assets.filter((a) => a.kind === 'video' && appearances(sb, a.id).length === 0)
  const originalShotIds = new Map(sb.shots.map(shot => [shot.index, shot.id]))

  for (const v of missingVideos) {
    const seg = v.segments?.[0] ?? { start: 0, end: Math.min(3, v.duration ?? 3) }
    const shot: Shot = {
      id: nanoid(8),
      index: sb.shots.length,
      kind: 'source_video',
      duration: Math.min(3, seg.end - seg.start),
      description: `素材视频片段（${v.originalName}）`,
      prompt: '',
      refAssetIds: [],
      source: { assetId: v.id, start: seg.start, end: Math.min(seg.end, seg.start + 3) },
      status: 'pending',
      attempts: 0,
    }
    // 放在结尾镜头之前
    const at = Math.max(0, sb.shots.length - 1)
    sb.shots.splice(at, 0, shot)
    added.push(v.id)
  }
  sb.shots.forEach((s, i) => (s.index = i))
  const indexById = new Map(sb.shots.map(shot => [shot.id, shot.index]))
  for (const block of sb.montages) {
    if (block.afterShot === -1) continue
    const shotId = originalShotIds.get(block.afterShot)
    if (shotId !== undefined) block.afterShot = indexById.get(shotId)!
    // 原本越界的穿插由合成器放在末尾，避免新镜头意外接走它。
    else if (sb.shots[block.afterShot]) block.afterShot = sb.shots.length
  }

  if (missingImages.length) {
    const style = tpl.leftover
    const per = style === 'flash' ? 0.45 : 0
    const block: MontageBlock = {
      id: nanoid(8),
      style,
      assetIds: missingImages.map((a) => a.id),
      duration: style === 'flash' ? round(missingImages.length * per) : Math.max(2, Math.ceil(missingImages.length / 4) * 1.8),
      // 放在最后一个镜头之前，让结尾仍然是正式镜头；只有一个镜头时放在它后面，不抢开场
      afterShot: sb.shots.length >= 2 ? sb.shots.length - 2 : sb.shots.length - 1,
      status: 'pending',
    }
    sb.montages.push(block)
    added.push(...missingImages.map((a) => a.id))
  }
  return added
}

const round = (n: number) => Math.round(n * 10) / 10

/** 每个供应商任务独立进位到整数积分。 */
export function aiShotCredits(duration: number, creditsPerSecond: number) {
  return Math.ceil(duration * creditsPerSecond)
}

/** 预计：成片时长、AI 生成的秒数和积分 */
export function estimate(sb: Storyboard, creditsPerSecond: number, brief?: Pick<Brief, 'captions' | 'transition'>) {
  const aiShots = sb.shots.filter(s => s.kind.startsWith('ai_'))
  const aiSeconds = aiShots.reduce((n, s) => n + s.duration, 0)
  const shotCredits = Object.fromEntries(aiShots.map(s => [s.id, aiShotCredits(s.duration, creditsPerSecond)]))
  const credits = Object.values(shotCredits).reduce((sum, cost) => sum + cost, 0)
  const durations = orderedStoryboardParts(sb).map(part => part.duration)
  const card = visibleEndCard(sb, brief?.captions)
  if (card) durations.push(card.duration)
  const { totalDuration } = transitionTimeline(durations, sb.transition ?? brief?.transition)
  return { totalSeconds: round(totalDuration), aiSeconds, credits, shotCredits }
}
