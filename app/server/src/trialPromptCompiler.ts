// Compiles per-shot prompts sent to Seedance 2.0 Fast VIP with full-film consistency locks
// (character, lighting/tone, forbidden styles, audio discipline, and clean-plate no-subtitle guard).
// Mandatory constraints are budgeted first so long descriptions never truncate away key rules.

import type { TrialDirectorBible } from './trialTypes.js'

const MAX_PROMPT_CHARS = 4600
const NO_TEXT_RULE = '画面中不出现任何新的文字、字幕、花字或水印。'
const NO_BGM_RULE = '声音：仅保留自然环境音与动作细节声，不要生成任何背景音乐。'

export interface CompileTrialPromptInput {
  shotPrompt: string
  shootingNote?: string
  bible?: TrialDirectorBible
  hasBgm?: boolean
  lockedFirstFrame?: boolean
  chainedFromPrevious?: boolean
  referenceLabels?: string[]
  allowInFrameText?: boolean
}

function alreadyMentions(base: string, phrase: string): boolean {
  const probe = phrase.trim().replace(/^[，。、；：\s]+/, '').slice(0, 8)
  return Boolean(probe && base.includes(probe))
}

export function compileTrialSeedancePrompt(input: CompileTrialPromptInput): string {
  const base = input.shotPrompt.trim()
  const constraints: string[] = []

  if (input.chainedFromPrevious) {
    constraints.push('严格承接上一镜结束画面的同一人物、服装、道具、位置和光线，动作自然延续，不跳切、不换场景。')
  }
  if (input.lockedFirstFrame && !/首帧|第一帧/.test(base)) {
    constraints.push('以已确认的参考图为首帧开始自然运动，保持人物外貌、道具、构图与光线稳定。')
  }
  if (input.shootingNote?.trim()) {
    constraints.push('导演对本镜的执行补充：' + input.shootingNote.trim())
  }
  if (input.bible?.characterLock?.trim() && !alreadyMentions(base, input.bible.characterLock)) {
    constraints.push('人物与主体外观锁定：' + input.bible.characterLock.trim() + '。')
  }
  if (input.bible?.visualTone?.trim() && !alreadyMentions(base, input.bible.visualTone)) {
    constraints.push('光线与色调基调：' + input.bible.visualTone.trim() + '。')
  }
  if (input.bible?.forbidden?.trim() && !alreadyMentions(base, input.bible.forbidden)) {
    constraints.push('严禁出现：' + input.bible.forbidden.trim() + '。')
  }
  if (input.hasBgm) {
    if (!/不要背景音乐|不要生成任何背景音乐|无背景音乐|无配乐|不要配乐/.test(base)) {
      constraints.push(NO_BGM_RULE)
    }
  } else if (input.bible?.soundDesign?.trim() && !/声音|环境音|音效|配乐|对白|旁白|静音/.test(base)) {
    constraints.push('声音基调：' + input.bible.soundDesign.trim() + '。')
  }
  if (!input.allowInFrameText && !/不出现.*(?:文字|字幕)|无文字|无字幕|不要.*(?:文字|字幕)|不生成画内字幕/.test(base)) {
    constraints.push(NO_TEXT_RULE)
  }

  const tail = [...constraints, ...(input.referenceLabels ?? [])].filter(Boolean).join('\n')
  if (!tail) return base.slice(0, MAX_PROMPT_CHARS)
  const reserved = tail.length + 1
  if (reserved >= MAX_PROMPT_CHARS) return tail.slice(0, MAX_PROMPT_CHARS)
  const bodyBudget = MAX_PROMPT_CHARS - reserved
  const body = base.length > bodyBudget ? base.slice(0, Math.max(0, bodyBudget - 1)) + '…' : base
  return body ? body + '\n' + tail : tail
}
