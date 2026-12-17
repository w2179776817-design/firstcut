import { realpathSync, statSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { DATA_DIR } from './config.js'
import { getAsset, getProject } from './store.js'
import { projectAssets as confirmedAssets } from './projectAssets.js'
import { AUDIO_EXT } from './media.js'
import { publishedProductionFinal } from './productionDelivery.js'
import type { Asset, Project } from './types.js'

export const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)

const videoOrImage = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.mp4', '.webm', '.mov', '.m4v', '.mkv', '.avi', '.flv', '.wmv'])
const assetPaths = (asset: Asset) => [asset.file, asset.thumb, asset.preview]

/** Paths in records are server-authored. Refuse aliases, symlinks and files outside this owner. */
function safeFile(path: unknown, prefix: string, types = videoOrImage): path is string {
  if (typeof path !== 'string' || !path.startsWith(prefix + '/') || !types.has(extname(path).toLowerCase())) return false
  if (path.includes('\\') || path.split('/').some(s => !s || s === '.' || s === '..' || /[\x00-\x1f]/.test(s))) return false
  try {
    const base = realpathSync(DATA_DIR)
    const real = realpathSync(join(base, path))
    return relative(base, real).split(sep).join('/') === path && statSync(real).isFile()
  } catch { return false }
}

async function projectAssets(project: Project) {
  if (project.productionScope) return confirmedAssets(project)
  const records = await Promise.all([...new Set(project.brief.assetIds || [])].filter(validId).map(getAsset))
  return records.filter((a): a is Asset => Boolean(a))
}

export function registerFileRoutes(app: FastifyInstance) {
  app.get<{ Params: { '*': string } }>('/files/*', async (req, reply) => {
    const path = req.params['*']
    const [kind, id, file, ...rest] = path.split('/')
    let allowed = false
    if (kind === 'assets' && validId(id) && file && !rest.length) {
      const record = await getAsset(id)
      allowed = record?.id === id && assetPaths(record).includes(path) && safeFile(path, 'assets/' + id)
    } else if (kind === 'music' && id && !file) {
      allowed = safeFile(path, 'music', AUDIO_EXT)
    }
    if (!allowed) return reply.code(404).send({ error: '找不到此媒体' })
    return reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').sendFile(path, DATA_DIR)
  })

  app.get<{ Params: {id:string} }>('/api/projects/:id/assets', async (req, reply) => {
    const p = await getProject(req.params.id)
    if (!p) return reply.code(404).send({ error: '没有这个项目' })
    return projectAssets(p)
  })
  app.get<{ Params: {id:string}, Querystring: {path?:string} }>('/api/projects/:id/file', async (req, reply) => {
    const p = await getProject(req.params.id)
    const path = req.query.path
    if (!p || typeof path !== 'string') return reply.code(404).send({ error: '找不到项目媒体' })
    if (p.productionScope && path === p.final && !publishedProductionFinal(p))
      return reply.code(404).send({ error: '找不到项目媒体' })
    const outputRefs = [p.final, ...(p.storyboard?.shots ?? []).flatMap(s => [s.output, s.keyframe]),
      ...(p.storyboard?.montages ?? []).map(m => m.output)]
    let allowed = outputRefs.includes(path) && safeFile(path, 'projects/' + p.id)
    if (!allowed) {
      const inputs = await projectAssets(p)
      allowed = inputs.some(a => validId(a.id) && assetPaths(a).includes(path) &&
        safeFile(path, p.productionScope ? 'projects/' + p.id + '/inputs/' + a.id : 'assets/' + a.id))
    }
    if (!allowed) return reply.code(404).send({ error: '找不到项目媒体' })
    return reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').sendFile(path, DATA_DIR)
  })
}
