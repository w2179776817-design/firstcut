/**
 * Reads the settings she states in plain words: frame ("横屏", "16:9"), length ("15 秒", "半分钟"),
 * style template ("探店种草", "剧情 TVC" — negation-safe so "不要拍成探店" never triggers it),
 * color grade ("冷调电影"), background music ("不要配乐", "配乐用「晨光」") and endcard.
 * The latest mention wins. Everything else stays in her words.
 */
import type { TrialColorGrade, TrialEndCard, TrialMusic } from '../../../server/src/trialTypes'
import { detectTemplateFromPrompt, parsePromptDuration, TEMPLATE_PATTERNS, wantsLocalVideo } from '../../../shared/trialParsing'
import { SHARED_TEMPLATES } from '../../../shared/trialTemplates'

export { wantsLocalVideo }

export const ratios = ['9:16', '16:9', '1:1', '3:4', '4:3'] as const
export const ratioNames: Record<string, string> = { '9:16': '竖屏', '16:9': '横屏', '1:1': '方形', '3:4': '竖版', '4:3': '横版' }

export const colorGrades: readonly { id: TrialColorGrade; name: string; summary: string }[] = [
  { id: 'natural', name: '原色自然', summary: '保持镜头原本色彩，不额外调色' },
  { id: 'warm_film', name: '暖调胶片', summary: '温暖柔光带轻微胶片颗粒，适合探店和故事' },
  { id: 'cool_cinema', name: '冷调电影', summary: '克制偏冷、对比清晰，适合雨夜、情绪与剧情' },
  { id: 'soft_mood', name: '柔和氛围', summary: '低饱和柔亮空气感，适合治愈慢镜' },
  { id: 'vivid_promo', name: '鲜明通透', summary: '色彩饱满清晰，适合美食与活动展示' },
  { id: 'bw_art', name: '黑白质感', summary: '高对比黑白电影质感' },
]

export function colorGradeName(id?: TrialColorGrade) {
  return colorGrades.find(g => g.id === id)?.name
}

export const templates = SHARED_TEMPLATES.map(t => ({
  id: t.id,
  name: t.name,
  summary: t.summary,
  defaultSeconds: t.defaultDuration,
}))

export function templateName(id?: string) {
  return templates.find(t => t.id === id)?.name
}

const colorGradeRules: [RegExp, TrialColorGrade][] = [
  [/暖调胶片|暖色胶片|暖调电影|胶片暖调/g, 'warm_film'],
  [/冷调电影|冷色电影|冷调|冷蓝电影/g, 'cool_cinema'],
  [/柔和氛围|柔光氛围|低饱和氛围/g, 'soft_mood'],
  [/鲜明通透|高饱和通透|鲜艳通透/g, 'vivid_promo'],
  [/黑白质感|黑白电影|黑白色调/g, 'bw_art'],
  [/原色自然|恢复原色|去掉调色|不要调色/g, 'natural'],
]

const frames: [RegExp, string][] = [
  [/(?:16|十六)\s*[:：比]\s*(?:9|九)/g, '16:9'], [/(?:9|九)\s*[:：比]\s*(?:16|十六)/g, '9:16'],
  [/(?<![\d.])(?:1|一)\s*[:：比]\s*(?:1|一)(?![\d.])/g, '1:1'], [/(?<![\d.])(?:3|三)\s*[:：比]\s*(?:4|四)(?![\d.])/g, '3:4'],
  [/(?<![\d.])(?:4|四)\s*[:：比]\s*(?:3|三)(?![\d.])/g, '4:3'],
]
const numericFrames = frames.length
frames.push(
  [/横屏|横版|横向|宽屏|横幅/g, '16:9'], [/竖屏|竖版|竖向|竖幅/g, '9:16'], [/正方形|方形|方屏|方版/g, '1:1'],
)
const number = String.raw`(\d{1,3}(?:\.\d{1,2})?|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])`
const secondsPattern = new RegExp(String.raw`(各|每镜|每个镜头)?\s*${number}\s*(?:秒钟?|s\b)`, 'gi')
const minutesPattern = /(半|一|1|两|2)\s*分钟/g

const quotePairs: Record<string, string> = { '「': '」', '『': '』', '“': '”', '"': '"', '‘': '’' }
function inQuotes(text: string) {
  for (const [open, close] of Object.entries(quotePairs)) {
    const s = text.indexOf(open), e = text.indexOf(close, s + 1)
    if (s >= 0 && e > s) return text.slice(s + 1, e).trim()
  }
}

export function splitEndCardText(raw: string): TrialEndCard | undefined {
  const cleaned = raw.replace(/[。.！!]+$/, '').trim()
  if (!cleaned) return undefined
  const parts = cleaned.split(/\s*(?:·|｜|\||—|\/|，|,|；|;|\n)\s*/).map(s => s.trim()).filter(Boolean)
  if (!parts.length) return undefined
  if (parts.length === 1) return { brand: parts[0].slice(0, 30) }
  return { brand: parts[0].slice(0, 30), endLine: parts.slice(1).join(' · ').slice(0, 60) }
}

const noBgmRx = /(?:不要|不用|不加|去掉|取消|关闭|无)\s*(?:背景)?(?:配乐|音乐|\bbgm\b)|(?:配乐|背景音乐|\bbgm\b)\s*(?:不要了?|去掉|取消|关掉)/gi
const askBgmRx = /(?:配乐|背景音乐|\bbgm\b)\s*(?:用|选|换成|改成|设为|来一?首)?\s*(?:[「『“"‘][^」』”"’]+[」』”"’])?|(?:加上?|配上?)(?:一?首|点)?(?:背景)?(?:配乐|音乐)/gi
const noEndCardRx = /(?:不要|不用|不加|去掉|删掉|取消|无)\s*(?:片尾|落版)|(?:片尾|落版)\s*(?:不要了?|去掉|删掉|取消)/g
const setEndCardRx = /(?:加上?|添上?)?(?:片尾|落版)\s*(?:店名|品牌|口号|文案|文字)?\s*(?:(?:加上?|写上?|改成|改为|设为|用|是)\s*[：:]?\s*|[：:]\s*)([^。\n]+)/

export type Stated = {
  ratio?: string
  seconds?: number
  templateId?: string
  colorGrade?: TrialColorGrade
  bgmId?: string | null
  endCard?: TrialEndCard | null
}

/**
 * Match a music track mentioned in text.
 * If the user explicitly quoted a track name that does not exist, returns undefined instead of silently picking track 1!
 */
export function matchMusicTrack(text: string, music: TrialMusic[], excludeId?: string): TrialMusic | undefined {
  if (!music.length) return undefined
  const q = inQuotes(text)
  if (q) {
    return music.find(m => m.name === q || m.name.replace(/\.[^.]+$/, '') === q || m.name.toLowerCase().includes(q.toLowerCase()))
  }
  const byName = music.find(m => {
    const stem = m.name.replace(/\.[^.]+$/, '').trim()
    return stem.length >= 2 && text.toLowerCase().includes(stem.toLowerCase())
  })
  if (byName) return byName
  return music.find(m => m.id !== excludeId) ?? music[0]
}

export function detectColorGrade(text: string): TrialColorGrade | undefined {
  let picked: TrialColorGrade | undefined
  let at = -1
  for (const [pattern, id] of colorGradeRules) {
    for (const m of text.matchAll(pattern)) if (m.index! > at) { at = m.index!; picked = id }
  }
  return picked
}

/** The settings stated in one message, if any. */
export function readBrief(text: string, music: TrialMusic[] = []): Stated {
  // A ratio written in numbers is exact, so it wins over a word such as "竖版" in the same message.
  let ratio: string | undefined, at = -1
  for (const [i, [pattern, value]] of frames.entries()) {
    if (i === numericFrames && ratio) break
    for (const m of text.matchAll(pattern)) if (m.index! > at) { at = m.index!; ratio = value }
  }
  const parsedDuration = parsePromptDuration(text).total
  const seconds = parsedDuration !== undefined && parsedDuration > 0
    ? Math.min(120, Math.max(0.5, parsedDuration))
    : undefined

  const { templateId } = detectTemplateFromPrompt(text)
  const colorGrade = detectColorGrade(text)

  let bgmId: string | null | undefined
  if (new RegExp(noBgmRx.source, 'i').test(text)) bgmId = null
  else if (new RegExp(askBgmRx.source, 'i').test(text) && music.length) {
    const picked = matchMusicTrack(text, music)
    if (picked) bgmId = picked.id
  }

  let endCard: TrialEndCard | null | undefined
  if (new RegExp(noEndCardRx.source).test(text)) endCard = null
  else {
    const m = setEndCardRx.exec(text)
    if (m) endCard = splitEndCardText(inQuotes(m[0]) ?? m[1])
  }

  return {
    ratio,
    seconds,
    ...(templateId ? { templateId } : {}),
    ...(colorGrade ? { colorGrade } : {}),
    ...(bgmId !== undefined ? { bgmId } : {}),
    ...(endCard !== undefined ? { endCard } : {}),
  }
}

const filler = /[\s，,。.！!？?、；;：:~～]|改成|换成|改为|调成|调整为|变成|做成|做|要|用|选|加|配|按|请|帮我|麻烦|一下|吧|呢|啊|的|总共|一共|共|时长|全片|画幅|比例|风格|模板|类型|调色|镜头|秒钟?|分钟|左右|大概|约/g
/** A message that only changes settings ("改成横屏，10 秒", "不要配乐", "改成探店种草"); it changes settings, not the picture. */
export function settingsOnly(text: string, music: TrialMusic[] = []) {
  const said = readBrief(text, music)
  if (!said.ratio && said.seconds === undefined && !said.templateId && !said.colorGrade && said.bgmId === undefined && said.endCard === undefined) return false
  let rest = text
  for (const [pattern] of frames) rest = rest.replace(pattern, '')
  for (const rule of TEMPLATE_PATTERNS) rest = rest.replace(new RegExp(rule.pattern.source, rule.pattern.flags), '')
  for (const [pattern] of colorGradeRules) rest = rest.replace(pattern, '')
  rest = rest.replace(noBgmRx, '').replace(askBgmRx, '').replace(noEndCardRx, '').replace(setEndCardRx, '')
  for (const m of music) {
    const stem = m.name.replace(/\.[^.]+$/, '')
    if (stem) rest = rest.replaceAll(m.name, '').replaceAll(stem, '')
  }
  rest = rest.replace(/[「」『』“”"‘’]/g, '').replace(secondsPattern, '').replace(minutesPattern, '').replace(filler, '')
  return !rest
}
/** The creative request: everything she said, without the messages that only changed settings. */
export function requestOf(texts: string[], music: TrialMusic[] = []) {
  const words = texts.filter(t => !settingsOnly(t, music))
  return (words.length ? words : texts).join('\n')
}
