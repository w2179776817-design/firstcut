// 导演工作流：先想清楚再打草稿 → 监制按清单审稿 → 导演按意见改稿 → 审过才交给创作者。
// The language model behind the director barely reasons on its own, so the thinking is made explicit:
// the draft must write its reasoning first, a separate reviewer pass finds concrete problems,
// and the director rewrites against them. Code checks the hard limits between passes.

import { z } from 'zod'
import { TRIAL_FPS } from '../../shared/trialTiming.js'
import { ModelServiceError, structuredReply, type InputPart, type ModelMessage } from './operatorModel.js'

/** Visible seconds of one generated shot: 2.0 Fast renders 4–15 s per call, minus the edit handles. */
export const LOOP_SHOT_MIN = 3.5
export const LOOP_SHOT_MAX = 14.5
/** When the creator gave no length, the director chooses one inside this range. */
export const LOOP_FREE_MIN_TOTAL = 8
export const LOOP_FREE_MAX_TOTAL = 60
const MAX_FREE_SHOTS = 12
/** Speech a viewer can follow: about four Chinese characters per second. */
const CHARS_PER_SECOND = 4.2
/** The whole workflow stops starting new passes after this long, and keeps its best plan so far. */
export const LOOP_BUDGET_MS = 240_000
/** Older app builds wait at most three minutes for a plain JSON answer, so they get a shorter workflow. */
export const LOOP_BUDGET_PLAIN_MS = 150_000
const PASS_TIMEOUT_MS = 150_000

export const loopBibleSchema = z.object({
  storyArc: z.string().trim().min(1).max(260),
  characterLock: z.string().trim().max(260),
  visualTone: z.string().trim().min(1).max(220),
  soundDesign: z.string().trim().min(1).max(220),
  forbidden: z.string().trim().max(220),
})

const analysisSchema = z.object({
  request: z.string().trim().min(1).max(360),
  materials: z.string().trim().min(1).max(600),
  hook: z.string().trim().min(1).max(220),
  story: z.string().trim().min(1).max(400),
  structure: z.string().trim().min(1).max(300),
})

const loopShot = z.object({
  prompt: z.string().trim().min(1).max(1300),
  seconds: z.number(),
  assetIds: z.array(z.string()).max(8),
  cutIn: z.string().trim().min(1).max(220),
  cutOut: z.string().trim().min(1).max(220),
  chainFromPrevious: z.boolean(),
})

const loopPlanSchema = z.object({
  analysis: analysisSchema,
  directorMessage: z.string().trim().min(1).max(220),
  bible: loopBibleSchema,
  shots: z.array(loopShot).min(1).max(16),
  /** Files the director leaves out on purpose (app screenshots, duplicates, unusable shots), each with a reason. */
  skipped: z.array(z.object({ assetId: z.string(), reason: z.string().trim().min(1).max(80) })).max(16),
  /** Continuity locks: a fixed phrase for each person, product or space that must not drift, pasted verbatim into the shots it covers. */
  locks: z.array(z.object({
    name: z.string().trim().min(1).max(20),
    phrase: z.string().trim().min(4).max(90),
    shots: z.array(z.number().int()).max(16),
  })).max(8),
})

const revisedPlanSchema = loopPlanSchema.extend({
  changes: z.array(z.string().trim().min(1).max(120)).max(6),
})

const critiqueSchema = z.object({
  score: z.number(),
  verdict: z.enum(['pass', 'revise']),
  strengths: z.string().trim().max(260),
  problems: z.array(z.object({
    shot: z.number().int(),
    issue: z.string().trim().min(1).max(200),
    fix: z.string().trim().min(1).max(260),
  })).max(10),
})

export type LoopPlan = z.infer<typeof loopPlanSchema>
type Critique = z.infer<typeof critiqueSchema>

export type LoopStage = 'draft' | 'review' | 'revise' | 'recheck' | 'final'
export const loopStageLabels: Record<LoopStage, string> = {
  draft: '导演正在构思、打草稿…',
  review: '监制正在审稿，挑毛病…',
  revise: '导演正在按审稿意见改稿…',
  recheck: '监制正在复审…',
  final: '导演正在做最后一轮修改…',
}

/** What the creator sees about the review: how many passes ran and what the director changed. */
export interface SelfReview {
  rounds: number
  score?: number
  notes: string[]
}

export interface LoopContext {
  /** The brief, settings and image previews shared by every pass. */
  userContent: string | InputPart[]
  /** The director's standing instructions (role, craft rules, vision and brand guidance). */
  director: string
  /** Shot-to-shot cutting rules, sent as a second instruction. */
  cuts: string
  /** true: the director chooses shot count and durations. false: count and durations are fixed. */
  free: boolean
  count: number
  durations: number[]
  /** The total length she asked for, if any (free mode must match it). */
  stated?: number
  assetIds: string[]
  assetNames: Record<string, string>
  signal?: AbortSignal
  onStage?: (stage: LoopStage) => void
  /** How long the whole workflow may take (default LOOP_BUDGET_MS). */
  budgetMs?: number
}

function freeRules(ctx: LoopContext) {
  return '本片的镜头数量和每镜时长由你决定：每个镜头 ' + LOOP_SHOT_MIN + '～' + LOOP_SHOT_MAX + ' 秒（每镜的 seconds 字段），最多 ' + MAX_FREE_SHOTS + ' 个镜头。' +
    (ctx.stated
      ? '用户要的全片总长是 ' + ctx.stated + ' 秒，各镜 seconds 加起来必须正好等于它。'
      : '用户没定总长，你按内容在 ' + LOOP_FREE_MIN_TOTAL + '～' + LOOP_FREE_MAX_TOTAL + ' 秒之间取舍：宣传、探店通常 15～30 秒，单品或单个画面 8～15 秒，有剧情和台词的 20～40 秒。积分按秒计费，不要为了凑长度注水。') +
    '宁可少而完整：一个有人物动作、有因果的 8～12 秒长镜，胜过三个只把照片推近一下的 3.5 秒碎镜。' +
    '每份勾选的素材都必须至少出现在一个镜头的 assetIds 里，一镜最多参考 8 份，同一份素材可以在多镜重复参考。'
}

function lockedRules(ctx: LoopContext) {
  return '本片结构已经定好：正好 ' + ctx.count + ' 个镜头，各镜时长依次为 ' + ctx.durations.map(d => Number(d.toFixed(2)) + ' 秒').join('、') +
    '（seconds 字段照填这些数字）。在这个结构里把每一镜写到最好。'
}

/** The director and the reviewer both need to remember who executes the plan: a video model, not a film crew. */
const aiReality = '这条片全部由 AI 视频模型（Seedance 2.0 Fast）逐镜生成，不是实拍：没有摄影师、演员或剪辑师可以补拍、裁图、修图或人工核对。每镜 prompt 会原样发给视频模型，该镜 assetIds 里的图片原样附上。' +
  '所以 prompt 只写画面里看得到、听得到的内容（主体、动作、景别机位、光线、声音、台词），不写给人看的执行说明（如裁图、补拍、核对、执行前先…），不出现文件名或素材 ID。' +
  '用不上的素材（手机截图、软件界面、重复或模糊的照片）放进 skipped 并写明原因，不要硬塞进镜头；用户的真实照片一般都应该用上。'

/**
 * How Seedance 2.0 reads a prompt. Adapted from the MIT-licensed Seedance 2.0 skill by Emily2040
 * (multishot-grammar, shot-table, direct-for-the-model, reference contract; github.com/Emily2040/seedance-2.0),
 * which follows Volcengine's official 2.0 prompt guide, and from the continuity locks of zenstory-ai/drama-skills (MIT).
 */
const seedanceCraft = [
  '【Seedance 2.0 写法】视频模型像一个没见过你、不能提问、照字面执行的剧组，下面每条都要做到：',
  '1. 一段生成（一个 shot）里的事情若只是一个连续动作、一个场景，就写成一段话，不加镜头编号，按“主体和动作 → 场景 → 光线 → 一个镜头运动 → 声音 → 限制”的顺序。',
  '2. 若一段生成里要切镜（换角度、揭示、反应、换地点），用“镜头1：…镜头2：…镜头3：…”按事情发生的顺序写，切换用文字写明（如“镜头切至门口低机位”）。不要在 prompt 里写秒数或时间段（如 0–3秒），2.0 不认时间戳，节奏交给模型；需要停留就写成动作，如“停一拍”。',
  '3. 每个镜头块按固定顺序写：机位与切换方式（在哪一侧、什么景别、最多一个运镜，固定机位要写明“固定机位”）→ 主体的一个主要动作和神情 → 位置变化 → 这个镜头的声音和台词 → 最后一句锁定句：用和第一镜完全相同的字重复光源和颜色、每个出场人物的外形服装、他们相对固定地标（门、吧台、窗、圆桌）的位置。模型跨镜什么都记不住，不重复就会漂移。',
  '4. 一个镜头只给一个人做一个主要动作；画面里其他人继续做自己的小事（擦桌、低头看手机、聊天），绝不写“所有人不动”，否则会变成蜡像。',
  '5. 密度：一段 15 秒的生成最多排 3～4 个小镜头，每个小镜头至少要有约 3 秒；一句台词约每 12 个字要多占一个小镜头的时间；人和物的接触、换地点更费时间。太挤就拆成两段生成。',
  '6. 照字面写：不用比喻和成语（“脸沉下来”会被画成脸变灰）；情绪写成一个简单的词加一个身体动作，如“愣住，有点慌，喉结动了一下”；颜色写成真实光源，如“头顶暖黄吊灯”，不写“温馨氛围”。',
  '7. 参考图的用法写清楚“学什么、不学什么”，不写文件名：例如“店门外观、招牌和暖光照参考图里的夜间门头；不照搬照片上的黄色大字、水印和手机界面”；人物参考只继承脸、发型、身材和衣服，不继承照片里的背景、姿势、构图、文字和光线。',
  '8. 连戏锁（locks）：给每个不能变的人物、商品或空间定一句固定短语（例如 店员：“二十多岁短发女店员，穿格纹衬衫和棕色围裙”；店内：“门在画面左侧，木吧台在右侧，头顶暖黄吊灯”），在 shots 里列出它出现的镜头号（从 1 开始），并把这句短语一字不改地写进这些镜头的 prompt。',
].join('\n')

const thinkFirst = '先想清楚再写分镜，把思路写进 analysis（这是你的工作底稿，不给客户看）：' +
  'request 逐条列出用户点名的硬要求（剧情、台词、店名地名、风格、时长、禁忌），店名地名照抄、一字不改；' +
  'materials 逐张说清每张图实际拍了什么（看图说话，不要猜），哪张最有吸引力、哪张只适合做氛围或过场，哪张是截图/海报不能直接当场景；' +
  'hook 写开头 2 秒具体拍什么能让人停下来（动作、声音、反差或悬念，不要空镜慢推门头）；' +
  'story 写清这条片的起承转合或节奏线：谁、想要什么、发生了什么、怎么自然落到店铺或产品上；' +
  'structure 写为什么这样分镜、时长怎么分配（重点镜头给足时间，过场短）。' +
  '用户给的信息不够时（比如没说卖点、招牌菜、目标人群），根据图片做出大胆而合理的创意判断，并在 directorMessage 结尾用一句话问创作者最想突出什么，方便下一轮调整。' +
  '图片里的店名、招牌或地址和用户写的不一致时，不要躲开不拍：台词先按用户写的念，并在 directorMessage 里直接问清以哪个为准（例如：招牌上是“东忆”，你写的是“东亿”，以哪个为准？）。有素材放进 skipped 时，directorMessage 也用半句话说明哪张没用、为什么。'

const reviewerBrief = [
  '你是严格的广告短片监制，在方案交给客户前审稿。你不重写方案，只挑出真正影响成片的毛病，并给出能直接照改的修改意见。逐条对照：',
  '1. 需求：用户点名的要求（剧情、台词、店名地名、风格、时长、禁忌）是否全部做到、而且做得像样；店名地名一字不能错；没被要求的东西不要硬加。',
  '2. 开头：前 2 秒有没有让人停下来的钩子（动作、声音、反差、悬念），而不是空镜或对着门头慢推。',
  '3. 不能是照片幻灯片：每镜都要有人或物在做事、有变化、有目的；不允许“对着一张照片缓慢推近”凑镜头；镜头之间要有因果或情绪递进。',
  '4. 剧情（若要求）：主角是谁、想要什么、遇到什么、怎么转变，结尾落到店铺；同一人物的外貌服装前后一致。',
  '5. 台词（若要求）：口语、像真人会说的话，不念广告词；每句在该镜时长内说得完（每秒约 4 个字）；标明谁在画面里说、谁画外说。',
  '6. 可拍性：这是 AI 视频模型逐镜生成，不是实拍。每镜写清主体、动作、景别机位、光线、入镜和出镜；内容要和该镜参考图的真实画面一致（对照图片核查）；prompt 里不能有给人看的执行说明（裁图、补拍、人工核对）、文件名或素材 ID；手机截图、软件界面不能当成场景，应放进 skipped 说明原因而不是硬塞进镜头；2.0 Fast 单镜 4～15 秒，不要在一镜里塞太多动作、复杂的多人精细互动或画内文字。',
  '6b. 图片里的店名招牌与用户写的不一致时，directorMessage 必须直接问清以哪个为准，不能用躲开招牌的办法回避。',
  '7. 节奏：镜头数量和每镜时长是否服务于内容；3.5 秒的碎镜太多会乱；同一场景的相邻镜头要明显换景别或角度。',
  '8. 结尾：动作落稳，留一个记忆点（店名、招牌、一句话），不硬塞卖点。',
  '9. 不编造价格、功效、优惠等用户没给的信息。',
  '10. Seedance 写法：prompt 里有秒数或时间段要改成“镜头1/镜头2”按顺序写；每个镜头块结尾要有锁定句（光源颜色、人物外形、相对地标的位置，用词前后一致）；一镜只有一个主要动作，其他人要有自己的小事而不是全体静止；不用比喻，情绪要落到一个身体动作；一段生成里小镜头太多、台词太长就要拆。',
  '11. 连戏锁：locks 里的每句短语，是否一字不改地出现在它列出的每个镜头里；该锁的人物、商品、空间有没有漏锁。参考图是否写清学什么、不学什么。',
  '打分 1～10：只有 8 分及以上、且没有严重问题才给 pass。problems 按严重程度排序，每条写清哪一镜（全片写 0）、问题是什么、具体怎么改（给出可以直接替换的写法）。“代码检查”列出的硬性问题必须原样列入 problems。strengths 写一句这版值得保留的地方。',
].join('\n')

const reviseBrief = (later: boolean) => '下面是你刚写的方案和监制的审稿意见。逐条认真修改：问题要真正解决，不要只换措辞；保留监制认可的部分；“代码检查”列出的硬性问题必须全部解决。' +
  '输出修改后的完整方案（analysis 也按新思路重写）。changes 用创作者能看懂的大白话写' + (later ? '相对最初草稿累计改了什么（汇总前后几轮，不要只写这一轮）' : '这次改了什么') +
  '，每条一句，最多 6 条，不要写文件名或素材 ID。directorMessage 重新写，像跟创作者聊天一样讲这一版怎么拍，少用行话。'

const speech = /[“"「『]([^”"」』]{2,})[”"」』]/g
/** Seconds written into a shot (0–3秒, 3-7 秒, 第2秒到第5秒): 2.0 does not follow them. */
const timestamp = /\d+(?:\.\d+)?\s*(?:秒|s)?\s*(?:[-–—~～]|到|至)\s*\d+(?:\.\d+)?\s*(?:秒|s(?![a-z]))|第\s*\d+(?:\.\d+)?\s*秒/i
const spoken = (text: string) => Array.from(text.replace(/[\s，。、；：！？,.;:!?…—·"'“”‘’「」『』]/g, '')).length

/** Hard limits code can check for sure: shot count, durations, references, coverage, speakable lines. */
export function inspectPlan(plan: LoopPlan, ctx: LoopContext): string[] {
  const out: string[] = []
  const shots = plan.shots
  if (!ctx.free && shots.length !== ctx.count) out.push('必须正好 ' + ctx.count + ' 个镜头，现在是 ' + shots.length + ' 个。')
  if (ctx.free) {
    if (shots.length > MAX_FREE_SHOTS) out.push('镜头太多（' + shots.length + ' 个），最多 ' + MAX_FREE_SHOTS + ' 个，请合并成更完整的长镜。')
    shots.forEach((s, i) => {
      if (!(s.seconds >= LOOP_SHOT_MIN && s.seconds <= LOOP_SHOT_MAX)) out.push('第 ' + (i + 1) + ' 镜 ' + s.seconds + ' 秒，超出 ' + LOOP_SHOT_MIN + '～' + LOOP_SHOT_MAX + ' 秒。')
    })
    const total = Number(shots.reduce((n, s) => n + s.seconds, 0).toFixed(2))
    if (ctx.stated && Math.abs(total - ctx.stated) > 0.6) out.push('各镜加起来 ' + total + ' 秒，必须正好等于用户要的 ' + ctx.stated + ' 秒。')
    if (!ctx.stated && (total < LOOP_FREE_MIN_TOTAL - 0.5 || total > LOOP_FREE_MAX_TOTAL)) out.push('全片 ' + total + ' 秒，请控制在 ' + LOOP_FREE_MIN_TOTAL + '～' + LOOP_FREE_MAX_TOTAL + ' 秒。')
  }
  const known = new Set(ctx.assetIds)
  const unknown = [...new Set(shots.flatMap(s => s.assetIds).filter(id => !known.has(id)))]
  if (unknown.length) out.push('用了不存在的素材 ID：' + unknown.join('、') + '，只能用给出的素材 ID。')
  const used = new Set([...shots.flatMap(s => s.assetIds), ...plan.skipped.map(s => s.assetId)])
  const missing = ctx.assetIds.filter(id => !used.has(id))
  if (missing.length) out.push('这些素材既没有安排进镜头，也没有放进 skipped 说明原因：' + missing.map(id => (ctx.assetNames[id] ?? '素材') + '（' + id + '）').join('、') + '。')
  const parked = plan.skipped.filter(s => known.has(s.assetId)).map(s => s.assetId)
  const both = parked.filter(id => shots.some(s => s.assetIds.includes(id)))
  if (both.length) out.push('这些素材放进了 skipped 却又用在镜头里：' + both.map(id => ctx.assetNames[id] ?? id).join('、') + '，二选一。')
  if (ctx.assetIds.length && parked.length >= ctx.assetIds.length) out.push('不能把所有素材都放进 skipped，用户的真实照片要用上。')
  for (const lock of plan.locks) {
    const missingIn = [...new Set(lock.shots)].filter(n => n >= 1 && n <= shots.length && !shots[n - 1].prompt.includes(lock.phrase))
    if (missingIn.length) out.push('连戏锁「' + lock.name + '」的短语“' + lock.phrase + '”没有一字不改地写进第 ' + missingIn.join('、') + ' 镜。')
  }
  shots.forEach((s, i) => {
    const seconds = ctx.free ? s.seconds : ctx.durations[i]
    if (!seconds) return
    if (timestamp.test(s.prompt)) out.push('第 ' + (i + 1) + ' 镜写了秒数或时间段，Seedance 2.0 不认时间戳，请改成“镜头1/镜头2”按顺序写。')
    const inner = new Set([...s.prompt.matchAll(/镜头\s*([0-9一二三四五六七八九])\s*[:：]/g)].map(m => m[1])).size
    if (inner > 1 && seconds / inner < 2.5) out.push('第 ' + (i + 1) + ' 镜一段里排了 ' + inner + ' 个小镜头，平均每个不到 2.5 秒，太挤了，请合并或拆成两段生成。')
    const chars = [...s.prompt.matchAll(speech)].reduce((n, m) => n + spoken(m[1]), 0)
    if (chars > seconds * CHARS_PER_SECOND + 1) out.push('第 ' + (i + 1) + ' 镜台词约 ' + chars + ' 个字，' + Number(seconds.toFixed(2)) + ' 秒说不完（每秒约 4 个字），请删短台词或给这镜更多时间。')
  })
  return out
}

const describe = (plan: LoopPlan) => JSON.stringify({
  analysis: plan.analysis, directorMessage: plan.directorMessage, bible: plan.bible,
  shots: plan.shots.map((s, i) => ({ shot: i + 1, ...s })),
})

const hardList = (problems: string[]) => problems.length ? '【代码检查发现的硬性问题】\n' + problems.map(p => '- ' + p).join('\n') : '【代码检查】没有发现硬性问题。'

/**
 * Runs the director's draft, the reviewer's critique and up to two rewrites, within a time budget.
 * Only the draft is required; a failed review or rewrite keeps the best plan so far.
 */
export async function runDirectorLoop(ctx: LoopContext): Promise<{ plan: LoopPlan; selfReview?: SelfReview }> {
  const started = Date.now()
  const left = () => (ctx.budgetMs ?? LOOP_BUDGET_MS) - (Date.now() - started)
  const timeout = () => Math.max(20_000, Math.min(PASS_TIMEOUT_MS, left()))
  const rules = ctx.free ? freeRules(ctx) : lockedRules(ctx)
  const directorInput = (...extra: ModelMessage[]): ModelMessage[] => [
    { role: 'developer', content: ctx.director + '\n' + aiReality + '\n' + rules + '\n' + seedanceCraft + '\n' + thinkFirst },
    ...(ctx.cuts ? [{ role: 'developer' as const, content: ctx.cuts }] : []),
    { role: 'user', content: ctx.userContent },
    ...extra,
  ]
  const planTokens = Math.max(7000, (ctx.free ? 8 : ctx.count) * 950)
  const timings: string[] = []
  const timed = async <T>(label: string, work: () => Promise<T>) => {
    const at = Date.now()
    try { return await work() } finally { timings.push(label + ' ' + ((Date.now() - at) / 1000).toFixed(1) + 's') }
  }

  ctx.onStage?.('draft')
  let best = await timed('草稿', () => structuredReply({
    name: 'director_draft', schema: loopPlanSchema, maxTokens: planTokens, reasoningEffort: 'high',
    timeoutMs: timeout(), signal: ctx.signal, input: directorInput(),
  }))
  let bestProblems = inspectPlan(best, ctx)
  const notes: string[] = []
  let rounds = 0
  let score: number | undefined

  const review = async (stage: 'review' | 'recheck'): Promise<Critique | undefined> => {
    if (ctx.signal?.aborted || left() < 30_000) return undefined
    ctx.onStage?.(stage)
    try {
      return await timed(stage === 'review' ? '审稿' : '复审', () => structuredReply({
        name: 'director_review', schema: critiqueSchema, maxTokens: 3200, reasoningEffort: 'high',
        timeoutMs: timeout(), signal: ctx.signal, input: [
          { role: 'developer', content: reviewerBrief + '\n' + aiReality + '\n' + seedanceCraft },
          { role: 'user', content: ctx.userContent },
          { role: 'user', content: '【待审方案】\n' + describe(best) + '\n' + (ctx.free ? '' : '（结构固定：' + lockedRules(ctx) + '）\n') + hardList(bestProblems) },
        ],
      }))
    } catch (error) {
      if (!(error instanceof ModelServiceError)) throw error
      return undefined
    }
  }
  const revise = async (stage: 'revise' | 'final', critique: Critique) => {
    if (ctx.signal?.aborted || left() < 35_000) return false
    ctx.onStage?.(stage)
    try {
      const next = await timed(stage === 'revise' ? '改稿' : '再改', () => structuredReply({
        name: 'director_revision', schema: revisedPlanSchema, maxTokens: planTokens, reasoningEffort: 'high',
        timeoutMs: timeout(), signal: ctx.signal, input: directorInput({
          role: 'user',
          content: reviseBrief(stage === 'final') + '\n【你的方案】\n' + describe(best) + '\n【监制审稿意见】\n' + JSON.stringify(critique) + '\n' + hardList(bestProblems),
        }),
      }))
      const problems = inspectPlan(next, ctx)
      // A rewrite that breaks the fixed structure, or adds hard problems, does not replace a sounder plan.
      if (!ctx.free && next.shots.length !== ctx.count && best.shots.length === ctx.count) return false
      if (problems.length > bestProblems.length) return false
      const { changes, ...plan } = next
      best = plan
      bestProblems = problems
      rounds++
      // The last rewrite summarises every change since the first draft; an earlier one lists its own.
      if (stage === 'final') notes.splice(0, notes.length, ...changes)
      else for (const change of changes) if (!notes.includes(change)) notes.push(change)
      return true
    } catch (error) {
      if (!(error instanceof ModelServiceError)) throw error
      return false
    }
  }

  // The score shown is that of the plan she receives, so it only counts when no rewrite followed the review.
  const first = await review('review')
  if (first) {
    score = first.score
    if (first.verdict === 'revise' || first.score < 8 || bestProblems.length) {
      score = undefined
      if (await revise('revise', first)) {
        const second = await review('recheck')
        if (second) {
          score = second.score
          // A plan the reviewer still finds weak, or one with hard problems left, gets one more rewrite.
          if (second.score < 7 || bestProblems.length) { if (await revise('final', second)) score = undefined }
        }
      } else score = first.score
    }
  } else if (bestProblems.length) {
    // Without a reviewer the hard problems still get one rewrite.
    await revise('revise', { score: 5, verdict: 'revise', strengths: '', problems: [] })
  }
  console.info('[导演工作流] ' + timings.join(' · ') + (score !== undefined ? ' · 评分 ' + score : '') + ' · 改稿 ' + rounds + ' 轮 · 剩余问题 ' + bestProblems.length)
  return {
    plan: best,
    ...(first ? { selfReview: { rounds, ...(score !== undefined ? { score: Math.max(1, Math.min(10, Math.round(score))) } : {}), notes: notes.slice(0, 6) } } : {}),
  }
}

/** Frame-aligned durations for a free plan: each shot within the limits, summing to the stated total when there is one. */
export function settleDurations(seconds: number[], stated?: number): number[] {
  const minF = Math.round(LOOP_SHOT_MIN * TRIAL_FPS), maxF = Math.round(LOOP_SHOT_MAX * TRIAL_FPS)
  const clamp = (f: number) => Math.min(maxF, Math.max(minF, f))
  let frames = seconds.map(s => clamp(Math.round((Number.isFinite(s) ? s : LOOP_SHOT_MIN) * TRIAL_FPS)))
  const sum = () => frames.reduce((n, f) => n + f, 0)
  const target = stated !== undefined ? Math.round(stated * TRIAL_FPS)
    : sum() > LOOP_FREE_MAX_TOTAL * TRIAL_FPS ? LOOP_FREE_MAX_TOTAL * TRIAL_FPS : undefined
  if (target !== undefined) {
    if (target < minF * frames.length || target > maxF * frames.length) throw new Error('导演给的镜头数放不进 ' + (target / TRIAL_FPS) + ' 秒，请重试或调整时长。')
    const scale = target / sum()
    frames = frames.map(f => clamp(Math.round(f * scale)))
    // Settle the rounding difference one frame at a time on shots that still have room.
    for (let guard = 0; sum() !== target && guard < 100_000; guard++) {
      const grow = sum() < target
      const i = frames.reduce((pick, f, j) => (grow ? f < maxF && (pick < 0 || f < frames[pick]) : f > minF && (pick < 0 || f > frames[pick])) ? j : pick, -1)
      if (i < 0) break
      frames[i] += grow ? 1 : -1
    }
  }
  return frames.map(f => f / TRIAL_FPS)
}

/** Every selected file appears at least once: a missing one joins the shot with the fewest references. */
export function coverAssets(slots: string[][], assetIds: string[]): string[][] {
  const out = slots.map(ids => [...new Set(ids)])
  for (const id of assetIds) {
    if (out.some(ids => ids.includes(id))) continue
    const open = out.map((ids, i) => [ids.length, i] as const).filter(([n]) => n < 8).sort((a, b) => a[0] - b[0])[0]
    if (!open) return slots
    out[open[1]].push(id)
  }
  return out
}
