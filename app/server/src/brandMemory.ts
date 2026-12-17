// 品牌记忆卡：持久保存店名、口号、色调偏好、禁用词与默认后期设置，每次创作自动复用。

import { readFileSync } from 'node:fs'
import { writeJson } from './store.js'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { DATA_DIR } from './config.js'
import { CAPTION_STYLES, COLOR_GRADES, EXPORT_QUALITIES, TRANSITIONS, type BrandMemory } from './types.js'

const BrandMemorySchema = z.object({
  brand: z.string().trim().max(20).optional(),
  slogan: z.string().trim().max(40).optional(),
  endLine: z.string().trim().max(40).optional(),
  visualTone: z.string().trim().max(200).optional(),
  forbiddenClaims: z.string().trim().max(200).optional(),
  defaultGrade: z.enum(COLOR_GRADES).optional(),
  defaultTransition: z.enum(TRANSITIONS).optional(),
  defaultCaptionStyle: z.enum(CAPTION_STYLES).optional(),
  exportQuality: z.enum(EXPORT_QUALITIES).optional(),
  safeZone: z.boolean().optional(),
}).strict()

const memoryPath = join(DATA_DIR, 'brand-memory.json')
const storedBrandMemory = BrandMemorySchema.extend({ updatedAt: z.string() })
const updateBrandMemory = BrandMemorySchema.extend({ expectedUpdatedAt: z.string().max(64).optional() })

export function loadBrandMemory(): BrandMemory {
  try {
    return storedBrandMemory.parse(JSON.parse(readFileSync(memoryPath, 'utf8')))
  } catch {
    return { updatedAt: '' }
  }
}

export function saveBrandMemory(profile: z.infer<typeof BrandMemorySchema>): BrandMemory {
  const previous = Date.parse(loadBrandMemory().updatedAt) || 0
  const next = { ...BrandMemorySchema.parse(profile), updatedAt: new Date(Math.max(Date.now(), previous + 1)).toISOString() }
  writeJson(memoryPath, next, 0o600, true)
  return next
}

export function brandProductionDefaults() {
  const memory = loadBrandMemory()
  return {
    brand: memory.brand, endLine: memory.endLine, brandDirection: brandMemoryContext(memory) || undefined,
    colorGrade: memory.defaultGrade,
    transition: memory.defaultTransition, captionStyle: memory.defaultCaptionStyle,
    exportQuality: memory.exportQuality, safeZone: memory.safeZone,
  }
}

/** 格式化为导演上下文，避免编造未经确认的信息 */
function brandMemoryContext(memory: BrandMemory): string {
  const lines: string[] = []
  if (memory.slogan) lines.push(`常用品牌口号：「${memory.slogan}」`)
  if (memory.visualTone) lines.push(`品牌视觉气质偏好：${memory.visualTone}`)
  if (memory.forbiddenClaims) lines.push(`严禁出现的表述/卖点：${memory.forbiddenClaims}`)
  return lines.length ? `【创作者品牌记忆卡】\n${lines.join('\n')}` : ''
}

export function registerBrandMemory(app: FastifyInstance) {
  app.get('/api/brand-memory', async () => loadBrandMemory())
  app.put('/api/brand-memory', async (req, reply) => {
    const parsed = updateBrandMemory.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: '品牌记忆字段格式不正确。' })
    const { expectedUpdatedAt, ...profile } = parsed.data
    if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== loadBrandMemory().updatedAt)
      return reply.code(409).send({ error: '品牌记忆已在另一处更新。请重新打开后确认修改。' })
    return saveBrandMemory(profile)
  })
}
