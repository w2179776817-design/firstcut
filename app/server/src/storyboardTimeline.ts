import type { Brief, MontageBlock, Shot, Storyboard, TransitionStyle } from './types.js'

export const FPS = 30

/** 先放片头穿插，再按镜头锚点插入。旧记录中越界的穿插保留在片末。 */
export function orderedStoryboardParts(board: Storyboard): (Shot | MontageBlock)[] {
  const parts: (Shot | MontageBlock)[] = []
  const remaining = new Set(board.montages)
  function appendMontages(afterShot: number) {
    for (const montage of remaining) {
      if (montage.afterShot !== afterShot) continue
      parts.push(montage)
      remaining.delete(montage)
    }
  }
  appendMontages(-1)
  for (const shot of board.shots) {
    parts.push(shot)
    appendMontages(shot.index)
  }
  return [...parts, ...remaining]
}

export function visibleEndCard(board: Storyboard, captions: Brief['captions']) {
  const card = board.endCard
  return card?.enabled && captions !== false && [card.slogan, card.brand, card.subline].some(s => s?.trim())
    ? card : undefined
}

/** 字幕、素材出场和音画转场共用同一条帧时间线。 */
export function transitionTimeline(durations: number[], style: TransitionStyle = 'cut') {
  const durationLimit = style === 'cut' ? 0 : style === 'whip' ? 0.22 : 0.35
  const starts: number[] = []
  const overlaps: number[] = []
  let totalDuration = 0
  for (let i = 0; i < durations.length; i++) {
    const length = durations[i]
    if (!Number.isFinite(length) || length <= 0) throw new Error('片段时长无效。')
    const next = durations[i + 1] ?? 0
    const overlap = Math.round(Math.min(durationLimit, length / 3, next / 3) * FPS) / FPS
    starts.push(totalDuration)
    overlaps.push(overlap)
    totalDuration += length - overlap
  }
  return { starts, overlaps, totalDuration }
}
