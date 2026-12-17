import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { VideoSettings } from './types.js'
import { z } from 'zod'

const here = dirname(fileURLToPath(import.meta.url))

export const APP_ROOT = resolve(here, '../..')
const configuredDataDir = resolve(process.env.STUDIO_DATA_DIR ?? join(APP_ROOT, 'data'))
mkdirSync(configuredDataDir, { recursive: true })
// Resolve the operator-configured root once. Paths and containment checks below it share this root.
export const DATA_DIR = realpathSync(configuredDataDir)
const deployDataIdentity = join(APP_ROOT, '.deploy-data-identity')
if (existsSync(deployDataIdentity)) {
  const { dev, ino } = statSync(DATA_DIR, { bigint: true })
  if (readFileSync(deployDataIdentity, 'utf8').trim() !== String(dev) + ':' + String(ino))
    throw new Error('实际业务目录与发布前核验的目录不一致，已停止启动。')
}
export const PORT = Number(process.env.PORT ?? 8787)
/** 网页访问密码；为空时不设密码（只在本机使用时） */
export const PASSWORD = process.env.STUDIO_PASSWORD ?? ''

export const dirs = {
  assets: join(DATA_DIR, 'assets'),
  projects: join(DATA_DIR, 'projects'),
  music: join(DATA_DIR, 'music'),
  tmp: join(DATA_DIR, 'tmp'),
}
for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true })

/** 把相对 data/ 的路径变成绝对路径 */
export const dataPath = (rel: string) => join(DATA_DIR, rel)

const configuredModel = process.env.STUDIO_LANGUAGE_MODEL?.trim() ?? ''
export const LANGUAGE_MODEL = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(configuredModel) ? configuredModel : 'gpt-6.2-sol'
const officialBase = 'https://api.openai.com/v1'
const modelId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/)
const secret = z.string().trim().max(8192).optional()
const operatorSchema = z.object({
  language: z.object({ apiKey: secret, baseUrl: z.string().optional() }).optional(),
  image: z.object({ apiKey: secret, baseUrl: z.string().optional(), model: modelId.optional() }).optional(),
  xyq: z.object({
    videoModel: modelId.optional(), resolution: z.enum(['480p', '720p']).optional(),
    concurrency: z.number().int().min(1).max(6).optional(), creditsPerSecond: z.number().positive().optional(),
  }).optional(),
  // Read only for an explicit operator migration from the original settings schema.
  llm: z.object({ provider: z.string().optional(), baseUrl: z.string().optional(), apiKey: secret }).optional(),
})

function operatorConfig(): z.infer<typeof operatorSchema> {
  const file = process.env.STUDIO_OPERATOR_CONFIG
  if (!file) return {}
  try {
    if (!isAbsolute(file)) throw new Error()
    const resolved = realpathSync(file)
    const inside = (root: string) => {
      const rel = relative(root, resolved)
      return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
    }
    const dataRoot = realpathSync(DATA_DIR)
    if (inside(join(APP_ROOT, 'web')) || inside(join(APP_ROOT, 'node_modules'))) throw new Error()
    const legacyPath = join(dataRoot, 'settings.json')
    if ((inside(realpathSync(APP_ROOT)) || inside(dataRoot)) && resolved !== legacyPath) throw new Error()
    return operatorSchema.parse(JSON.parse(readFileSync(resolved, 'utf8')))
  } catch {
    throw new Error('工作室运营配置无法载入，请检查服务端文件位置、权限及格式。')
  }
}

const operator = operatorConfig()

function serviceBase(raw: string, label = '图像服务'): string {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error()
    return url.href.replace(/\/+$/, '')
  } catch {
    throw new Error(`工作室运营配置中的${label}地址无效。`)
  }
}
const legacy = operator.llm?.provider === 'openai_compatible' ? operator.llm : undefined
const legacyBase = legacy?.baseUrl?.trim() ? serviceBase(legacy.baseUrl.trim()) : ''
const official = (base: string) => base === officialBase || base === 'https://api.openai.com'
const normalizeBase = (base: string) => official(base) ? officialBase : base
const languageFileBase = operator.language?.baseUrl?.trim()
  ? normalizeBase(serviceBase(operator.language.baseUrl.trim(), '语言服务'))
  : ''

export function operatorLanguageModel() {
  const envKey = process.env.OPENAI_API_KEY?.trim()
  const envBaseRaw = process.env.OPENAI_BASE_URL?.trim()
  const envBase = envBaseRaw ? normalizeBase(serviceBase(envBaseRaw, '语言服务')) : ''
  if (envKey) {
    return {
      model: LANGUAGE_MODEL,
      baseUrl: envBase || officialBase,
      apiKey: envKey !== LANGUAGE_MODEL ? envKey : '',
    }
  }
  const fileKey = operator.language?.apiKey?.trim()
  if (fileKey) {
    return {
      model: LANGUAGE_MODEL,
      baseUrl: languageFileBase || officialBase,
      apiKey: fileKey !== LANGUAGE_MODEL ? fileKey : '',
    }
  }
  const baseUrl = envBase || languageFileBase || officialBase
  const legacyKey = baseUrl === officialBase && official(legacyBase) ? legacy?.apiKey?.trim() : ''
  return {
    model: LANGUAGE_MODEL,
    baseUrl,
    apiKey: legacyKey && legacyKey !== LANGUAGE_MODEL ? legacyKey : '',
  }
}

const image = operator.image
const dedicatedImage = image?.baseUrl !== undefined || image?.apiKey !== undefined
const imageBase = dedicatedImage ? serviceBase(image?.baseUrl || officialBase, '图像服务') : legacyBase || officialBase

export function operatorImageModel() {
  const lang = operatorLanguageModel()
  const normalizedImageBase = normalizeBase(imageBase)
  const imageKey = dedicatedImage ? image?.apiKey : (legacyBase ? legacy?.apiKey : '')
  const apiKey = imageKey || (normalizedImageBase === lang.baseUrl ? lang.apiKey : '')
  return { model: image?.model ?? 'gpt-image-2', baseUrl: normalizedImageBase, apiKey }
}

export function loadSettings(): { xyq: VideoSettings } {
  return { xyq: {
    videoModel: 'seedance2.0_fast_vision', resolution: '720p', concurrency: 3, creditsPerSecond: 6,
    ...operator.xyq,
  } }
}

/** 小云雀 Access Key：优先环境变量，其次 ~/.config/xyq/access_key */
export function xyqAccessKey(): string {
  if (process.env.XYQ_ACCESS_KEY) return process.env.XYQ_ACCESS_KEY.trim()
  const f = join(homedir(), '.config/xyq/access_key')
  return existsSync(f) ? readFileSync(f, 'utf8').trim() : ''
}
