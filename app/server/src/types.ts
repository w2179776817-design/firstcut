// 全部业务数据的结构定义。数据以 JSON 文件保存在 data/ 目录下。
import type { RevisionPlan } from './revisionTypes.js'

export type AssetKind = 'image' | 'video'

/** AI（或规则）对一张素材的理解 */
export interface AssetAnalysis {
  /** 素材类别：门头 / 环境 / 菜品 / 产品 / 人物 / 细节 / 价格 / 其他 */
  category: string
  /** 一句话描述画面内容 */
  description: string
  /** 画面质量 1–5 */
  quality: number
  /** 是否适合当主镜头 */
  hero: boolean
  /** 画面里有没有真人 */
  hasPerson: boolean
  by: 'ai' | 'rule'
}

/** 视频素材里自动切出来的一个镜头 */
export interface VideoSegment {
  start: number
  end: number
}

export interface Asset {
  id: string
  kind: AssetKind
  originalName: string
  /** 规范化后的文件（图片转成 jpg；视频保持原样），相对 data/ 的路径 */
  file: string
  /** 缩略图（jpg），相对 data/ 的路径。AI 导演分析素材时用它 */
  thumb: string
  /** 页面显示用的缩略图（WebP，更小）。旧素材没有，页面会改用 thumb */
  preview?: string
  width: number
  height: number
  /** 视频时长（秒） */
  duration?: number
  segments?: VideoSegment[]
  analysis?: AssetAnalysis
  createdAt: string
}

export type Ratio = '9:16' | '16:9' | '1:1' | '3:4' | '4:3'
export const COLOR_GRADES = ['natural', 'warm_film', 'cool_cinema', 'soft_mood', 'vivid_promo', 'bw_art'] as const
export type ColorGrade = typeof COLOR_GRADES[number]
export const TRANSITIONS = ['cut', 'dissolve', 'smooth', 'whip'] as const
export type TransitionStyle = typeof TRANSITIONS[number]
export const EXPORT_QUALITIES = ['720p', '1080p'] as const
export type ExportQuality = typeof EXPORT_QUALITIES[number]
export const CAPTION_STYLES = ['cinema', 'bold', 'editorial', 'kinetic', 'minimal_tag'] as const
export type CaptionStyle = typeof CAPTION_STYLES[number]

/** 全片共享的视觉圣经：保证跨镜头光影、空间与主角/产品外观一致 */
export interface ProductionBible {
  /** 空间方位与环境基调 */
  spaceLayout: string
  /** 固定光线色温与质感锁 */
  lightingLock: string
  /** 人物/核心产品外貌锚点 */
  subjectAnchors: string[]
  /** 全片环境声与音效基调 */
  soundPalette: string
}

/** 创作者可复用的品牌记忆卡 */
export interface BrandMemory {
  brand?: string
  slogan?: string
  endLine?: string
  visualTone?: string
  forbiddenClaims?: string
  defaultGrade?: ColorGrade
  defaultTransition?: TransitionStyle
  defaultCaptionStyle?: CaptionStyle
  exportQuality?: ExportQuality
  safeZone?: boolean
  updatedAt: string
}

export interface Brief {
  /** 用户说的那一句话（原样保存） */
  prompt: string
  /** 'auto' 表示由导演自动判断 */
  templateId: string
  ratio: Ratio
  /** 目标总时长（秒），0 表示自动 */
  duration: number
  /** auto = 一键全自动；review = 精修模式（每一关停下来等用户确认） */
  mode: 'auto' | 'review'
  assetIds: string[]
  /** 统一背景音乐（音乐库里的素材 id），没有则使用每个镜头自带的声音 */
  bgmId?: string
  /** 店名 / 品牌名（落版用，可空） */
  brand?: string
  /** 落版补充信息：地址、优惠、营业时间等（可空，只用用户提供的） */
  endLine?: string
  /** 是否加字幕和落版（默认 true） */
  captions?: boolean
  /** 确认预览时保存的品牌口号、视觉偏好和禁用表述。 */
  brandDirection?: string
  /** 全片统一调色风格 */
  colorGrade?: ColorGrade
  /** 镜头转场风格 */
  transition?: TransitionStyle
  /** 导出画质：720p 或 1080p */
  exportQuality?: ExportQuality
  /** 字幕排版样式 */
  captionStyle?: CaptionStyle
  /** 是否避开抖音/小红书右侧和底部 UI 安全区 */
  safeZone?: boolean
}

/** 落版：片尾的品牌画面 */
export interface EndCard {
  enabled: boolean
  /** 口号，例如"坐下来，慢一点。" */
  slogan: string
  brand: string
  subline: string
  duration: number
  /** 落版末尾只保留店名的秒数，包含在 duration 内。 */
  brandHoldSeconds?: number
}

/** 创意方向（关卡 1） */
export interface Concept {
  id: string
  title: string
  logline: string
  templateId: string
  /** 给用户看的分段说明 */
  beats: string[]
}

export type ShotKind =
  /** 小云雀：用用户的照片当第一帧，让原图动起来（原图会出现在画面里） */
  | 'ai_first_frame'
  /** 小云雀：参考用户的素材生成新画面（原图不会原样出现） */
  | 'ai_reference'
  /** 本地：原图加推拉平移动效（免费） */
  | 'local_motion'
  /** 本地：截取用户上传的视频片段（免费） */
  | 'source_video'

export type JobStatus = 'pending' | 'submitting' | 'running' | 'done' | 'failed'
/** A terminal provider receipt has been confirmed failed or canceled. */
export type ProviderState = 'intent' | 'unknown' | 'not_submitted' | 'accepted' | 'terminal'

export interface XyqJob {
  threadId: string
  runId: string
  link?: string
  submittedAt: string
  /** 提交请求已发出但结果未知时为 true —— 这种情况绝不能自动重提，避免重复扣费 */
  uncertain?: boolean
}

export interface Shot {
  id: string
  index: number
  kind: ShotKind
  /** 秒。AI 镜头 4–15；本地镜头可以更短 */
  duration: number
  /** 本地素材镜头的中心推拉。 */
  cameraMotion?: 'in' | 'out'
  /** 给用户看的镜头说明（中文） */
  description: string
  /** 发给视频模型的完整提示词 */
  prompt: string
  /** 这个镜头上叠加的字幕（后期加，不让视频模型画字） */
  caption?: string
  /** 分镜图（gpt-image 画的第一帧），相对 data/；有图时视频从这张图开始动 */
  keyframe?: string
  keyframeStatus?: 'running' | 'done' | 'failed'
  keyframeJobId?: string
  keyframeError?: string
  /** ai_first_frame / local_motion 使用的那张图 */
  frameAssetId?: string
  /** 可选尾帧图（Seedance 首尾帧桥接模式，让两镜自然衔接） */
  endFrameAssetId?: string
  /** ai_reference 参考的素材（最多 9 张图） */
  refAssetIds: string[]
  /** source_video 使用的片段 */
  source?: { assetId: string; start: number; end: number }
  status: JobStatus
  job?: XyqJob
  providerState?: ProviderState
  /** 生成好的镜头文件，相对 data/ */
  output?: string
  error?: string
  /** 已经重抽的次数 */
  attempts: number
}

export type MontageStyle = 'flash' | 'grid'

/** 快闪 / 拼图段落：保证剩下的素材也一张不丢 */
export interface MontageBlock {
  id: string
  style: MontageStyle
  assetIds: string[]
  duration: number
  /** 放在第几个镜头之后（-1 表示片头之前） */
  afterShot: number
  output?: string
  status: JobStatus
  error?: string
}

export interface Storyboard {
  templateId: string
  title: string
  shots: Shot[]
  montages: MontageBlock[]
  endCard?: EndCard
  /** 全片共享的视觉与光影圣经 */
  bible?: ProductionBible
  /** 全片后期参数（支持改片时免费原地重合成） */
  colorGrade?: ColorGrade
  transition?: TransitionStyle
  captionStyle?: CaptionStyle
  exportQuality?: ExportQuality
  safeZone?: boolean
  /** 由谁规划：AI 导演或规则 */
  by: 'ai' | 'rule'
}

export interface CoverageItem {
  assetId: string
  kind: AssetKind
  /** 出现方式，如 "镜头3 第一帧"、"快闪 2" */
  usedIn: string[]
  /** 在成片中第几秒出现（合成后才有） */
  at?: number
}

export interface CoverageReport {
  total: number
  covered: number
  items: CoverageItem[]
}

export type Stage =
  | 'created'
  | 'analyzing'
  | 'concepts'      // 关卡 1：等用户选创意
  | 'storyboarding'
  | 'storyboard'    // 关卡 2：等用户确认分镜
  | 'generating'
  | 'review_shots'  // 关卡 3：等用户看镜头、决定要不要重抽
  | 'assembling'
  | 'done'
  | 'error'

export interface Project {
  /** Server-issued confirmation for this immutable production batch. */
  /** An explicit single-shot reroll must never retry other failed shots. */
  rerollShotId?: string
  /** Recovery is scoped to one shot and can only query its original receipt. */
  recoverShotId?: string
  /** This attempt only renders local media, including after a restart. */
  repairLocal?: boolean
  productionScope?: { projectId: string; runId: string; assetIds: string[]; offline?: boolean; bgmId?: string }
  id: string
  title: string
  createdAt: string
  updatedAt: string
  brief: Brief
  stage: Stage
  /** 当前正在做什么（给页面显示进度） */
  activity?: string
  concepts?: Concept[]
  conceptId?: string
  storyboard?: Storyboard
  /** Settings authorized for generation of this storyboard, including retries after a restart. */
  approvedStoryboardSettings?: Pick<VideoSettings, 'videoModel' | 'resolution' | 'creditsPerSecond'>
  coverage?: CoverageReport
  /** 成片，相对 data/ */
  final?: string
  /** Binds accepted delivery coverage to this published file. */
  verifiedFinal?: string
  error?: string
  /** 已花费的积分（按生成前后的余额差累计） */
  creditsSpent: number
  revision?: RevisionPlan & { status: 'running' | 'applied' | 'failed'; error?: string; previousIds?: string[] }
  revisionWork?: { plan: RevisionPlan; shots: Shot[]; xyq: Pick<VideoSettings, 'videoModel' | 'resolution' | 'creditsPerSecond'> }
  log: { at: string; text: string }[]
}

export interface VideoSettings {
  videoModel: string
  resolution: '480p' | '720p'
  concurrency: number
  creditsPerSecond: number
}
