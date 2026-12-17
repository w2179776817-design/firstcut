// 视频工作室 · 后端入口

import { createWriteStream, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { Transform, Writable } from 'node:stream'
import { pipeline as streamPipeline } from 'node:stream/promises'
import Fastify from 'fastify'
import multipart from '@fastify/multipart'
import fastifyStatic from '@fastify/static'
import { nanoid } from 'nanoid'
import { APP_ROOT, DATA_DIR, dirs, LANGUAGE_MODEL, loadSettings, PASSWORD, PORT } from './config.js'
import { importAsset, kindOf } from './assets.js'
import { assetUploadLimits } from '../../shared/uploadLimits.js'
import { registerBrandMemory } from './brandMemory.js'
import { buildJianYingDraftZip } from './jianyingDraft.js'
import { estimate } from './coverage.js'
import { llmEnabled } from './llm.js'
import { imageGenEnabled } from './imagegen.js'
import { AUDIO_EXT } from './media.js'
import { registerMusicUpload } from './musicUpload.js'
import * as pipe from './pipeline.js'
import { createLibraryProject, deleteAsset, deleteProject, getProject, listAssets, listProjects, readProjects } from './store.js'
import { buildRevisionPlan, revisionSnapshot } from './revisionPlan.js'
import { findQuote, forgetProjectQuotes, rememberQuote } from './revisionQuotes.js'
import { publicProject } from './publicProject.js'
import { productionMusic } from './projectAssets.js'
import { TEMPLATES } from './templates.js'
import type { Brief, Project, Ratio } from './types.js'
import * as xyq from './xyq.js'
import { isOffline } from './workAssistant.js'
import { registerWorkflow } from './workflow.js'
import { registerTrialPlan } from './trialPlan.js'
import { registerTrialOwners } from './trialOwners.js'
import { registerTrialBrief } from './trialBrief.js'
import { registerTrial } from './trialRoutes.js'
import { preserveTrialMusic } from './trialMusic.js'
import { attachmentHeader } from './trialDownload.js'
import { registerFileRoutes, validId } from './scopedFiles.js'
import { registerStudioAuth, studioAccessPolicy } from './studioAuth.js'

const accessPolicy = studioAccessPolicy(process.env.HOST ?? '127.0.0.1')
const app = Fastify({ logger: { level: 'warn' }, bodyLimit: 5 * 1024 * 1024, trustProxy: accessPolicy.trustProxy })
app.setErrorHandler((err, req, reply) => {
  if (reply.sent) return
  const rawStatus = (err as { statusCode?: number }).statusCode
  const code = (err as { code?: string }).code
  const status = typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500
  if (status >= 500) {
    req.log.error({ err, url: req.url, method: req.method }, 'Unhandled server error')
    return reply.code(status).send({ error: '服务暂时处理失败，请稍后重试。' })
  }
  const message = code === 'FST_REQ_FILE_TOO_LARGE'
    ? '上传文件超过大小限制。'
    : (err instanceof Error && err.message ? err.message : '请求参数无效。')
  return reply.code(status).send({ error: message })
})
registerStudioAuth(app, PASSWORD, accessPolicy, { sessionFile: join(DATA_DIR, '.studio-sessions.json') })
await app.register(multipart, { limits: { fileSize: 2 * 1024 * 1024 * 1024, files: 500 } })

await app.register(fastifyStatic, { root: DATA_DIR, serve: false })
app.addHook('preHandler', async (req, reply) => {
  const route = req.routeOptions.url ?? ''
  if (!route.startsWith('/api/projects/:id')) return
  const { id } = req.params as { id: string }
  if (!validId(id)) return reply.code(404).send({ error: '没有这个项目' })
  const p = await getProject(id)
  if (!p) return reply.code(404).send({ error: '没有这个项目' })
  const owner = (req.query as { ownerProjectId?: string }).ownerProjectId
  if (p.productionScope?.projectId !== owner)
    return reply.code(404).send({ error: '该项目没有这条制作记录' })
  if (req.method === 'POST' && !route.endsWith('/revisions/preview')) {
    if (!p.productionScope) return reply.code(409).send({ error: '请在项目中选择本次素材并确认开始制作。' })
    if ((req.body as { confirmed?: boolean } | null)?.confirmed !== true)
      return reply.code(409).send({ error: '请先确认本次制作操作。' })
  }
  if (req.method === 'DELETE' && route === '/api/projects/:id' && p.productionScope)
    return reply.code(409).send({ error: '这条制作记录归属于项目。' })
})
registerFileRoutes(app)
registerBrandMemory(app)
await registerWorkflow(app)
registerTrialOwners(app)
registerTrialPlan(app)
await registerTrialBrief(app)
await registerTrial(app)

// 只发布页面需要的能力状态。运营凭据和服务地址仅在服务端使用。
async function readProviderHealth() {
  const [status, balance] = await Promise.all([
    xyq.status(3000).catch(() => ({ loggedIn: false })),
    xyq.balance(3000).catch(() => undefined),
  ])
  return { status, balance }
}
let providerHealth: ReturnType<typeof readProviderHealth> | undefined
let providerHealthExpires = 0
function recentProviderHealth() {
  if (!providerHealth || performance.now() >= providerHealthExpires) {
    providerHealthExpires = Infinity
    providerHealth = readProviderHealth().finally(() => {
      providerHealthExpires = performance.now() + 15_000
    })
  }
  return providerHealth
}
app.get('/api/health', async () => {
  const offline = isOffline()
  const { status, balance } = offline ? { status: { loggedIn: false }, balance: undefined } : await recentProviderHealth()
  const { videoModel, creditsPerSecond } = loadSettings().xyq
  return { passwordProtected: Boolean(PASSWORD), xyqLoggedIn: status.loggedIn, balance, llm: llmEnabled(), imageGen: imageGenEnabled(),
    offline, creditsPerSecond, videoModel, languageModel: LANGUAGE_MODEL }
})

app.get('/api/templates', async () => TEMPLATES.map(({ id, name, description, examples, defaultDuration }) => ({ id, name, description, examples, defaultDuration })))

// ---------- 素材库 ----------

app.get('/api/assets', async () => listAssets())

app.post('/api/assets', async (req) => {
  const results: { name: string; ok: boolean; error?: string; id?: string }[] = []
  const staged: { path: string; name: string }[] = []
  let bytes = 0
  try {
    for await (const part of req.files({ limits: { fileSize: assetUploadLimits.fileSize, files: assetUploadLimits.files, fields: 0 } })) {
      const name = basename(part.filename.replaceAll('\\', '/'))
      const path = kindOf(name) ? join(dirs.tmp, nanoid() + extname(name).toLowerCase()) : undefined
      if (path) staged.push({ path, name })
      const budget = new Transform({ transform(chunk, _encoding, callback) {
        bytes += chunk.length
        if (bytes > assetUploadLimits.batchSize) return callback(Object.assign(new Error('每批最多 192 MiB'), {statusCode: 413}))
        callback(null, chunk)
      } })
      const output = path ? createWriteStream(path, {flags: 'wx', mode: 0o600})
        : new Writable({ write(_chunk, _encoding, callback) { callback() } })
      await streamPipeline(part.file, budget, output)
      if (part.file.truncated) throw Object.assign(new Error('每份素材最多 64 MiB'), {statusCode: 413})
      if (!path) results.push({ name, ok: false, error: '不支持的媒体格式' })
    }
    for (const item of staged) {
      try {
        const asset = await importAsset(item.path, item.name)
        results.push({ name: item.name, ok: true, id: asset.id })
      } catch (e) {
        results.push({ name: item.name, ok: false, error: String((e as Error).message).slice(0, 300) })
      }
    }
    return results
  } finally {
    for (const item of staged) rmSync(item.path, {force: true})
  }
})

app.delete('/api/assets/:id', async (req, reply) => {
  try { await deleteAsset((req.params as { id: string }).id) }
  catch (error) {
    const {statusCode, message} = error as Error & {statusCode?: number}
    if (statusCode === 400 || statusCode === 409) return reply.code(statusCode).send({error: message})
    throw error
  }
  return { ok: true }
})

// ---------- 音乐库 ----------

app.get('/api/music', async () =>
  readdirSync(dirs.music)
    .filter((f) => AUDIO_EXT.has(extname(f).toLowerCase()))
    .map((f) => ({ id: f, name: f.replace(/^[\w-]{8}_/, ''), size: statSync(join(dirs.music, f)).size })),
)

registerMusicUpload(app)

app.delete('/api/music/:id', async (req, reply) => {
  const id = (req.params as { id: string }).id
  if (id.includes('/') || id.includes('..')) throw new Error('bad id')
  const file = join(dirs.music, id)
  if (existsSync(file)) {
    // Pre-snapshot batches may still need this library entry. Their private
    // files must exist before the directory entry is removed.
    try {
      const projects = readProjects(dirs.projects, () => { throw new Error('无法核对项目配乐') })
      if (projects.some(p => !p.productionScope && p.brief.bgmId === id))
        return reply.code(409).send({error:'已有旧项目直接使用这首配乐，已保留原曲。'})
      for (const project of projects) if (project.productionScope?.bgmId === id) productionMusic(project)
      preserveTrialMusic(id)
    } catch {
      return reply.code(409).send({ error: '暂时无法核对或保存已有批次的配乐，已保留曲目。' })
    }
    rmSync(file, { force: true })
  }
  return { ok: true }
})

// ---------- 创作项目 ----------

function withEstimate(p: Project) {
  const settings = loadSettings().xyq
  return { ...publicProject(p),
    storyboardApprovalToken: p.productionScope && p.stage === 'storyboard' && p.storyboard
      ? revisionSnapshot(p, settings) : undefined,
    estimate: p.storyboard ? estimate(p.storyboard, settings.creditsPerSecond, p.brief) : undefined }
}

// A project picker only needs an index. Load prompts, asset references, shots and logs
// from the chosen project endpoint, so listing projects never reads them into the client cache.
app.get('/api/projects', async () => (await listProjects()).filter(p => !p.productionScope)
  .map(({ id, title, createdAt, updatedAt, stage, creditsSpent }) => ({ id, title, createdAt, updatedAt, stage, creditsSpent })))

app.get('/api/projects/:id', async (req, reply) => {
  const p = await getProject((req.params as { id: string }).id)
  if (!p) return reply.code(404).send({ error: '没有这个项目' })
  return withEstimate(p)
})

app.post('/api/projects', async (req, reply) => {
  const b = (req.body ?? {}) as Partial<Brief> & {confirmed?:boolean}
  if (typeof b.prompt !== 'string' || !b.prompt.trim()) return reply.code(400).send({ error: '请填写项目说明' })
  const ids = b.assetIds ?? []
  if (!Array.isArray(ids) || ids.length > 128 || !ids.every(validId) || new Set(ids).size !== ids.length)
    return reply.code(400).send({ error: '素材清单无效' })
  if (ids.length && b.confirmed !== true)
    return reply.code(409).send({ error: '请明确确认从素材库选入的素材。' })
  const ratios: Ratio[] = ['9:16', '16:9', '1:1', '3:4', '4:3']
  const brief: Brief = {
    prompt: b.prompt.trim(),
    templateId: TEMPLATES.some((t) => t.id === b.templateId) ? b.templateId! : 'auto',
    ratio: ratios.includes(b.ratio as Ratio) ? (b.ratio as Ratio) : '9:16',
    duration: Math.min(120, Math.max(0, Number(b.duration) || 0)),
    mode: 'review',
    assetIds: ids,
    bgmId: b.confirmed === true && typeof b.bgmId === 'string' && basename(b.bgmId) === b.bgmId && AUDIO_EXT.has(extname(b.bgmId).toLowerCase()) ? b.bgmId : undefined,
    brand: b.brand?.trim().slice(0, 20) || undefined,
    endLine: b.endLine?.trim().slice(0, 40) || undefined,
    captions: b.captions !== false,
  }
  const now = new Date().toISOString()
  const p: Project = { id: nanoid(10), title: brief.prompt.slice(0, 30), createdAt: now, updatedAt: now, brief, stage: 'created', creditsSpent: 0, log: [] }
  if (!await createLibraryProject(p)) return reply.code(404).send({ error: '所选素材或配乐不存在。' })
  return p
})

app.delete('/api/projects/:id', async (req,reply) => {
  const id = (req.params as { id: string }).id
  try {
    await deleteProject(id)
    forgetProjectQuotes(id)
  } catch(e) { return reply.code(409).send({error:(e as Error).message}) }
  return { ok: true }
})

app.post<{Params:{id:string};Body:{text?:string}}>('/api/projects/:id/revisions/preview', async (req,reply) => {
  if (!/^[\w-]+$/.test(req.params.id)) return reply.code(404).send({error:'没有这个项目'})
  const p=await getProject(req.params.id)
  if (!p) return reply.code(404).send({error:'没有这个项目'})
  if (p.revision?.status==='running') return reply.code(409).send({error:'上一份改片正在执行，请完成后再预览。'})
  const text=req.body?.text
  if (typeof text!=='string' || !text.trim() || text.length>2000)
    return reply.code(400).send({error:'请用 1 到 2000 个字描述想改的镜头或片尾。'})
  try {
    const plan=await buildRevisionPlan(p,text.trim(),loadSettings().xyq)
    rememberQuote(plan)
    return plan
  } catch(e) { return reply.code(422).send({error:(e as Error).message}) }
})

app.post<{Params:{id:string};Body:{planId?:string}}>('/api/projects/:id/revisions/confirm', async (req,reply) => {
  const {id}=req.params
  if (!/^[\w-]+$/.test(id)) return reply.code(404).send({error:'没有这个项目'})
  const p=await getProject(id)
  if (!p) return reply.code(404).send({error:'没有这个项目'})
  const planId=req.body?.planId
  if (typeof planId!=='string' || !planId) return reply.code(400).send({error:'请先预览改片方案。'})
  if (p.revision?.id===planId) return withEstimate(p)
  if (p.revision?.previousIds?.includes(planId)) return reply.code(409).send({error:'这份方案已处理，当前项目已使用更新的方案。'})
  const plan=findQuote(id,planId)
  if (!plan) return reply.code(409).send({error:'找不到这份改片报价，请重新预览。'})
  try {
    await pipe.confirmRevision(id,plan)
    return withEstimate((await getProject(id))!)
  } catch(e) { return reply.code(409).send({error:(e as Error).message}) }
})

type IdParams = { id: string; shotId: string; revisionId: string }
const projectResponse = (fn: (p: IdParams, body: any) => Promise<Project>) => async (req: any, reply: any) => {
  try {
    return withEstimate(await fn(req.params as IdParams, req.body ?? {}))
  } catch (e) {
    if (e instanceof pipe.StoryboardEditConflict)
      return reply.code(409).send({ code: 'edit_conflict', error: e.message, project: withEstimate(e.project) })
    return reply.code(e instanceof pipe.StoryboardApprovalConflict ? 409 : 400).send({ error: (e as Error).message })
  }
}
const act = (fn: (p: IdParams, body: any) => Promise<unknown>) => projectResponse(async (params, body) => {
  await fn(params, body)
  return (await getProject(params.id))!
})

app.post('/api/projects/:id/concept', act((p, b) => pipe.chooseConcept(p.id, b.conceptId)))
app.post('/api/projects/:id/approve', act((p, b) => pipe.approveStoryboard(p.id, b.storyboardApprovalToken)))
app.post('/api/projects/:id/redo-storyboard', act((p) => pipe.redoStoryboard(p.id)))
app.post('/api/projects/:id/assemble', act((p) => pipe.assembleNow(p.id)))
app.post('/api/projects/:id/repair-local', act(p => pipe.repairLocal(p.id)))
app.post('/api/projects/:id/retry', act((p) => pipe.retry(p.id)))
app.patch('/api/projects/:id/shots/:shotId', projectResponse((p, {expected, ...patch}) => pipe.editShot(p.id, p.shotId, patch, expected)))
app.delete('/api/projects/:id/shots/:shotId/keyframe', act((p) => pipe.dropKeyframe(p.id, p.shotId)))
app.post('/api/projects/:id/keyframes', act((p, b) => pipe.drawKeyframes(p.id, b.shotIds)))
app.patch('/api/projects/:id/endcard', projectResponse((p, {expected, ...patch}) => pipe.editEndCard(p.id, patch, expected)))
app.post('/api/projects/:id/shots/:shotId/reroll', act((p, b) => pipe.rerollShot(p.id, p.shotId, b.prompt)))
app.post('/api/projects/:id/shots/:shotId/recover', act(p => pipe.recoverShot(p.id, p.shotId)))
app.post('/api/projects/:id/revisions/:revisionId/recover', act(p => pipe.recoverRevision(p.id, p.revisionId)))

app.get('/api/projects/:id/export/jianying', async (req, reply) => {
  const p = await getProject((req.params as { id: string }).id)
  if (!p) return reply.code(404).send({ error: '没有这个项目' })
  try {
    const { filename, zip } = await buildJianYingDraftZip(p)
    reply.header('content-type', 'application/zip')
    reply.header('content-disposition', attachmentHeader(filename, 'jianying-draft.zip'))
    reply.header('cache-control', 'private, no-store')
    return reply.send(zip)
  } catch (e) {
    return reply.code(400).send({ error: String((e as Error).message).slice(0, 240) })
  }
})

// Retired and unknown API endpoints stay inside the studio session boundary.
app.all('/api/*', async (_req, reply) => reply.code(404).send({ error: 'not found' }))

// ---------- 网页（生产模式下由后端直接提供） ----------

const webDist = join(APP_ROOT, 'web/dist')
if (process.env.NODE_ENV === 'production' && existsSync(webDist)) {
  const releaseFile = join(APP_ROOT, '.release-id')
  if (existsSync(releaseFile)) {
    // Read once at startup so an old process cannot report readiness for a newly swapped directory.
    const releaseId = readFileSync(releaseFile, 'utf8').trim()
    const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
    app.get('/_studio/ready', async (req, reply) => {
      reply.header('Cache-Control', 'no-store')
      if (!loopback.has(req.raw.socket.remoteAddress ?? '') || !/^[a-f0-9]{32}$/.test(releaseId) ||
          req.headers['x-studio-release'] !== releaseId) return reply.code(404).send()
      if (!existsSync(join(webDist, 'index.html'))) return reply.code(503).send()
      return reply.code(204).send()
    })
  }
  await app.register(fastifyStatic, { root: webDist, prefix: '/', decorateReply: false })
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/') || req.url.startsWith('/files/')) return reply.code(404).send({ error: 'not found' })
    return reply.sendFile('index.html', webDist)
  })
}

const address = await app.listen({ port: PORT, host: accessPolicy.bindHost })
console.log(`视频工作室已启动：${address}`)
pipe.resumeAll().catch((e) => console.error('恢复未完成的项目失败', e))
