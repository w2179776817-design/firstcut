// AI 导演：看素材、出创意、出分镜。
// 在线调用工作室语言模型，显式离线演练使用本地规则。

import { readFileSync } from 'node:fs'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import { creativeDirection } from './creativeDirection.js'
import { dataPath } from './config.js'
import { isOffline } from './operatorModel.js'
import { llmJson, type LlmImage } from './llm.js'
import { compileSeedancePrompt } from './promptCompiler.js'
import { getTemplate, guessTemplate, TEMPLATES, type Template } from './templates.js'
import type { Asset, AssetAnalysis, Brief, Concept, EndCard, ProductionBible, Shot, ShotKind, Storyboard } from './types.js'

const AI_MIN = 4
const AI_MAX = 15
const MAX_REFS = 9

const label = (a: Asset) => `素材 ${a.id}`
const thumbB64 = (a: Asset) => readFileSync(dataPath(a.thumb)).toString('base64')
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))

// ---------------- 1. 看素材 ----------------

const AnalysisSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      category: z.string().describe('门头 / 环境 / 菜品 / 产品 / 人物 / 细节 / 价格 / 其他 之一'),
      description: z.string().describe('一句话描述画面内容，20 字以内'),
      quality: z.number().describe('画面质量 1–5'),
      hero: z.boolean().describe('是否适合做主镜头'),
      hasPerson: z.boolean(),
    }),
  ),
})

export async function analyzeAssets(assets: Asset[]): Promise<Map<string, AssetAnalysis>> {
  if (assets.some(a => a.kind !== 'image')) throw new Error('仅可分析已确认的静态图片')
  const out = new Map<string, AssetAnalysis>()
  if (isOffline()) {
    for (const a of assets) out.set(a.id, { category: '其他', description: a.originalName, quality: 3, hero: false, hasPerson: false, by: 'rule' })
    return out
  }
  for (let i = 0; i < assets.length; i += 12) {
    const batch = assets.slice(i, i + 12)
    const res = await llmJson({
      system: '你是资深的广告片导演和摄影指导，擅长快速判断素材能拍成什么镜头。',
      text: `下面是 ${batch.length} 张已确认的图片预览。逐个判断类别、内容、质量和是否适合做主镜头。id 必须原样使用图片上方标注的素材 id。`,
      images: batch.map((a) => ({ label: label(a), base64: thumbB64(a) })),
      schema: AnalysisSchema,
    })
    for (const it of res.items) {
      if (batch.some((a) => a.id === it.id)) {
        out.set(it.id, { ...it, quality: clamp(Math.round(it.quality), 1, 5), by: 'ai' })
      }
    }
  }
  return out
}

// ---------------- 2. 出创意 ----------------

const ConceptSchema = z.object({
  concepts: z.array(
    z.object({
      title: z.string(),
      logline: z.string().describe('一句话讲清楚这条片子'),
      templateId: z.string(),
      beats: z.array(z.string()).describe('3–6 段，每段一句话'),
    }),
  ),
})

function assetLines(assets: Asset[]) {
  return assets
    .map((a) => {
      const an = a.analysis
      const base = `- ${a.id}：${a.kind === 'video' ? `视频 ${a.duration?.toFixed(1)} 秒` : '图片'}，${a.width}x${a.height}`
      return an ? `${base}，类别：${an.category}，${an.description}，质量 ${an.quality}${an.hero ? '，适合主镜头' : ''}${an.hasPerson ? '，有人物' : ''}` : base
    })
    .join('\n')
}

function templateText(t: Template) {
  return `【${t.name}】id=${t.id}：${t.description}\n画面：${t.look}\n镜头：${t.camera}\n声音：${t.sound}\n结构：${t.beats.map((b) => `${b.name}（${b.intent}）`).join(' → ')}`
}

export async function makeConcepts(brief: Brief, assets: Asset[]): Promise<Concept[]> {
  if (isOffline()) return ruleConcepts(brief)
  const fixed = brief.templateId !== 'auto' ? getTemplate(brief.templateId) : undefined
  const res = await llmJson({
    system: '你是顶尖的广告创意总监，为小商家把一句很随意的需求变成好看、能打动人的短视频创意。' + creativeDirection('concepts'),
    text: [
      `用户的需求（原话）：「${brief.prompt}」`,
      `画幅 ${brief.ratio}，${brief.duration ? `时长约 ${brief.duration} 秒` : '时长自动'}。`,
      `素材清单：\n${assetLines(assets)}`,
      fixed ? `类型已经指定为：\n${templateText(fixed)}\n三个创意都用这个类型（templateId=${fixed.id}），但切入角度要明显不同。` : `可选类型：\n${TEMPLATES.map(templateText).join('\n\n')}\n根据需求选最合适的类型；三个创意可以是不同类型。`,
      brandText(brief),
      brief.brandDirection,
      '给出 3 个方向明显不同的创意。只能使用素材里真实存在的产品和场景，不要编造用户没提供的卖点、价格或店名。',
    ].filter(Boolean).join('\n\n'),
    images: assets.filter((a) => a.kind === 'image').slice(0, 20).map((a) => ({ label: label(a), base64: thumbB64(a) })),
    schema: ConceptSchema,
  })
  return res.concepts.slice(0, 3).map((c) => ({ ...c, id: nanoid(8), templateId: TEMPLATES.some((t) => t.id === c.templateId) ? c.templateId : (fixed?.id ?? guessTemplate(brief.prompt).id) }))
}

function brandText(brief: Brief) {
  if (brief.captions === false) return '这条片子不加字幕和落版，创意只能靠画面和声音讲清楚。'
  const brand = brief.brand?.trim()
  const line = brief.endLine?.trim()
  return [
    '成片可以在画面上叠加字幕文案（后期加），片尾有一个落版画面（口号 + 店名 + 补充信息）。',
    brand ? `店名 / 品牌：「${brand}」。` : '用户没有提供店名，任何地方都不要编造店名。',
    line ? `落版补充信息（用户提供的）：「${line}」。` : '',
  ].join('')
}

function ruleConcepts(brief: Brief): Concept[] {
  const first = brief.templateId !== 'auto' ? getTemplate(brief.templateId) : guessTemplate(brief.prompt)
  const others = brief.templateId !== 'auto' ? [] : TEMPLATES.filter((t) => t.id !== first.id && ['tvc', 'product', 'tandian', 'mood'].includes(t.id)).slice(0, 2)
  return [first, ...others].map((t) => ({
    id: nanoid(8),
    title: `${t.name}：${brief.prompt.slice(0, 18)}`,
    logline: t.description,
    templateId: t.id,
    beats: t.beats.map((b) => `${b.name}：${b.intent}`),
  }))
}

// ---------------- 3. 出分镜 ----------------

const BibleSchema = z.object({
  spaceLayout: z.string().describe('一句话固定全片空间平面布局与场景基调'),
  lightingLock: z.string().describe('固定全片的光源方向、色温与画面质感，供每镜复用防漂移'),
  subjectAnchors: z.array(z.string()).max(4).describe('主角/核心产品的固定外貌特征描述，防止跨镜走样'),
  soundPalette: z.string().describe('全片环境声与动作音效设计基调'),
})

const ShotSchema = z.object({
  kind: z.enum(['ai_first_frame', 'ai_reference', 'local_motion', 'source_video']),
  duration: z.number(),
  description: z.string().describe('给店主看的镜头说明，一句话'),
  prompt: z.string().describe('发给视频模型的完整中文提示词；local_motion 和 source_video 可为空'),
  caption: z.string().describe('这个镜头上叠加的字幕，14 个字以内；不需要就给空字符串'),
  frameAssetId: z.string().nullable(),
  endFrameAssetId: z.string().nullable().optional().describe('可选：仅当 ai_first_frame 需要自然过渡到下一张同场景照片时填入尾帧图片 ID，否则 null'),
  refAssetIds: z.array(z.string()),
  sourceAssetId: z.string().nullable(),
  sourceStart: z.number().nullable(),
  sourceEnd: z.number().nullable(),
})

const StoryboardSchema = z.object({
  title: z.string(),
  bible: BibleSchema.nullable().optional(),
  shots: z.array(ShotSchema),
  montages: z.array(z.object({ style: z.enum(['flash', 'grid']), assetIds: z.array(z.string()), afterShot: z.number() })),
  endCard: z.object({
    slogan: z.string().describe('片尾口号，12 个字以内'),
    subline: z.string().describe('落版补充信息，只能用用户提供的，没有就给空字符串'),
  }),
})

const DIRECTOR_RULES = `
镜头类型（kind）：
- ai_first_frame：用一张图片当视频第一帧，让画面动起来。原图会原样出现在片中。frameAssetId 必填（必须是图片），refAssetIds 留空。若两张同场景图适合一镜到底衔接，可在 endFrameAssetId 填尾帧图片 ID 做首尾帧过渡。时长 ${AI_MIN}–${AI_MAX} 秒。提示词以"以这张照片为第一帧"开头，写清机位、镜头运动、画面动作、光线和声音，保持原图人物器物外观不变。
- ai_reference：参考若干素材生成全新的画面（适合剧情、原图里没有的动作或场景）。refAssetIds 1–${MAX_REFS} 张图片。时长 ${AI_MIN}–${AI_MAX} 秒。提示词按 refAssetIds 顺序叫作"图片1、图片2……"，写明哪些东西要严格还原参考图。一个镜头内可写 2–3 个紧凑分切（如"镜头1（0–3秒）……镜头2（3–6秒）……"）。
- local_motion：原图加推拉平移动效，不花钱。frameAssetId 必填。时长 1.5–4 秒。
- source_video：截取用户上传的视频片段，不花钱。sourceAssetId、sourceStart、sourceEnd 必填，时长 1.5–6 秒。
- montages：剩下的图片用快闪（flash，每张约 0.45 秒）或拼图（grid，每页 4 张）出场；afterShot 是放在第几个镜头之后（从 0 开始，-1 表示放在最前）。

硬性要求：
1. 先输出全片视觉圣经（bible：空间平面、固定光影锁、核心主体外观锚点、声音基调），确保所有 AI 镜头光影与人物产品高度统一。
2. 每一张图片素材都必须"出现在画面上"：作为 ai_first_frame 或 local_motion 的 frameAssetId，或者放进 montages。只做 ai_reference 的参考不算出现。
3. 每一段视频素材至少用上一个 source_video 片段。
4. 所有提示词都写"画面中不出现任何新的文字、字幕或水印"。
5. 不编造用户没提供的店名、价格和卖点。
6. 镜头之间要有叙事和节奏，像一条真正的广告片，而不是素材的罗列。

字幕与落版（不加字幕时 caption 全部给空字符串）：
- caption 是后期叠加在画面上的字幕，每句 14 个字以内。不是每个镜头都要有字，留白同样重要。
- 字幕由后期叠加，视频提示词里写明画面不出现新的文字。
- 不要在最后一个镜头上放口号，口号放在 endCard.slogan，会单独做一个片尾落版画面（约 3 秒）。`

export async function buildStoryboard(brief: Brief, concept: Concept, assets: Asset[]): Promise<Storyboard> {
  const tpl = getTemplate(concept.templateId)
  const target = brief.duration || tpl.defaultDuration
  const soundRule = brief.bgmId ? '成片会统一加背景音乐，所以每个 AI 镜头的声音只要环境音和音效，不要背景音乐。' : `声音设计：${tpl.sound}`
  if (isOffline()) return ruleStoryboard(brief, tpl, assets, target, soundRule)

  const imgs = assets.filter((a) => a.kind === 'image')
  const res = await llmJson({
    system: '你是顶尖的广告片导演，负责把创意拆成可以直接拍摄（生成）的分镜。你的分镜会直接交给 Seedance 视频模型生成，每个 AI 镜头最长 15 秒。' + creativeDirection('shots'),
    text: [
      `用户的需求（原话）：「${brief.prompt}」`,
      `选定的创意：${concept.title}——${concept.logline}\n分段：${concept.beats.join(' / ')}`,
      `类型说明：\n${templateText(tpl)}`,
      `画幅 ${brief.ratio}，成片目标时长约 ${target} 秒（不含片尾落版）。${soundRule}`,
      brandText(brief),
      brief.brandDirection,
      `素材清单：\n${assetLines(assets)}`,
      DIRECTOR_RULES,
    ].filter(Boolean).join('\n\n'),
    images: imgs.slice(0, 30).map((a) => ({ label: label(a), base64: thumbB64(a) })),
    schema: StoryboardSchema,
  })
  return sanitize(res, assets, tpl, brief)
}

export function makeEndCard(brief: Brief, slogan = '', subline = ''): EndCard {
  const brand = brief.brand?.trim() ?? ''
  const sub = (brief.endLine?.trim() || subline.trim()).slice(0, 40)
  return {
    enabled: brief.captions !== false && Boolean(slogan.trim() || brand || sub),
    slogan: slogan.trim().slice(0, 20),
    brand,
    subline: sub,
    duration: 3,
  }
}

function sanitize(res: z.infer<typeof StoryboardSchema>, assets: Asset[], tpl: Template, brief: Brief): Storyboard {
  const cap = (c: string) => (brief.captions === false ? undefined : c.trim().slice(0, 30) || undefined)
  const byId = new Map(assets.map((a) => [a.id, a]))
  const isImg = (id?: string | null) => Boolean(id && byId.get(id)?.kind === 'image')
  const bible: ProductionBible | undefined = res.bible ? {
    spaceLayout: res.bible.spaceLayout.trim().slice(0, 140),
    lightingLock: res.bible.lightingLock.trim().slice(0, 120),
    subjectAnchors: res.bible.subjectAnchors.map(s => s.trim().slice(0, 80)).filter(Boolean).slice(0, 4),
    soundPalette: res.bible.soundPalette.trim().slice(0, 120),
  } : undefined
  const shots: Shot[] = []
  for (const s of res.shots) {
    const kind: ShotKind = s.kind
    const refs = s.refAssetIds.filter(isImg).slice(0, MAX_REFS)
    if ((kind === 'ai_first_frame' || kind === 'local_motion') && !isImg(s.frameAssetId)) continue
    if (kind === 'ai_reference' && !refs.length) continue
    if (kind === 'source_video') {
      const v = s.sourceAssetId ? byId.get(s.sourceAssetId) : undefined
      if (!v || v.kind !== 'video') continue
      const length = v.duration ?? 0
      if (length <= 0) continue
      const start = clamp(s.sourceStart ?? 0, 0, Math.max(0, length - 1))
      const end = clamp(s.sourceEnd ?? start + 3, Math.min(length, start + 1), Math.min(length, start + 6))
      shots.push(baseShot(shots.length, 'source_video', end - start, s.description, '', { source: { assetId: v.id, start, end }, caption: cap(s.caption) }))
      continue
    }
    const dur = kind === 'local_motion' ? clamp(s.duration, 1.5, 4) : clamp(Math.round(s.duration), AI_MIN, AI_MAX)
    const endFrameAssetId = kind === 'ai_first_frame' && isImg(s.endFrameAssetId) && s.endFrameAssetId !== s.frameAssetId
      ? s.endFrameAssetId! : undefined
    const compiledPrompt = kind.startsWith('ai_')
      ? compileSeedancePrompt({ kind, prompt: s.prompt, description: s.description, duration: dur, endFrameAssetId }, bible, {
          hasBgm: Boolean(brief.bgmId),
          hasEndFrame: Boolean(endFrameAssetId),
          sound: tpl.sound,
        })
      : s.prompt
    shots.push(baseShot(shots.length, kind, dur, s.description, compiledPrompt, {
      frameAssetId: kind === 'ai_reference' ? undefined : s.frameAssetId ?? undefined,
      endFrameAssetId,
      refAssetIds: kind === 'ai_reference' ? refs : [],
      caption: cap(s.caption),
    }))
  }
  const montages = res.montages
    .map((m) => ({ ...m, assetIds: m.assetIds.filter(isImg) }))
    .filter((m) => m.assetIds.length)
    .map((m) => ({
      id: nanoid(8),
      style: m.style,
      assetIds: m.assetIds,
      duration: m.style === 'flash' ? Math.round(m.assetIds.length * 0.45 * 10) / 10 : Math.max(2, Math.ceil(m.assetIds.length / 4) * 1.8),
      afterShot: clamp(Math.round(m.afterShot), -1, Math.max(-1, shots.length - 1)),
      status: 'pending' as const,
    }))
  return {
    templateId: tpl.id,
    title: res.title,
    bible,
    colorGrade: brief.colorGrade ?? 'natural',
    transition: brief.transition ?? 'cut',
    captionStyle: brief.captionStyle ?? tpl.captionStyle,
    exportQuality: brief.exportQuality ?? '720p',
    safeZone: brief.safeZone,
    shots,
    montages,
    endCard: makeEndCard(brief, res.endCard.slogan, res.endCard.subline),
    by: 'ai',
  }
}

function baseShot(index: number, kind: ShotKind, duration: number, description: string, prompt: string, extra: Partial<Shot>): Shot {
  return { id: nanoid(8), index, kind, duration, description, prompt, refAssetIds: [], status: 'pending', attempts: 0, ...extra }
}

// ---------- 规则导演（离线演练） ----------

function ruleStoryboard(brief: Brief, tpl: Template, assets: Asset[], target: number, soundRule: string): Storyboard {
  const imgs = assets.filter((a) => a.kind === 'image').sort((a, b) => score(b) - score(a))
  const vids = assets.filter((a) => a.kind === 'video')
  const shots: Shot[] = []
  const bible: ProductionBible = {
    spaceLayout: `以「${tpl.name}」场景氛围为主轴，主次景别连贯递进`,
    lightingLock: tpl.look,
    subjectAnchors: imgs.slice(0, 3).map(a => a.analysis?.description || a.originalName).filter(Boolean),
    soundPalette: brief.bgmId ? '干净自然环境音与动作细节音，不叠背景音乐' : tpl.sound,
  }

  // 剧情 / 品牌 / 氛围类：先用参考生成做一个电影感开场
  if (['tvc', 'brand', 'mood'].includes(tpl.id) && imgs.length) {
    const refs = imgs.slice(0, Math.min(MAX_REFS, 4))
    const names = refs.map((_, i) => `图片${i + 1}`).join('、')
    const raw = `${brief.prompt}。开场镜头，${tpl.look}。${tpl.camera}。参考${names}中的场景、物品和人物，外观严格还原参考图。${soundRule}`
    shots.push(
      baseShot(0, 'ai_reference', clamp(tpl.shotLength + 2, AI_MIN, AI_MAX), '电影感开场',
        compileSeedancePrompt({ kind: 'ai_reference', prompt: raw, description: '电影感开场', duration: tpl.shotLength + 2 }, bible, { hasBgm: Boolean(brief.bgmId), sound: tpl.sound }),
        { refAssetIds: refs.map((a) => a.id) }),
    )
  }

  // 主镜头：最好的几张图做"原图变动态"
  const budget = Math.max(tpl.shotLength, target * 0.7 - shots.reduce((n, s) => n + s.duration, 0))
  const heroCount = clamp(Math.round(budget / tpl.shotLength), 1, Math.min(6, imgs.length))
  const moves = ['镜头缓慢推进', '镜头缓慢环绕', '镜头轻微下降并推近', '镜头缓慢拉远']
  imgs.slice(0, heroCount).forEach((a, i) => {
    const what = a.analysis?.description ? `（${a.analysis.description}）` : ''
    const raw = `以这张照片为第一帧，${tpl.look}。${moves[i % moves.length]}，画面里的主体自然地动起来（热气、光影、水流或人物的细微动作），保持原图中物品和人物的外观、位置不变，不新增任何物品。${soundRule}`
    shots.push(
      baseShot(shots.length, 'ai_first_frame', tpl.shotLength, `原图变动态${what}`,
        compileSeedancePrompt({ kind: 'ai_first_frame', prompt: raw, description: `原图变动态${what}`, duration: tpl.shotLength }, bible, { hasBgm: Boolean(brief.bgmId), sound: tpl.sound }),
        { frameAssetId: a.id }),
    )
  })

  // 用户的视频：每段用上第一个镜头
  for (const v of vids) {
    const seg = v.segments?.[0] ?? { start: 0, end: Math.min(4, v.duration ?? 4) }
    const end = Math.min(seg.end, seg.start + 4)
    shots.splice(Math.max(1, shots.length - 1), 0, baseShot(0, 'source_video', end - seg.start, `素材视频片段（${v.originalName}）`, '', { source: { assetId: v.id, start: seg.start, end } }))
  }
  shots.forEach((s, i) => (s.index = i))
  return {
    templateId: tpl.id,
    title: `${tpl.name}：${brief.prompt.slice(0, 20)}`,
    bible,
    colorGrade: brief.colorGrade ?? 'natural',
    transition: brief.transition ?? 'cut',
    captionStyle: brief.captionStyle ?? tpl.captionStyle,
    exportQuality: brief.exportQuality ?? '720p',
    safeZone: brief.safeZone,
    shots,
    montages: [],
    endCard: makeEndCard(brief),
    by: 'rule',
  }
}

const score = (a: Asset) => (a.analysis?.hero ? 10 : 0) + (a.analysis?.quality ?? 3) + (a.width * a.height > 2_000_000 ? 1 : 0)

export type { LlmImage }
