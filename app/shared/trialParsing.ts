// Shared natural-language brief parser used by both web and server so duration,
// template negation, and local-clip intent always stay in sync.

const cnDigits: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }

export function parseChineseNumber(raw: string): number {
  const text = raw.trim()
  if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) return Number(text)
  if (text === '半') return 0.5
  if (text in cnDigits) return cnDigits[text]
  const tens = /^([一二两三四五六七八九])?十([一二三四五六七八九])?$/.exec(text)
  if (tens) return (tens[1] ? cnDigits[tens[1]] : 1) * 10 + (tens[2] ? cnDigits[tens[2]] : 0)
  return NaN
}

const NEGATION_BEFORE_RX = /(?:不要|别|不要拍成?|别拍成?|不是|并非|非|禁止|严禁|避免|切忌|拒绝|不要做成?|别做成?|不想拍成?|不想做成?|不要走|别走|不要像|别像)\s*(?:成|做|拍|像|那种|这种|太|过于|任何)?[^，,。.；;！!？?\n]{0,6}$/

export const TEMPLATE_PATTERNS: readonly { id: string; name: string; pattern: RegExp }[] = [
  { id: 'tandian', name: '探店种草', pattern: /探店种草|探店(?:风格|风|模式|模板|视频|短片|vlog)?|打卡种草|必吃推荐/gi },
  { id: 'tvc', name: '剧情 TVC', pattern: /剧情\s*(?:tvc|短片|广告片?)|微电影|电视广告|\btvc\b/gi },
  { id: 'product', name: '产品质感大片', pattern: /产品质感大片|产品大片|质感大片|商品大片|产品特写(?:视频|短片)?/g },
  { id: 'brand', name: '品牌宣传片', pattern: /品牌宣传片?|企业宣传片?|门店形象片|企业形象片/g },
  { id: 'promo', name: '促销活动', pattern: /促销活动(?:片|风|视频)?|团购活动(?:片|视频)?|活动宣传(?:片|视频)?/g },
  { id: 'mood', name: '情绪氛围片', pattern: /情绪氛围(?:片|视频|短片)?|治愈氛围(?:片|视频|短片)?|氛围感(?:短片|视频)/g },
]

export function isNegatedAt(text: string, index: number): boolean {
  const before = text.slice(Math.max(0, index - 16), index)
  return NEGATION_BEFORE_RX.test(before)
}

/**
 * Extracts the latest positively-mentioned template and any explicitly forbidden styles
 * (e.g. "不要拍成探店" -> templateId: undefined, forbiddenStyles: ['探店种草']).
 */
export function detectTemplateFromPrompt(text: string): { templateId?: string; forbiddenStyles: string[] } {
  let templateId: string | undefined
  let bestAt = -1
  const forbidden = new Set<string>()
  const forbiddenIds = new Set<string>()

  for (const rule of TEMPLATE_PATTERNS) {
    const rx = new RegExp(rule.pattern.source, rule.pattern.flags)
    for (const m of text.matchAll(rx)) {
      const idx = m.index ?? 0
      if (isNegatedAt(text, idx)) {
        forbidden.add(rule.name)
        forbiddenIds.add(rule.id)
      } else if (idx > bestAt) {
        bestAt = idx
        templateId = rule.id
      }
    }
  }
  if (templateId && forbiddenIds.has(templateId)) {
    // Re-check if the latest mention of this template was actually negated.
    const rule = TEMPLATE_PATTERNS.find(r => r.id === templateId)!
    const rx = new RegExp(rule.pattern.source, rule.pattern.flags)
    let lastNegated = false
    for (const m of text.matchAll(rx)) lastNegated = isNegatedAt(text, m.index ?? 0)
    if (lastNegated) templateId = undefined
  }
  return { templateId, forbiddenStyles: [...forbidden] }
}

/** Detects whether the user wants to trim/cut their uploaded video directly without AI video generation. */
export function wantsLocalVideo(text: string): boolean {
  return /(?:原样剪|直接剪|剪原片|用原片|保留原片|保留原画面|不要生成新画面|不生成新画面|别生成新画面|不要生成|别生成|不用\s*ai\s*生成|只剪辑|原视频剪|原片剪|直接裁)/i.test(text)
}

const SHOT_COUNT_WORDS: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12 }

export function namedShotCount(text: string): number | undefined {
  const numbered = new Set<number>()
  for (const match of text.matchAll(/(\d{1,2}|十[一二]?|[一二两三四五六七八九])\s*(?:个|段)?\s*镜(?:头)?/g)) {
    const before = text.slice(0, match.index)
    if (/\d$/.test(before)) continue
    const value = SHOT_COUNT_WORDS[match[1]] ?? Number(match[1])
    if (!Number.isFinite(value) || value < 1 || value > 16) continue
    if (/第\s*$/.test(before)) numbered.add(value)
    else return value
  }
  if (numbered.size > 1 && Math.max(...numbered) === numbered.size) return numbered.size
}

const NUM_TOKEN = String.raw`([+-]?(?:\d{1,3}(?:\.\d{1,3})?|\.\d+)|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九]|半)`

export interface ParsedDuration {
  total?: number
  perShot?: number[]
}

/**
 * Parses total and per-shot durations from Chinese/numeric instructions consistently:
 * - "四镜，每镜3秒" -> total: 12, perShot: [3, 3, 3, 3]
 * - "总时长12秒，3个镜头；第一镜门口2秒，然后翻书7秒，最后招牌3秒" -> total: 12, perShot: [2, 7, 3]
 * - "原本12秒，改成总长8秒" -> total: 8 (latest explicit total wins)
 * - "固定镜头，3-5 秒" -> total: 5
 */
export function parsePromptDuration(text: string): ParsedDuration {
  const count = namedShotCount(text)

  // 1. Check uniform per-shot duration: "四镜，每镜3秒" / "两镜各4秒"
  const eachRx = new RegExp(String.raw`(各|每镜|每个镜头|每段)\s*${NUM_TOKEN}\s*(?:秒钟?|s\b)`, 'gi')
  let eachVal: number | undefined
  for (const m of text.matchAll(eachRx)) {
    const v = parseChineseNumber(m[2])
    if (Number.isFinite(v) && v > 0) eachVal = v
  }
  if (eachVal !== undefined && count && count >= 1) {
    const total = Number((eachVal * count).toFixed(4))
    return { total, perShot: Array.from({ length: count }, () => eachVal!) }
  }

  // 2. Check explicit total duration (latest mention wins, handles "总长 -0.5 秒" too)
  const totalRx = /(?:总时长|总长|总共|一共|时长|全片|改成|改为|调成|调到|控制在)\s*(?:约|为|是)?\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+)|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九]|半)\s*(?:秒钟?|s\b)/gi
  let explicitTotal: number | undefined
  let explicitTotalAt = -1
  for (const m of text.matchAll(totalRx)) {
    // Ignore if preceded immediately by 每镜/各
    const before = text.slice(Math.max(0, (m.index ?? 0) - 4), m.index ?? 0)
    if (/(?:各|每镜|每段)$/.test(before)) continue
    const v = parseChineseNumber(m[1])
    if (Number.isFinite(v)) {
      explicitTotal = v
      explicitTotalAt = m.index ?? 0
    }
  }

  // Check minutes ("半分钟" / "1分钟" / "两分钟")
  for (const m of text.matchAll(/(半|一|1|两|2)\s*分钟/g)) {
    const idx = m.index ?? 0
    if (idx > explicitTotalAt) {
      explicitTotalAt = idx
      explicitTotal = m[1] === '半' ? 30 : ['两', '2'].includes(m[1]) ? 120 : 60
    }
  }

  // 3. Check individual per-shot durations in sequential clauses:
  // "第一镜门口2秒，然后翻书7秒，最后招牌3秒"
  let perShot: number[] | undefined
  if (count && count >= 2) {
    const stripped = text.replace(/(?:总时长|总长|总共|一共|全片)\s*(?:约|为|是)?\s*[+-]?(?:\d+(?:\.\d+)?|\.\d+|[一二两三四五六七八九十]+)\s*(?:秒钟?|s\b)/gi, '')
    const seqRx = new RegExp(String.raw`(?<![\d.])(\d+(?:\.\d+)?|[一二两三四五六七八九]|十[一二三四]?|半)\s*(?:秒钟?|s\b)`, 'gi')
    const found: number[] = []
    for (const m of stripped.matchAll(seqRx)) {
      const before = stripped.slice(Math.max(0, (m.index ?? 0) - 4), m.index ?? 0)
      if (/[-~～到至]\s*$/.test(before)) continue
      const v = parseChineseNumber(m[1])
      if (Number.isFinite(v) && v >= 0.5 && v <= 15) found.push(v)
    }
    if (found.length === count) {
      const sum = Number(found.reduce((a, b) => a + b, 0).toFixed(4))
      if (explicitTotal === undefined || Math.abs(sum - explicitTotal) < 0.05) {
        perShot = found
        if (explicitTotal === undefined) explicitTotal = sum
      }
    }
  }

  if (explicitTotal !== undefined) {
    return { total: explicitTotal, ...(perShot ? { perShot } : {}) }
  }

  // 4. Fallback: range "3-5 秒" takes upper bound; single bare duration takes that value
  const rangeRx = /(?<![\d.])(\d+(?:\.\d+)?)\s*[-~～到至]\s*(\d+(?:\.\d+)?)\s*(?:秒钟?|s\b)/gi
  let rangeMax: number | undefined
  for (const m of text.matchAll(rangeRx)) rangeMax = Number(m[2])
  if (rangeMax !== undefined && Number.isFinite(rangeMax)) return { total: rangeMax }

  const bareRx = new RegExp(String.raw`(?<![\d.])([+-]?(?:\d+(?:\.\d+)?|\.\d+)|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九]|半)\s*(?:秒钟?|s\b)`, 'gi')
  const times = [...text.matchAll(bareRx)].map(m => parseChineseNumber(m[1])).filter(Number.isFinite)
  if (times.length === 1) return { total: times[0] }
  return {}
}
