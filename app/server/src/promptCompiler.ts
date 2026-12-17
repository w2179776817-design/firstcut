import type { ProductionBible, Shot } from './types.js'

export interface CompilePromptOptions {
  hasBgm?: boolean
  hasEndFrame?: boolean
  sound?: string
}

const FRAME_BRIDGE = '以图片1为第一帧、图片2为结束帧，自然连贯地完成中间的镜头运动与画面过渡，保持主体外观与空间结构一致。'

export function firstFramePrompt(prompt: string, hasEndFrame: boolean): string {
  const text = prompt.replace(FRAME_BRIDGE, '').trim()
  return hasEndFrame && !/尾帧|结束帧/.test(text) ? [FRAME_BRIDGE, text].filter(Boolean).join('\n') : text
}

const NO_TEXT_RULE = '画面中不出现任何新的文字、字幕、花字或水印。'

/**
 * 将导演分镜与全片视觉圣经编译为高一致性、紧凑的 Seedance 中文执行提示词。
 * 若镜头提示词本身已经包含对应锚点，则不重复叠加，保持清晰干净。
 */
export function compileSeedancePrompt(
  shot: Pick<Shot, 'kind' | 'prompt' | 'description' | 'duration' | 'endFrameAssetId'>,
  bible?: ProductionBible,
  opts: CompilePromptOptions = {},
): string {
  const base = (shot.prompt || shot.description || '').trim()
  if (!base || !shot.kind.startsWith('ai_')) return base

  const parts: string[] = []
  const hasEnd = Boolean(opts.hasEndFrame ?? shot.endFrameAssetId)

  if (shot.kind === 'ai_first_frame') {
    const text = firstFramePrompt(base, hasEnd)
    if (!hasEnd && !/第一帧|首帧/.test(text)) {
      parts.push('以这张照片为第一帧让画面自然动起来，保持原图中人物、器物和场景的外观与相对位置稳定不变。')
    }
    parts.push(text)
  } else parts.push(base)

  if (bible?.lightingLock?.trim() && !base.includes(bible.lightingLock.trim().slice(0, 8))) {
    parts.push(`灯光不变：${bible.lightingLock.trim()}。`)
  }
  if (bible?.spaceLayout?.trim() && shot.kind === 'ai_reference' && !/空间|布局|方位/.test(base)) {
    parts.push(`场景空间：${bible.spaceLayout.trim()}。`)
  }
  if (bible?.subjectAnchors?.length && shot.kind === 'ai_reference') {
    const anchors = bible.subjectAnchors.map(a => a.trim()).filter(Boolean).slice(0, 3)
    const missing = anchors.filter(a => !base.includes(a.slice(0, 6)))
    if (missing.length) parts.push(`主体外观锁定：${missing.join('；')}。`)
  }

  if (opts.hasBgm) {
    if (!/不要背景音乐|无背景音乐|无配乐/.test(base)) {
      parts.push('声音：仅保留自然环境音与动作细节音效，不要背景音乐。')
    }
  } else if (bible?.soundPalette?.trim() && !/声音|环境音|音效|配乐/.test(base)) {
    parts.push(`声音：${bible.soundPalette.trim()}。`)
  } else if (opts.sound?.trim() && !/声音|环境音|音效|配乐/.test(base)) {
    parts.push(`声音：${opts.sound.trim()}。`)
  }

  if (!/不出现.*文字|无文字|无字幕|不要.*文字/.test(base)) {
    parts.push(NO_TEXT_RULE)
  }

  return parts.join('\n').slice(0, 2200)
}
